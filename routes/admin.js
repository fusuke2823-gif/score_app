const express = require('express');
const router = express.Router();
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const pool = require('../db/index');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const { approveScoreRow } = require('./rankUtils');
const { noticeScoreReview, noticeResults, addNotices, rivalBefore, noticeRivalOvertake } = require('../utils/notify');
const { fetchUsage } = require('../utils/cloudinary');
const { GIMMICKS, gimmickSummary } = require('../utils/specialGachaGimmicks');
const { DIST_BONUS_KEYS, getDistBonusSettings, computeExternalDistribution } = require('../utils/distribution');
const { computeSpDistribution, addSp } = require('../utils/sp');
const { PULL_COST: SPECIAL_GACHA_PULL_COST } = require('./specialGacha');
const { COOP_TIERS_KEY, getCoopTiers, getCoopStatus } = require('../utils/coop');
const { syncSeasons, seasonByKey, userProgress, placesAfterEvents, seasonsUntil, currentSeason, SEASON_REWARD_POINTS } = require('../utils/seasons');
const { getAttrCheckMode, rejudgeStored, invalidateRefs } = require('../utils/attrJudge');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const ATTRIBUTES = ['火', '氷', '雷', '光', '闇', '無'];

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

router.use(authenticateToken, requireAdmin);

// ===== 演出のテスト（admin_fx.html） =====
// 次に出る予定のシーズン演出：今のシーズンの終了（結果）と、その次のシーズンの開幕
// 名前・期間・報酬のフレームは本番と同じ決め方で（フレームは管理画面で隠していれば出ない）
router.get('/fx/seasons', async (req, res) => {
  try {
    const { FRAMES } = require('../utils/frames');
    const info = async s => {
      if (!s) return null;
      const def = FRAMES.find(f => f.season === s.key);
      const fr = def && (await pool.query('SELECT name FROM frames WHERE css_class = $1 AND is_active = TRUE', [def.cls])).rows[0];
      return { key: s.key, name: s.name, start: s.start, last_day: new Date(s.end.getTime() - 24 * 60 * 60 * 1000),
        reward: fr ? { css_class: def.cls, name: fr.name } : null,
        // 締めたときの1位の報酬（シーズン中は隠していても、1位には買えるようになる）
        winner_reward: def ? { css_class: def.cls, name: fr?.name || def.label + 'フレーム' } : null };
    };
    const cur = currentSeason(new Date());
    const all = seasonsUntil(new Date('2100-01-01'));
    const next = cur && all[all.findIndex(s => s.key === cur.key) + 1];
    res.json({ ending: await info(cur), opening: await info(next || null), reward_points: SEASON_REWARD_POINTS });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ===== 属性の自動判定（utils/attrJudge.js） =====
// 集計：期間内に判定した投稿の振り分けと、AIの推定と最終的な属性の食い違い（テスト中も本番中も見る）
router.get('/attr-check/stats', async (req, res) => {
  const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
  try {
    const { rows } = await pool.query(
      `SELECT s.id, s.status, s.attribute, s.attr_check, u.username, e.event_number, s.approved_image_url
       FROM scores s JOIN users u ON u.id = s.user_id JOIN events e ON e.id = s.event_id
       WHERE s.attr_check IS NOT NULL AND (s.attr_check->>'at')::timestamptz > NOW() - ($1 || ' days')::interval`,
      [String(days)]
    );
    const by = f => rows.reduce((m, r) => { const k = f(r); m[k] = (m[k] || 0) + 1; return m; }, {});
    const judged = rows.filter(r => !r.attr_check.error);
    const ms = judged.map(r => r.attr_check.ms).filter(Number.isFinite).sort((a, b) => a - b);
    // 承認済みで、AIの推定と最終的な属性が違うもの＝AIの間違い、または属性ミスの見逃し
    const disagreements = rows.filter(r => r.status === 'approved' && r.attr_check.pred && r.attr_check.pred !== r.attribute)
      .map(r => ({ id: r.id, username: r.username, event_number: r.event_number, attribute: r.attribute, pred: r.attr_check.pred, tier: r.attr_check.tier, image_url: r.approved_image_url }));
    const vec = await pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE v.excluded)::int AS excluded,
              COUNT(s.id) FILTER (WHERE NOT v.excluded AND v.roles IS NOT NULL)::int AS refs
       FROM score_vectors v LEFT JOIN scores s ON s.approved_image_url = v.image_url AND s.approved_score IS NOT NULL`
    );
    res.json({
      days, mode: await getAttrCheckMode(),
      judged: judged.length, errors: rows.length - judged.length,
      routes: by(r => r.attr_check.route || 'error'),
      reasons: by(r => r.attr_check.reason || 'error'),
      ms: ms.length ? { median: ms[Math.floor(ms.length / 2)], p90: ms[Math.floor(ms.length * 0.9)] } : null,
      disagreements,
      vectors: vec.rows[0],
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 点検：イベント内の投稿を、今のお手本で判定し直す（自分自身はお手本から除く）。属性チェックのタブで使う
router.get('/attr-check/review', async (req, res) => {
  const eventId = parseInt(req.query.event_id, 10);
  if (!eventId) return res.status(400).json({ error: 'event_id を指定してください' });
  try {
    const { rows } = await pool.query(
      `SELECT s.id, s.attribute, COALESCE(s.approved_image_url, s.pending_image_url) AS image_url, v.excluded
       FROM scores s JOIN score_vectors v ON v.image_url = COALESCE(s.approved_image_url, s.pending_image_url)
       WHERE s.event_id = $1`,
      [eventId]
    );
    const out = {};
    for (const r of rows) {
      const j = await rejudgeStored(r.image_url, r.attribute);
      if (j) out[r.id] = { tier: j.tier, pred: j.pred, route: j.route, note: j.note, signals: j.signals, excluded: r.excluded, image_url: r.image_url };
    }
    res.json(out);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 「お手本にしない」の切り替え（黒い帯や加工などで、他の投稿の判定をゆがめる画像を外す）
router.post('/attr-check/exclude', async (req, res) => {
  const { image_url, excluded } = req.body || {};
  if (!image_url) return res.status(400).json({ error: 'image_url を指定してください' });
  try {
    await pool.query('UPDATE score_vectors SET excluded = $2 WHERE image_url = $1', [image_url, !!excluded]);
    invalidateRefs();
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 承認待ちスコア一覧
router.get('/pending', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT s.*, u.username, e.event_number, e.name AS event_name,
        dup.approved_image_url AS dup_image_url,
        dup.user_id AS dup_user_id,
        dup_u.username AS dup_username
       FROM scores s
       JOIN users u ON s.user_id = u.id
       JOIN events e ON s.event_id = e.id
       LEFT JOIN LATERAL (
         SELECT s2.approved_image_url, s2.user_id
         FROM scores s2
         WHERE s2.event_id = s.event_id
           AND s2.attribute = s.attribute
           AND s2.approved_score = s.pending_score
           AND s2.id != s.id
         LIMIT 1
       ) dup ON true
       LEFT JOIN users dup_u ON dup_u.id = dup.user_id
       WHERE s.status = 'pending'
       ORDER BY s.updated_at ASC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 承認
router.post('/scores/:id/approve', async (req, res) => {
  const clearYoutube = req.body?.clear_youtube === true;
  let overrideScore = null;
  if (req.body?.score != null) {
    overrideScore = parseInt(req.body.score, 10);
    if (!Number.isFinite(overrideScore) || overrideScore < 0) {
      return res.status(400).json({ error: 'スコアが不正です' });
    }
  }
  let overrideAttribute = null;
  if (req.body?.attribute != null) {
    overrideAttribute = req.body.attribute;
    if (!ATTRIBUTES.includes(overrideAttribute)) {
      return res.status(400).json({ error: '属性が不正です' });
    }
  }
  let overrideEventId = null;
  if (req.body?.event_id != null) {
    overrideEventId = parseInt(req.body.event_id, 10);
    const ev = Number.isFinite(overrideEventId) ? await pool.query('SELECT id FROM events WHERE id = $1', [overrideEventId]) : { rows: [] };
    if (!ev.rows.length) return res.status(400).json({ error: 'イベントが不正です' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const before = await rivalBefore(client, req.params.id);
    const { score, overwritten } = await approveScoreRow(client, req.params.id, { overrideScore, overrideAttribute, overrideEventId, clearYoutube });
    await noticeScoreReview(client, score.id, true);
    await noticeRivalOvertake(client, before, score.id);
    await client.query('COMMIT');
    res.json({
      message: (clearYoutube ? 'スコアのみ承認しました' : '承認しました') + (overwritten ? '（変更先の既存スコアを上書きしました）' : ''),
      score
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === 'SCORE_NOT_FOUND') return res.status(404).json({ error: 'スコアが見つかりません' });
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

// 通知のテスト：管理者本人にだけ送る（ベルの一覧と、登録した端末へのプッシュ）
router.post('/notify-test', async (req, res) => {
  try {
    await addNotices(pool, [{ user_id: req.user.id, kind: 'test', url: '/', data: {} }]);
    const n = (await pool.query('SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE user_id = $1', [req.user.id])).rows[0].n;
    res.json({ ok: true, devices: n });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 却下
router.post('/scores/:id/reject', async (req, res) => {
  const { note } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE scores SET
         status = 'rejected',
         admin_note = $2,
         pending_score = NULL,
         pending_image_url = NULL,
         pending_youtube_url = NULL,
         pending_youtube_score = NULL,
         updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [req.params.id, note || null]
    );
    if (result.rows[0]) await noticeScoreReview(client, result.rows[0].id, false, note);
    await client.query('COMMIT');
    res.json({ message: '却下しました', score: result.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

// イベント一覧（管理用：全件）
router.get('/events', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM events ORDER BY event_number DESC');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 共闘目標の目標スコア：正の整数ならその値、空・0以下なら共闘目標なし（NULL）
const parseCoopTarget = v => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};

// SPイベントの設定（SP でなければすべて NULL）。返すのは [sp_rule, sp_label, sp_target, sp_base] か、エラーの文
function parseSp(body, eventType) {
  if (eventType !== 'sp') return { values: [null, null, null, null] };
  const rule = ['high', 'near', 'low'].includes(body.sp_rule) ? body.sp_rule : 'high';
  const label = String(body.sp_label || '').trim().slice(0, 40);
  const target = parseCoopTarget(body.sp_target);
  const base = ['score_attack', 'score_attack_ex', 'seraph'].includes(body.sp_base) ? body.sp_base : 'score_attack';
  if (rule === 'high' && !label) return { error: '縛りの中身（札の文）を入れてください（例：AI操作）' };
  if (rule === 'near' && !target) return { error: 'ニアピンの目標の点数を入れてください' };
  return { values: [rule, label || null, rule === 'near' ? target : null, base] };
}

// イベント作成
router.post('/events', async (req, res) => {
  const { event_number, name, description, submission_start, submission_end, event_type, score_multiplier, display_type, exclude_from_history, coop_target, point_multiplier } = req.body;
  const sp = parseSp(req.body, event_type);
  if (sp.error) return res.status(400).json({ error: sp.error });
  const isSp = event_type === 'sp';
  try {
    const result = await pool.query(
      'INSERT INTO events (event_number, name, description, submission_start, submission_end, event_type, score_multiplier, display_type, exclude_from_history, coop_target, point_multiplier, sp_rule, sp_label, sp_target, sp_base) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *',
      [event_number, name, description || null, submission_start || null, submission_end || null, event_type || 'score_attack', isSp ? 1.0 : (score_multiplier != null ? parseFloat(score_multiplier) : 1.0), isSp ? null : (display_type || null), isSp || !!exclude_from_history, isSp ? null : parseCoopTarget(coop_target), isSp ? 1 : (Number(point_multiplier) === 2 ? 2 : 1), ...sp.values]
    );
    res.json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505')
      return res.status(409).json({ error: 'このイベント番号は既に存在します' });
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// イベント更新
router.put('/events/:id', async (req, res) => {
  const { name, description, is_active, submission_start, submission_end, event_type, score_multiplier, display_type, exclude_from_history, coop_target, point_multiplier } = req.body;
  const sp = parseSp(req.body, event_type);
  if (sp.error) return res.status(400).json({ error: sp.error });
  try {
    // display_type / exclude_from_history / coop_target は送られてこなければ現在の値を保つ。SP は戦績グラフに入れない
    const result = await pool.query(
      `UPDATE events SET name=$1, description=$2, is_active=$3, submission_start=$4, submission_end=$5, event_type=$6, score_multiplier=$7,
         display_type = CASE WHEN $9 THEN $10 ELSE display_type END,
         exclude_from_history = CASE WHEN $19 THEN TRUE ELSE COALESCE($11, exclude_from_history) END,
         coop_target = CASE WHEN $12 THEN $13 ELSE coop_target END,
         point_multiplier = COALESCE($14, point_multiplier),
         sp_rule = $15, sp_label = $16, sp_target = $17, sp_base = $18
       WHERE id=$8 RETURNING *`,
      [name, description || null, is_active !== false, submission_start || null, submission_end || null, event_type || 'score_attack', score_multiplier != null ? parseFloat(score_multiplier) : 1.0, req.params.id,
       display_type !== undefined, display_type || null, exclude_from_history === undefined ? null : !!exclude_from_history,
       coop_target !== undefined, parseCoopTarget(coop_target), point_multiplier === undefined ? null : (Number(point_multiplier) === 2 ? 2 : 1), ...sp.values, event_type === 'sp']
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// イベント種別ごとの補正係数の基準値（1〜3位平均がこの値になるよう倍率を計算）
const MULTIPLIER_TARGET_BY_TYPE = {
  score_attack: 4200000,
  seraph: 156250,
  score_attack_ex: 2300000,
};

// スコア補正係数の自動計算（1〜3位の承認済みスコア平均から算出）
router.get('/events/:id/suggested-multiplier', async (req, res) => {
  try {
    const eventResult = await pool.query('SELECT event_type FROM events WHERE id = $1', [req.params.id]);
    if (eventResult.rows.length === 0) return res.status(404).json({ error: 'イベントが見つかりません' });
    const eventType = eventResult.rows[0].event_type || 'score_attack';
    const target = MULTIPLIER_TARGET_BY_TYPE[eventType];
    if (!target) return res.status(400).json({ error: 'このイベント種別では自動計算できません' });

    const topResult = await pool.query(
      `WITH best_scores AS (
        SELECT DISTINCT ON (s.user_id) s.user_id, s.approved_score
        FROM scores s
        WHERE s.event_id = $1 AND s.approved_score IS NOT NULL
        ORDER BY s.user_id, s.approved_score DESC
      )
      SELECT approved_score FROM best_scores ORDER BY approved_score DESC LIMIT 3`,
      [req.params.id]
    );
    if (topResult.rows.length === 0)
      return res.status(400).json({ error: '承認済みスコアがまだありません' });

    const scores = topResult.rows.map(r => Number(r.approved_score));
    const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
    const multiplier = Math.round((target / avg) * 10000) / 10000;

    res.json({ multiplier, avg, scores, sampleSize: scores.length, target });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ===== 特記マスタ =====
router.get('/event-notes', async (req, res) => {
  const { q } = req.query;
  try {
    const rows = q && q.trim()
      ? (await pool.query(
          `SELECT * FROM event_notes WHERE name ILIKE $1 OR description ILIKE $1 ORDER BY id DESC`,
          [`%${q.trim()}%`]
        )).rows
      : (await pool.query(`SELECT * FROM event_notes ORDER BY id DESC`)).rows;
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.post('/event-notes', upload.single('icon'), async (req, res) => {
  const { name, description } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: '名前は必須です' });
  try {
    let iconUrl = null;
    if (req.file) {
      const result = await new Promise((resolve, reject) => {
        cloudinary.uploader
          .upload_stream({ folder: 'hbr-ranking/event-notes', resource_type: 'image' }, (err, r) => {
            if (err) reject(err); else resolve(r);
          })
          .end(req.file.buffer);
      });
      iconUrl = result.secure_url;
    }
    const r = await pool.query(
      `INSERT INTO event_notes (name, description, icon_url) VALUES ($1,$2,$3) RETURNING *`,
      [name.trim(), description || null, iconUrl]
    );
    res.json(r.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.put('/event-notes/:id', upload.single('icon'), async (req, res) => {
  const { name, description } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: '名前は必須です' });
  try {
    const existing = await pool.query(`SELECT icon_url FROM event_notes WHERE id=$1`, [req.params.id]);
    if (existing.rows.length === 0) return res.status(404).json({ error: '見つかりません' });
    let iconUrl = existing.rows[0].icon_url;
    if (req.file) {
      const result = await new Promise((resolve, reject) => {
        cloudinary.uploader
          .upload_stream({ folder: 'hbr-ranking/event-notes', resource_type: 'image' }, (err, r) => {
            if (err) reject(err); else resolve(r);
          })
          .end(req.file.buffer);
      });
      iconUrl = result.secure_url;
    }
    const r = await pool.query(
      `UPDATE event_notes SET name=$1, description=$2, icon_url=$3 WHERE id=$4 RETURNING *`,
      [name.trim(), description || null, iconUrl, req.params.id]
    );
    res.json(r.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.delete('/event-notes/:id', async (req, res) => {
  try {
    await pool.query(`DELETE FROM event_notes WHERE id=$1`, [req.params.id]);
    res.json({ message: '削除しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// イベントへの特記紐付け（全件置き換え）
router.put('/events/:id/notes', async (req, res) => {
  const { note_ids } = req.body; // number[]
  try {
    await pool.query(`DELETE FROM event_note_links WHERE event_id=$1`, [req.params.id]);
    if (Array.isArray(note_ids) && note_ids.length > 0) {
      for (let i = 0; i < note_ids.length; i++) {
        await pool.query(
          `INSERT INTO event_note_links (event_id, note_id, order_index) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
          [req.params.id, note_ids[i], i]
        );
      }
    }
    res.json({ message: '保存しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// イベントルール保存（全件置き換え）
router.put('/events/:id/rules', async (req, res) => {
  const { rules } = req.body;
  try {
    await pool.query('DELETE FROM event_rules WHERE event_id = $1', [req.params.id]);
    if (rules && rules.length > 0) {
      for (let i = 0; i < rules.length; i++) {
        if (rules[i].trim()) {
          await pool.query(
            'INSERT INTO event_rules (event_id, rule_text, order_index) VALUES ($1, $2, $3)',
            [req.params.id, rules[i].trim(), i]
          );
        }
      }
    }
    res.json({ message: '保存しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 敵追加
router.post('/events/:id/enemies', upload.single('image'), async (req, res) => {
  const { name, hp, dp, ep, use_ep, destruction_rate, order_index, rules, weak_attributes } = req.body;
  try {
    let imageUrl = null;
    if (req.file) {
      const uploadResult = await new Promise((resolve, reject) => {
        cloudinary.uploader
          .upload_stream({ folder: 'hbr-ranking/enemies', resource_type: 'image' }, (err, result) => {
            if (err) reject(err);
            else resolve(result);
          })
          .end(req.file.buffer);
      });
      imageUrl = uploadResult.secure_url;
    }

    const enemyResult = await pool.query(
      `INSERT INTO enemies (event_id, name, image_url, hp, dp, ep, use_ep, destruction_rate, order_index, weak_attributes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [
        req.params.id, name, imageUrl,
        hp || null, dp || null, ep || null,
        use_ep === 'true', destruction_rate ? parseInt(destruction_rate) : null,
        parseInt(order_index) || 0, weak_attributes || null
      ]
    );

    const enemy = enemyResult.rows[0];
    if (rules) {
      const rulesArray = JSON.parse(rules);
      for (let i = 0; i < rulesArray.length; i++) {
        if (rulesArray[i].trim()) {
          await pool.query(
            'INSERT INTO enemy_rules (enemy_id, rule_text, order_index) VALUES ($1,$2,$3)',
            [enemy.id, rulesArray[i].trim(), i]
          );
        }
      }
    }

    res.json(enemy);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 敵更新
router.put('/enemies/:id', upload.single('image'), async (req, res) => {
  const { name, hp, dp, ep, use_ep, destruction_rate, order_index, rules, weak_attributes } = req.body;
  try {
    let imageUrl = null;
    if (req.file) {
      const uploadResult = await new Promise((resolve, reject) => {
        cloudinary.uploader
          .upload_stream({ folder: 'hbr-ranking/enemies', resource_type: 'image' }, (err, result) => {
            if (err) reject(err);
            else resolve(result);
          })
          .end(req.file.buffer);
      });
      imageUrl = uploadResult.secure_url;
    }

    let result;
    if (imageUrl) {
      result = await pool.query(
        `UPDATE enemies SET name=$1, image_url=$2, hp=$3, dp=$4, ep=$5, use_ep=$6,
         destruction_rate=$7, order_index=$8, weak_attributes=$9 WHERE id=$10 RETURNING *`,
        [name, imageUrl, hp || null, dp || null, ep || null, use_ep === 'true',
         destruction_rate || null, parseInt(order_index) || 0, weak_attributes || null, req.params.id]
      );
    } else {
      result = await pool.query(
        `UPDATE enemies SET name=$1, hp=$2, dp=$3, ep=$4, use_ep=$5,
         destruction_rate=$6, order_index=$7, weak_attributes=$8 WHERE id=$9 RETURNING *`,
        [name, hp || null, dp || null, ep || null, use_ep === 'true',
         destruction_rate || null, parseInt(order_index) || 0, weak_attributes || null, req.params.id]
      );
    }

    if (rules) {
      await pool.query('DELETE FROM enemy_rules WHERE enemy_id=$1', [req.params.id]);
      const rulesArray = JSON.parse(rules);
      for (let i = 0; i < rulesArray.length; i++) {
        if (rulesArray[i].trim()) {
          await pool.query(
            'INSERT INTO enemy_rules (enemy_id, rule_text, order_index) VALUES ($1,$2,$3)',
            [req.params.id, rulesArray[i].trim(), i]
          );
        }
      }
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 敵削除
router.delete('/enemies/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM enemies WHERE id=$1', [req.params.id]);
    res.json({ message: '削除しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 一般設定取得
router.get('/settings', async (req, res) => {
  try {
    const result = await pool.query("SELECT key, value FROM settings WHERE key IN ('ai_score_check_enabled', 'support_x_username', 'rate_notice_enabled')");
    const map = {};
    result.rows.forEach(r => { map[r.key] = r.value; });
    res.json({
      ai_score_check_enabled: map['ai_score_check_enabled'] !== 'false',
      attr_check_mode: await getAttrCheckMode(),
      support_x_username: map['support_x_username'] || '',
      rate_notice_enabled: map['rate_notice_enabled'] === 'true',
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 一般設定更新
router.put('/settings', async (req, res) => {
  const { ai_score_check_enabled, attr_check_mode, support_x_username, rate_notice_enabled } = req.body;
  try {
    if (rate_notice_enabled !== undefined) {
      await pool.query("INSERT INTO settings (key, value) VALUES ('rate_notice_enabled', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [rate_notice_enabled ? 'true' : 'false']);
    }
    if (support_x_username !== undefined) {
      const name = String(support_x_username).trim().replace(/^@/, '');
      if (name && !/^[A-Za-z0-9_]{1,15}$/.test(name)) return res.status(400).json({ error: 'X IDは英数字・アンダースコア15文字以内で入力してください' });
      await pool.query("INSERT INTO settings (key, value) VALUES ('support_x_username', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [name]);
    }
    if (attr_check_mode !== undefined) {
      if (!['off', 'record', 'enforce'].includes(attr_check_mode)) return res.status(400).json({ error: '無効なモードです' });
      await pool.query("INSERT INTO settings (key, value) VALUES ('attr_check_mode', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [attr_check_mode]);
    }
    if (ai_score_check_enabled !== undefined) {
      await pool.query(
        "INSERT INTO settings (key, value) VALUES ('ai_score_check_enabled', $1) ON CONFLICT (key) DO UPDATE SET value = $1",
        [ai_score_check_enabled ? 'true' : 'false']
      );
    }
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ===== 称号管理 =====
router.get('/titles', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM titles ORDER BY created_at DESC');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.post('/titles', async (req, res) => {
  const { name, description, point_cost } = req.body;
  try {
    const result = await pool.query(
      'INSERT INTO titles (name, description, point_cost) VALUES ($1, $2, $3) RETURNING *',
      [name, description || null, point_cost || null]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.put('/titles/:id', async (req, res) => {
  const { name, description, point_cost, is_active } = req.body;
  try {
    const result = await pool.query(
      'UPDATE titles SET name=$1, description=$2, point_cost=$3, is_active=$4 WHERE id=$5 RETURNING *',
      [name, description || null, point_cost || null, is_active !== false, req.params.id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.patch('/titles/:id/description', async (req, res) => {
  const { description } = req.body;
  try {
    await pool.query('UPDATE titles SET description=$1 WHERE id=$2', [description || null, req.params.id]);
    res.json({ message: '説明を更新しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.patch('/titles/:id/visibility', async (req, res) => {
  const { is_active } = req.body;
  try {
    await pool.query('UPDATE titles SET is_active=$1 WHERE id=$2', [is_active, req.params.id]);
    res.json({ message: is_active ? 'ショップに表示しました' : 'ショップから非表示にしました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.delete('/titles/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE users SET equipped_title_id=NULL WHERE equipped_title_id=$1', [req.params.id]);
    await client.query('DELETE FROM user_titles WHERE title_id=$1', [req.params.id]);
    await client.query('DELETE FROM titles WHERE id=$1', [req.params.id]);
    await client.query('COMMIT');
    res.json({ message: '削除しました' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

// 称号所持者一覧
router.get('/titles/:id/holders', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT u.id, u.username, ut.acquired_at,
              (u.equipped_title_id = $1) AS is_equipped
       FROM user_titles ut
       JOIN users u ON ut.user_id = u.id
       WHERE ut.title_id = $1
       ORDER BY ut.acquired_at ASC`,
      [req.params.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 称号回収
router.delete('/titles/:titleId/holders/:userId', async (req, res) => {
  const { titleId, userId } = req.params;
  try {
    await pool.query('DELETE FROM user_titles WHERE title_id=$1 AND user_id=$2', [titleId, userId]);
    await pool.query('UPDATE users SET equipped_title_id=NULL WHERE id=$1 AND equipped_title_id=$2', [userId, titleId]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ===== ポイント配布 =====
// 外部最終配布可能なイベント一覧（外部未配布）
router.get('/events/distributable-external', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM events
       WHERE points_distributed_external = FALSE
         AND submission_end IS NOT NULL
         AND submission_end < NOW()
       ORDER BY event_number DESC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 称号付与ヘルパー（内部・外部共通）
async function awardTitle(client, userId, name, description, scope) {
  const existing = await client.query(
    'SELECT id FROM titles WHERE name=$1 AND scope=$2',
    [name, scope]
  );
  let titleId;
  if (existing.rows.length > 0) {
    titleId = existing.rows[0].id;
  } else {
    const tr = await client.query(
      'INSERT INTO titles (name, description, point_cost, is_active, scope) VALUES ($1, $2, NULL, TRUE, $3) RETURNING id',
      [name, description, scope]
    );
    titleId = tr.rows[0].id;
  }
  await client.query(
    'INSERT INTO user_titles (user_id, title_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [userId, titleId]
  );
  return name;
}

// 外部ポイント配布実行
router.post('/events/:id/distribute-points-external', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { award_titles = {} } = req.body || {};

    const eventResult = await client.query('SELECT * FROM events WHERE id=$1', [req.params.id]);
    if (eventResult.rows.length === 0) return res.status(404).json({ error: 'イベントが見つかりません' });
    const event = eventResult.rows[0];
    if (event.points_distributed_external) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'すでに配布済みです' }); }

    // SPイベント：順位に応じて SP を配る（pt・称号・レートはなし）
    if (event.event_type === 'sp') {
      const dist = await computeSpDistribution(client, event);
      for (const row of dist.rows) await addSp(client, row.user_id, row.sp, `SPイベント「${event.name}」${row.rank}位`);
      await addNotices(client, dist.rows.map(r => ({ user_id: r.user_id, kind: 'result', url: `/ranking.html?id=${event.id}`,
        data: { event: event.name, event_id: event.id, rank: r.rank, participants: dist.participants, sp: r.sp } })));
      await client.query('UPDATE events SET points_distributed_external=TRUE, points_distributed_external_at=NOW() WHERE id=$1', [event.id]);
      await client.query('COMMIT');
      return res.json({ message: `${dist.participants}名に SP を配布しました（合計 ${dist.total}SP）` });
    }

    // 配布量は utils/distribution.js の計算（試算と同じ）。ランク用ポイントは従来どおり総合ベストのpt換算
    const dist = await computeExternalDistribution(client, event);
    let distributed = 0;
    const rankUpdateUserIdsExt = [];
    for (const row of dist.rows) {
      await client.query('UPDATE users SET points = points + $1, rank_points = rank_points + $2 WHERE id = $3', [row.total, row.best_pt, row.user_id]);
      await client.query(
        'INSERT INTO point_history (user_id, amount, reason) VALUES ($1, $2, $3)',
        [row.user_id, row.total, `第${event.event_number}回 ${event.name} ${row.rank}位${dist.multiplier > 1 ? `（ポイント${dist.multiplier}倍）` : ''}`]
      );
      // 配布通知で本人に内訳を見せるために保存
      await client.query(
        `INSERT INTO ext_distribution_details (event_id, user_id, rank, total, breakdown) VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (event_id, user_id) DO UPDATE SET rank=$3, total=$4, breakdown=$5::jsonb`,
        [event.id, row.user_id, row.rank, row.total, JSON.stringify({ parts: row.parts, attrs: row.attrs.map(a => ({ attribute: a.attribute, rank: a.rank, n: a.n, rank_bonus: a.rank_bonus, score_bonus: a.score_bonus })), multiplier: dist.multiplier, participants: dist.participants, coop: dist.coop && dist.coop.bonus > 0 ? { pct: dist.coop.reachedPct, pts: dist.coop.bonus } : null })]
      );
      rankUpdateUserIdsExt.push(row.user_id);
      distributed++;
    }
    const rankResult = { rows: dist.rows.map(r => ({ user_id: r.user_id, rank: r.rank })) };
    await noticeResults(client, event, dist.rows, dist.participants);

    // 外部称号付与（総合）― 各ユーザーに最上位1称号のみ付与
    const awardedTitles = [];
    const overallDefs = [
      { key: 'ext_rank1', qualify: r => r === 1,        label: '優勝' },
      { key: 'ext_rank2', qualify: r => r === 2,        label: '準優勝' },
      { key: 'ext_rank3', qualify: r => r === 3,        label: '第3位' },
      { key: 'ext_top10', qualify: r => r <= 10,        label: 'TOP10' },
      { key: 'ext_top30', qualify: r => r <= 30,        label: 'TOP30' },
      { key: 'ext_top50', qualify: r => r <= 50,        label: 'TOP50' },
    ];
    const enabledOverall = overallDefs.filter(d => award_titles[d.key]);
    for (const row of rankResult.rows) {
      const rank = Number(row.rank);
      const bestDef = enabledOverall.find(d => d.qualify(rank));
      if (bestDef) {
        awardedTitles.push(await awardTitle(client, row.user_id,
          `${event.name} ${bestDef.label}`, `${event.name} ${bestDef.label}達成`, 'external'));
      }
    }

    // 外部称号付与（属性別）― 各ユーザーに最上位1称号のみ付与
    const ATTRIBUTES = ['火', '氷', '雷', '光', '闇', '無'];
    const attrDefs = [
      { key: 'ext_attr1',     qualify: r => r === 1, label: '1位' },
      { key: 'ext_attr2',     qualify: r => r === 2, label: '2位' },
      { key: 'ext_attr3',     qualify: r => r === 3, label: '3位' },
      { key: 'ext_attr_top5', qualify: r => r <= 5,  label: 'TOP5' },
    ];
    for (const attr of ATTRIBUTES) {
      // 属性別ランキング取得
      const attrRankResult = await client.query(
        `SELECT s.user_id,
           RANK() OVER (ORDER BY MAX(s.approved_score) DESC) AS rank
         FROM scores s
         WHERE s.event_id=$1 AND s.approved_score IS NOT NULL AND s.attribute=$2 AND s.ranking_scope IN ('public', 'external')
         GROUP BY s.user_id`,
        [req.params.id, attr]
      );
      const enabledAttr = attrDefs.filter(d => award_titles[`${d.key}_${attr}`]);
      for (const row of attrRankResult.rows) {
        const rank = Number(row.rank);
        const bestDef = enabledAttr.find(d => d.qualify(rank));
        if (bestDef) {
          awardedTitles.push(await awardTitle(client, row.user_id,
            `${event.name} ${attr}属性${bestDef.label}`,
            `${event.name} ${attr}属性${bestDef.label}達成`, 'external'));
        }
        // 属性1位3回達成で「X神」称号（外部）
        if (rank === 1 && award_titles[`ext_attr1_${attr}`]) {
          const countResult = await client.query(
            `SELECT COUNT(*) FROM user_titles ut JOIN titles t ON t.id=ut.title_id
             WHERE ut.user_id=$1 AND t.name LIKE $2 AND t.scope='external'`,
            [row.user_id, `%${attr}属性1位`]
          );
          if (parseInt(countResult.rows[0].count) >= 3) {
            const godTitle = `${attr}神`;
            const already = await client.query(
              `SELECT 1 FROM user_titles ut JOIN titles t ON t.id=ut.title_id
               WHERE ut.user_id=$1 AND t.name=$2 AND t.scope='external'`,
              [row.user_id, godTitle]
            );
            if (already.rows.length === 0) {
              awardedTitles.push(await awardTitle(client, row.user_id,
                godTitle, `${attr}属性1位を3回達成`, 'external'));
              }
            }
          }
        }
      }

    await client.query('UPDATE events SET points_distributed_external=TRUE, points_distributed_external_at=NOW() WHERE id=$1', [req.params.id]);
    // ランクとレート：この回を入れてシーズンを計算し直す（終わったシーズンもここで締める）
    await syncSeasons(client);
    await client.query('COMMIT');
    const titleMsg = awardedTitles.length ? `　称号付与: ${[...new Set(awardedTitles)].join(', ')}` : '';
    res.json({ message: `${distributed}名にポイントを配布しました${titleMsg}` });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

// その人の今のシーズンのレート推移（レートランキングから見る用。ランクとレートだけで、pt は返さない）
router.get('/users/:id/rate-progress', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: '不正なIDです' });
  try {
    const u = (await pool.query('SELECT username FROM users WHERE id = $1', [id])).rows[0];
    if (!u) return res.status(404).json({ error: 'ユーザーが見つかりません' });
    const progress = await userProgress(pool, id);
    // 各回のあとのレートの順位（シーズンを最初からたどり直して出す）
    if (progress) {
      const list = seasonsUntil(new Date());
      const i = list.findIndex(s => s.key === progress.season.key);
      const client = await pool.connect();
      try {
        const places = await placesAfterEvents(client, seasonByKey(progress.season.key), list[i - 1] || null, id);
        progress.steps.forEach(s => { const p = places.get(s.event_id); if (p) { s.position = p.position; s.participants = p.participants; } });
      } finally {
        client.release();
      }
    }
    res.json({ username: u.username, progress });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ユーザー一覧（管理用）
router.get('/users', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT u.id, u.username, u.role, u.points, u.gp, u.created_at, u.total_login_days, u.is_internal,
              t.name AS equipped_title
       FROM users u
       LEFT JOIN titles t ON u.equipped_title_id = t.id
       ORDER BY u.created_at DESC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ロール変更
router.patch('/users/:id/role', async (req, res) => {
  const { role } = req.body;
  if (!['user', 'admin'].includes(role)) return res.status(400).json({ error: '無効なロールです' });
  if (String(req.params.id) === String(req.user.id)) return res.status(400).json({ error: '自分のロールは変更できません' });
  try {
    await pool.query('UPDATE users SET role=$1 WHERE id=$2', [role, req.params.id]);
    res.json({ message: role === 'admin' ? '管理者に変更しました' : '一般ユーザーに変更しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 称号付与
router.post('/users/:id/grant-title', async (req, res) => {
  const { title_id } = req.body;
  if (!title_id) return res.status(400).json({ error: '称号を選択してください' });
  try {
    const titleResult = await pool.query('SELECT * FROM titles WHERE id=$1', [title_id]);
    if (titleResult.rows.length === 0) return res.status(404).json({ error: '称号が見つかりません' });
    await pool.query(
      'INSERT INTO user_titles (user_id, title_id) VALUES ($1, $2) ON CONFLICT (user_id, title_id) DO NOTHING',
      [req.params.id, title_id]
    );
    res.json({ message: `「${titleResult.rows[0].name}」を付与しました` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ユーザー削除
router.delete('/users/:id', async (req, res) => {
  if (String(req.params.id) === String(req.user.id)) return res.status(400).json({ error: '自分のアカウントは削除できません' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM user_titles WHERE user_id=$1', [req.params.id]);
    await client.query('DELETE FROM point_history WHERE user_id=$1', [req.params.id]);
    await client.query('DELETE FROM scores WHERE user_id=$1', [req.params.id]);
    await client.query('DELETE FROM users WHERE id=$1', [req.params.id]);
    await client.query('COMMIT');
    res.json({ message: 'ユーザーを削除しました' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

// 手動ポイント付与
router.post('/points/grant', async (req, res) => {
  const { user_id, amount, reason } = req.body;
  if (!amount || isNaN(amount)) return res.status(400).json({ error: '付与ポイント数を入力してください' });
  const pts = parseInt(amount, 10);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let count = 0;
    if (user_id) {
      // 特定ユーザーに付与
      await client.query('UPDATE users SET points = points + $1 WHERE id = $2', [pts, user_id]);
      await client.query('INSERT INTO point_history (user_id, amount, reason) VALUES ($1, $2, $3)', [user_id, pts, reason || '管理者付与']);
      count = 1;
    } else {
      // 全員に付与
      const users = await client.query('SELECT id FROM users');
      for (const u of users.rows) {
        await client.query('UPDATE users SET points = points + $1 WHERE id = $2', [pts, u.id]);
        await client.query('INSERT INTO point_history (user_id, amount, reason) VALUES ($1, $2, $3)', [u.id, pts, reason || '管理者付与（全員）']);
        count++;
      }
    }
    await client.query('COMMIT');
    res.json({ message: `${count}名に ${pts}pt を付与しました` });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

// ポイント履歴一覧（管理用）
router.get('/point-history', async (req, res) => {
  const { user_id, limit = 50, offset = 0, exclude_admin, exclude_dup, sign } = req.query;
  try {
    // 絞り込み：ユーザー / 管理者を除外 / ガチャ重複補償を除外 / 獲得(+)・消費(-)
    const params = [];
    const conds = [];
    if (user_id) { params.push(user_id); conds.push(`ph.user_id = $${params.length}`); }
    if (exclude_admin === '1') conds.push(`u.role <> 'admin'`);
    if (exclude_dup === '1') conds.push(`COALESCE(ph.reason, '') NOT LIKE 'ガチャ重複補償%'`);
    if (sign === 'plus') conds.push('ph.amount > 0');
    else if (sign === 'minus') conds.push('ph.amount < 0');
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const filterParams = [...params];
    params.push(parseInt(limit, 10), parseInt(offset, 10));
    const [rows, countRow] = await Promise.all([
      pool.query(
        `SELECT ph.id, ph.user_id, u.username, ph.amount, ph.reason, ph.created_at
         FROM point_history ph
         JOIN users u ON ph.user_id = u.id
         ${where}
         ORDER BY ph.created_at DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      pool.query(
        `SELECT COUNT(*) FROM point_history ph JOIN users u ON ph.user_id = u.id ${where}`,
        filterParams
      )
    ]);
    res.json({ rows: rows.rows, total: parseInt(countRow.rows[0].count, 10) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 全スコア一覧（管理用）
router.get('/scores', async (req, res) => {
  const { event_id, status } = req.query;
  try {
    let query = `SELECT s.*, u.username, e.event_number, e.name AS event_name
                 FROM scores s
                 JOIN users u ON s.user_id = u.id
                 JOIN events e ON s.event_id = e.id
                 WHERE 1=1`;
    const params = [];
    if (event_id) { params.push(event_id); query += ` AND s.event_id = $${params.length}`; }
    if (status) { params.push(status); query += ` AND s.status = $${params.length}`; }
    query += ' ORDER BY s.updated_at DESC';

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ===== フレーム管理 =====
// 種類は utils/frames.js で決めていて、起動時に frames テーブルへ登録される。管理画面では値段と表示だけ変える
const { FRAMES, getFrameStats, condProgress } = require('../utils/frames');

router.get('/frames', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT f.*, (SELECT string_agg(u.username, '、') FROM user_frames uf JOIN users u ON u.id = uf.user_id WHERE uf.frame_id = f.id) AS owners FROM frames f`
    );
    const order = cls => { const i = FRAMES.findIndex(f => f.cls === cls); return i < 0 ? FRAMES.length : i; };
    res.json(result.rows
      .sort((a, b) => order(a.css_class) - order(b.css_class) || a.id - b.id)
      .map(f => {
        const def = FRAMES.find(x => x.cls === f.css_class);
        return { ...f, conds: def?.conds || null, season: def?.season || null, season_name: def?.season ? seasonByKey(def.season)?.name : null, owners: def?.season ? f.owners : undefined };
      }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// フレームごとの条件を満たしている人と、その人が持っているか（持っていなければ所持ポイント）
//   条件のあるフレーム：スコアのある人を1人ずつ判定（少し重いので、一覧とは別に読む）
//   シーズンのフレーム：そのシーズンの1位。条件を満たしていないのに持っている人も出す
router.get('/frames/achievers', async (req, res) => {
  try {
    const frames = (await pool.query('SELECT id, css_class FROM frames')).rows;
    const owned = (await pool.query('SELECT uf.frame_id, u.id, u.username, u.points FROM user_frames uf JOIN users u ON u.id = uf.user_id')).rows;
    const ownedSet = new Set(owned.map(r => `${r.frame_id}:${r.id}`));
    const out = Object.fromEntries(frames.map(f => [f.id, []]));
    const condFrames = frames.map(f => ({ ...f, def: FRAMES.find(x => x.cls === f.css_class) })).filter(f => f.def?.conds?.length);
    const users = (await pool.query(
      `SELECT DISTINCT u.id, u.username, u.points FROM users u JOIN scores s ON s.user_id = u.id
       WHERE s.approved_score IS NOT NULL AND s.ranking_scope IN ('public', 'external')`
    )).rows;
    for (const u of users) {
      const stats = await getFrameStats(pool, u.id);
      for (const f of condFrames) if (condProgress(f.def.conds, stats).met) out[f.id].push({ id: u.id, username: u.username, points: u.points, met: true });
    }
    for (const f of frames) {
      const def = FRAMES.find(x => x.cls === f.css_class);
      if (def?.season) {
        const w = (await pool.query(
          'SELECT u.id, u.username, u.points FROM seasons_done d JOIN users u ON u.id = d.winner_user_id WHERE d.season_key = $1', [def.season]
        )).rows[0];
        if (w) out[f.id].push({ ...w, met: true });
      }
      // 条件を満たしていないのに持っている人（管理者が条件なしで買った場合など）
      for (const o of owned.filter(o => o.frame_id === f.id && !out[f.id].some(x => x.id === o.id))) out[f.id].push({ id: o.id, username: o.username, points: o.points, met: false });
      out[f.id] = out[f.id].map(x => ({ ...x, owned: ownedSet.has(`${f.id}:${x.id}`) }));
    }
    res.json(out);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.patch('/frames/:id/visibility', async (req, res) => {
  const { is_active } = req.body;
  try {
    await pool.query('UPDATE frames SET is_active=$1 WHERE id=$2', [is_active, req.params.id]);
    res.json({ message: is_active ? 'ショップに表示しました' : 'ショップから非表示にしました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.patch('/frames/:id/price', async (req, res) => {
  const cost = Number(req.body.point_cost);
  if (!Number.isInteger(cost) || cost < 1) return res.status(400).json({ error: '値段は1以上の整数で入れてください' });
  try {
    const r = await pool.query('UPDATE frames SET point_cost=$1 WHERE id=$2 RETURNING name', [cost, req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'フレームが見つかりません' });
    res.json({ message: `「${r.rows[0].name}」の値段を${cost}ptにしました` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ===== 外部最終配布：ボーナス最大値の設定と試算 =====
router.get('/settings/distribution-bonus', async (req, res) => {
  try {
    res.json(await getDistBonusSettings(pool));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.put('/settings/distribution-bonus', async (req, res) => {
  try {
    for (const [name, key] of Object.entries(DIST_BONUS_KEYS)) {
      if (req.body[name] === undefined) continue;
      const v = Math.max(0, parseInt(req.body[name], 10) || 0);
      await pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2', [key, String(v)]);
    }
    res.json(await getDistBonusSettings(pool));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 共闘目標の段階（達成率%と付与pt、全イベント共通）
router.get('/settings/coop-tiers', async (req, res) => {
  try {
    res.json(await getCoopTiers(pool));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.put('/settings/coop-tiers', async (req, res) => {
  try {
    const tiers = (Array.isArray(req.body.tiers) ? req.body.tiers : [])
      .map(t => ({ pct: parseInt(t.pct, 10), pts: parseInt(t.pts, 10) }))
      .filter(t => t.pct > 0 && t.pts >= 0)
      .sort((a, b) => a.pct - b.pct);
    if (!tiers.length) return res.status(400).json({ error: '段階を1つ以上設定してください' });
    await pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2', [COOP_TIERS_KEY, JSON.stringify(tiers)]);
    res.json(tiers);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 共闘目標の状況（管理画面用：合計スコアも返す）と、目標を決める参考に前回の同じ種別の合計
router.get('/events/:id/coop-info', async (req, res) => {
  try {
    const ev = (await pool.query('SELECT * FROM events WHERE id=$1', [req.params.id])).rows[0];
    if (!ev) return res.status(404).json({ error: 'イベントが見つかりません' });
    const sumOf = async id => (await pool.query(
      `SELECT COALESCE(SUM(approved_score), 0)::float AS total, COUNT(DISTINCT user_id)::int AS participants
       FROM scores WHERE event_id = $1 AND approved_score IS NOT NULL AND ranking_scope IN ('public', 'external')`, [id])).rows[0];
    const prevEv = (await pool.query(
      `SELECT id, event_number FROM events WHERE event_type = $1 AND event_number < $2 ORDER BY event_number DESC LIMIT 1`,
      [ev.event_type, ev.event_number])).rows[0];
    const cur = await sumOf(ev.id);
    const status = await getCoopStatus(pool, ev);
    res.json({
      total: cur.total, participants: cur.participants,
      progress: status ? status.progress : null,
      prev: prevEv ? { event_number: prevEv.event_number, ...(await sumOf(prevEv.id)) } : null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 配布前の試算（DBは変更しない）
router.get('/events/:id/distribution-preview', async (req, res) => {
  try {
    const ev = await pool.query('SELECT * FROM events WHERE id=$1', [req.params.id]);
    if (!ev.rows.length) return res.status(404).json({ error: 'イベントが見つかりません' });
    if (ev.rows[0].event_type === 'sp') return res.json({ sp: true, ...(await computeSpDistribution(pool, ev.rows[0])) });
    const dist = await computeExternalDistribution(pool, ev.rows[0]);
    res.json({
      bonus: dist.bonus, multiplier: dist.multiplier, participants: dist.participants,
      coop: dist.coop && { progress: dist.coop.progress, bonus: dist.coop.bonus },
      total: dist.rows.reduce((s, r) => s + r.total, 0),
      rows: dist.rows.map(({ best_pt, ...r }) => r), // pt換算値は管理画面にも出さない
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ===== ガチャアイコン管理 =====
router.get('/gacha/icons', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM gacha_icons ORDER BY id DESC');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.post('/gacha/icons', async (req, res) => {
  const { name, rarity, image_base64 } = req.body;
  if (!name || !rarity || !image_base64)
    return res.status(400).json({ error: '必須項目が不足しています' });
  if (!['SS', 'S', 'A', 'SSR'].includes(rarity))
    return res.status(400).json({ error: '無効なレアリティです' });
  try {
    const uploadResult = await cloudinary.uploader.upload(image_base64, {
      folder: 'hbr-ranking/gacha-icons',
      resource_type: 'image'
    });
    const result = await pool.query(
      'INSERT INTO gacha_icons (name, rarity, image_url) VALUES ($1,$2,$3) RETURNING *',
      [name, rarity, uploadResult.secure_url]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 画像の差し替え（名前・レアリティ・持っている人はそのまま。画像のURLだけ新しくする）
router.patch('/gacha/icons/:id/image', async (req, res) => {
  const { image_base64 } = req.body;
  if (!image_base64) return res.status(400).json({ error: '画像がありません' });
  try {
    const exists = await pool.query('SELECT id FROM gacha_icons WHERE id=$1', [req.params.id]);
    if (!exists.rows.length) return res.status(404).json({ error: 'アイコンが見つかりません' });
    const uploadResult = await cloudinary.uploader.upload(image_base64, {
      folder: 'hbr-ranking/gacha-icons',
      resource_type: 'image'
    });
    const result = await pool.query('UPDATE gacha_icons SET image_url=$1 WHERE id=$2 RETURNING *', [uploadResult.secure_url, req.params.id]);
    res.json({ message: '画像を変更しました', icon: result.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.patch('/gacha/icons/:id/unit', async (req, res) => {
  const { unit } = req.body;
  const VALID_UNITS = ['31A','31B','31C','31D','31E','31F','30G','31X',null,''];
  if (!VALID_UNITS.includes(unit)) return res.status(400).json({ error: '無効な部隊です' });
  try {
    await pool.query('UPDATE gacha_icons SET unit=$1 WHERE id=$2', [unit || null, req.params.id]);
    res.json({ message: '部隊を更新しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.patch('/gacha/icons/:id/rarity', async (req, res) => {
  const { rarity } = req.body;
  if (!['SS', 'S', 'A', 'SSR'].includes(rarity)) return res.status(400).json({ error: '無効なレアリティです' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 討伐ガチャの討伐報酬はSSR前提なので、報酬に使われている間は変更させない
    if (rarity !== 'SSR') {
      const used = await client.query('SELECT name FROM special_gacha_enemies WHERE ssr_icon_id=$1', [req.params.id]);
      if (used.rows.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `討伐ガチャ「${used.rows.map(r => r.name).join('、')}」の討伐報酬に設定されているため変更できません` });
      }
    }
    const result = await client.query('UPDATE gacha_icons SET rarity=$1 WHERE id=$2 RETURNING id', [rarity, req.params.id]);
    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'アイコンが見つかりません' });
    }
    // ピックアップはSS専用。SS以外になったらピックアップ登録を外す
    if (rarity !== 'SS') await client.query('DELETE FROM gacha_pool_pickups WHERE icon_id=$1', [req.params.id]);
    await client.query('COMMIT');
    res.json({ message: `レアリティを${rarity}に変更しました` });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

router.patch('/gacha/icons/:id/visibility', async (req, res) => {
  const { is_active } = req.body;
  try {
    await pool.query('UPDATE gacha_icons SET is_active=$1 WHERE id=$2', [is_active, req.params.id]);
    res.json({ message: is_active ? 'ガチャに表示しました' : 'ガチャから非表示にしました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.delete('/gacha/icons/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE users SET equipped_icon_id=NULL WHERE equipped_icon_id=$1', [req.params.id]);
    await client.query('DELETE FROM user_icons WHERE icon_id=$1', [req.params.id]);
    await client.query('DELETE FROM gacha_icons WHERE id=$1', [req.params.id]);
    await client.query('COMMIT');
    res.json({ message: '削除しました' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

// ===== 討伐ガチャ（期間限定ボス）管理 =====
router.get('/special-gacha/gimmicks', (req, res) => {
  res.json(Object.keys(GIMMICKS).map(gimmickSummary));
});

// 敵ごとの挑戦・討伐状況。画面を開いただけの人（進行状況だけ作られた人）は挑戦者に数えない
router.get('/special-gacha/stats', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT e.id, e.name, e.gimmick, e.max_hp, e.is_active, e.created_at,
              COUNT(p.user_id) FILTER (WHERE p.pull_count > 0 OR p.current_hp < e.max_hp OR p.defeated_at IS NOT NULL)::int AS challengers,
              COUNT(p.user_id) FILTER (WHERE p.defeated_at IS NOT NULL)::int AS defeated,
              COALESCE(SUM(p.pull_count), 0)::int AS total_pulls,
              AVG(p.pull_count) FILTER (WHERE p.defeated_at IS NOT NULL AND p.pull_count > 0) AS avg_pulls_to_defeat,
              AVG(p.current_hp::float / NULLIF(e.max_hp, 0)) FILTER (WHERE p.defeated_at IS NULL AND (p.pull_count > 0 OR p.current_hp < e.max_hp)) AS avg_hp_ratio
       FROM special_gacha_enemies e
       LEFT JOIN user_special_gacha_progress p ON p.enemy_id = e.id
       GROUP BY e.id
       ORDER BY e.id DESC`
    );
    res.json({
      pull_cost: SPECIAL_GACHA_PULL_COST,
      enemies: result.rows.map(r => ({
        ...r,
        gimmick_label: gimmickSummary(r.gimmick).label,
        avg_pulls_to_defeat: r.avg_pulls_to_defeat == null ? null : Number(r.avg_pulls_to_defeat),
        avg_hp_ratio: r.avg_hp_ratio == null ? null : Number(r.avg_hp_ratio),
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.get('/special-gacha/enemies', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT e.*, gi.name AS ssr_icon_name, gi.image_url AS ssr_icon_image_url
       FROM special_gacha_enemies e
       LEFT JOIN gacha_icons gi ON gi.id = e.ssr_icon_id
       ORDER BY e.id DESC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.post('/special-gacha/enemies', async (req, res) => {
  const { name, image_base64, ssr_icon_id, gimmick = 'normal' } = req.body;
  if (!name || !image_base64 || !ssr_icon_id)
    return res.status(400).json({ error: '必須項目が不足しています' });
  if (!GIMMICKS[gimmick])
    return res.status(400).json({ error: '無効なギミックです' });
  const iconCheck = await pool.query('SELECT id FROM gacha_icons WHERE id=$1', [ssr_icon_id]);
  if (iconCheck.rows.length === 0)
    return res.status(400).json({ error: '指定されたアイコンが見つかりません' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const uploadResult = await cloudinary.uploader.upload(image_base64, {
      folder: 'hbr-ranking/special-gacha-enemies',
      resource_type: 'image'
    });
    await client.query('UPDATE special_gacha_enemies SET is_active=FALSE WHERE is_active=TRUE');
    const result = await client.query(
      'INSERT INTO special_gacha_enemies (name, image_url, max_hp, ssr_icon_id, is_active, gimmick) VALUES ($1,$2,$3,$4,TRUE,$5) RETURNING *',
      [name, uploadResult.secure_url, GIMMICKS[gimmick].max_hp, ssr_icon_id, gimmick]
    );
    await client.query('COMMIT');
    res.json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

router.delete('/special-gacha/enemies/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM special_gacha_enemies WHERE id=$1', [req.params.id]);
    res.json({ message: '削除しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.get('/gacha/settings', async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT key, value FROM settings WHERE key IN ('gacha_ss_rate','gacha_s_rate','gacha_a_rate','gacha_single_cost','gacha_multi_cost','gacha_show_nav','gacha_dup_ss_pts','gacha_dup_s_pts','gacha_dup_a_pts')"
    );
    const map = {};
    result.rows.forEach(r => { map[r.key] = r.value; });
    res.json({
      ss_rate: map.gacha_ss_rate || '3',
      s_rate: map.gacha_s_rate || '15',
      a_rate: map.gacha_a_rate || '82',
      single_cost: map.gacha_single_cost || '50',
      multi_cost: map.gacha_multi_cost || '450',
      show_nav: map.gacha_show_nav === 'true',
      dup_ss_pts: map.gacha_dup_ss_pts || '30',
      dup_s_pts: map.gacha_dup_s_pts || '10',
      dup_a_pts: map.gacha_dup_a_pts || '3'
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.put('/gacha/settings', async (req, res) => {
  const { ss_rate, s_rate, a_rate, single_cost, multi_cost, show_nav, dup_ss_pts, dup_s_pts, dup_a_pts } = req.body;
  try {
    const updates = {
      gacha_ss_rate: ss_rate, gacha_s_rate: s_rate, gacha_a_rate: a_rate,
      gacha_single_cost: single_cost, gacha_multi_cost: multi_cost,
      gacha_show_nav: show_nav !== undefined ? String(show_nav) : undefined,
      gacha_dup_ss_pts: dup_ss_pts, gacha_dup_s_pts: dup_s_pts, gacha_dup_a_pts: dup_a_pts
    };
    for (const [key, value] of Object.entries(updates)) {
      if (value !== undefined) {
        await pool.query(
          'INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2',
          [key, String(value)]
        );
      }
    }
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ===== ガチャプール管理 =====
router.get('/gacha/pools/stats', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT gp.id, gp.name, gp.rerun_of,
              COUNT(CASE WHEN l.pull_type='single' THEN 1 END)::int AS single_count,
              COUNT(CASE WHEN l.pull_type='multi'  THEN 1 END)::int AS multi_count,
              (COUNT(CASE WHEN l.pull_type='single' THEN 1 END) +
               COUNT(CASE WHEN l.pull_type='multi'  THEN 1 END) * 10)::int AS total_pulls
       FROM gacha_pools gp
       LEFT JOIN gacha_pull_logs l ON l.pool_id = gp.id
       WHERE gp.id != 2
       GROUP BY gp.id, gp.name, gp.rerun_of
       ORDER BY gp.order_index ASC, gp.id ASC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.get('/gacha/pools', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT gp.id, gp.name, gp.description, gp.image_url, gp.is_active, gp.order_index, gp.created_at,
              gp.start_at, gp.end_at, gp.side, gp.ss_rate::float AS ss_rate, gp.s_rate::float AS s_rate, gp.single_cost, gp.multi_cost, gp.last_guarantee, gp.last_unowned, gp.pull_types, gp.pull_limit, gp.entry_cond, gp.no_gp_exchange, gp.currency,
              gp.rerun_of, src.name AS rerun_of_name, src.start_at AS rerun_of_start,
              (SELECT COUNT(*)::int FROM gacha_pools r WHERE r.rerun_of = gp.id) AS rerun_count,
              COUNT(gpi.icon_id)::int AS icon_count
       FROM gacha_pools gp
       LEFT JOIN gacha_pools src ON src.id = gp.rerun_of
       LEFT JOIN gacha_pool_icons gpi ON gp.id = gpi.pool_id
       GROUP BY gp.id, src.id
       ORDER BY gp.order_index ASC, gp.id ASC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 復刻：設定・アイコン・ピックアップ・画像をコピーした新しいガチャを作る（引いた記録と回数制限は別々になる）。
// 復刻の復刻でも、元は最初のガチャにする
router.post('/gacha/pools/:id/rerun', async (req, res) => {
  const { name, start_at, end_at } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'ガチャ名を入力してください' });
  if (start_at && end_at && new Date(start_at) >= new Date(end_at)) return res.status(400).json({ error: '終了は開始より後にしてください' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const src = (await client.query('SELECT * FROM gacha_pools WHERE id=$1', [req.params.id])).rows[0];
    if (!src) { await client.query('ROLLBACK'); return res.status(404).json({ error: '見つかりません' }); }
    const r = (await client.query(
      `INSERT INTO gacha_pools (name, description, image_url, is_active, order_index, start_at, end_at, side, ss_rate, s_rate, single_cost, multi_cost,
         last_guarantee, last_unowned, pull_types, pull_limit, entry_cond, no_gp_exchange, rerun_of, currency)
       VALUES ($1,$2,$3,TRUE,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
      [String(name).trim().slice(0, 100), src.description, src.image_url, src.order_index, start_at || null, end_at || null, src.side, src.ss_rate, src.s_rate,
        src.single_cost, src.multi_cost, src.last_guarantee, src.last_unowned, src.pull_types, src.pull_limit, src.entry_cond, src.no_gp_exchange, src.rerun_of || src.id, src.currency])).rows[0];
    await client.query('INSERT INTO gacha_pool_icons (pool_id, icon_id) SELECT $1, icon_id FROM gacha_pool_icons WHERE pool_id=$2', [r.id, src.id]);
    await client.query('INSERT INTO gacha_pool_pickups (pool_id, icon_id) SELECT $1, icon_id FROM gacha_pool_pickups WHERE pool_id=$2', [r.id, src.id]);
    await client.query('COMMIT');
    res.json({ message: '復刻のガチャを作りました', pool: r });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

router.post('/gacha/pools', async (req, res) => {
  const { name, description, order_index, start_at, end_at, side } = req.body;
  if (!name) return res.status(400).json({ error: 'ガチャ名を入力してください' });
  // SPガチャ（作るときだけ選べる）：単発のみ・GP交換なし
  const isSp = req.body.currency === 'sp';
  try {
    const result = await pool.query(
      'INSERT INTO gacha_pools (name, description, order_index, start_at, end_at, side, currency, pull_types, no_gp_exchange) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
      [name, description || null, parseInt(order_index) || 0, start_at || null, end_at || null, side === '裏' ? '裏' : '表', isSp ? 'sp' : null, isSp ? 'single' : null, isSp]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.patch('/gacha/pools/:id/image', async (req, res) => {
  const { image_base64 } = req.body;
  if (!image_base64) return res.status(400).json({ error: '画像データが必要です' });
  try {
    const up = await cloudinary.uploader.upload(image_base64, { folder: 'hbr-ranking/gacha-pools', resource_type: 'image' });
    await pool.query('UPDATE gacha_pools SET image_url=$1 WHERE id=$2', [up.secure_url, req.params.id]);
    res.json({ image_url: up.secure_url });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ガチャごとの確率・コスト・10連の最後の1枚の確定（空欄・null なら標準のガチャ設定と同じ）
router.patch('/gacha/pools/:id/rates', async (req, res) => {
  const num = v => (v === '' || v === null || v === undefined ? null : Number(v));
  const ss = num(req.body.ss_rate), s = num(req.body.s_rate), single = num(req.body.single_cost), multi = num(req.body.multi_cost);
  if ([ss, s].some(v => v !== null && (!Number.isFinite(v) || v < 0 || v > 100))) return res.status(400).json({ error: '確率は0〜100で入力してください' });
  if ([single, multi].some(v => v !== null && (!Number.isInteger(v) || v < 0))) return res.status(400).json({ error: 'コストは0以上の整数で入力してください' });
  try {
    // 片方だけ上書きしても合計が100を超えないか、標準の値と合わせて確かめる
    const st = await pool.query("SELECT key, value FROM settings WHERE key IN ('gacha_ss_rate','gacha_s_rate')");
    const m = Object.fromEntries(st.rows.map(r => [r.key, parseFloat(r.value)]));
    const effSS = ss ?? (m.gacha_ss_rate ?? 3), effS = s ?? (m.gacha_s_rate ?? 15);
    if (effSS + effS > 100) return res.status(400).json({ error: `SSとSの確率の合計が100%を超えています（${effSS}+${effS}）` });
    const guarantee = req.body.last_guarantee === 'SS' ? 'SS' : null; // 空なら標準（S以上確定）
    const types = ['single', 'multi'].includes(req.body.pull_types) ? req.body.pull_types : null; // 空なら両方
    const limit = num(req.body.pull_limit);
    if (limit !== null && (!Number.isInteger(limit) || limit < 1)) return res.status(400).json({ error: '回数制限は1以上の整数で入力してください（空欄で無制限）' });
    const noEx = req.body.no_gp_exchange === true;
    const unowned = req.body.last_unowned === true;
    // SPガチャは単発のみ・GP交換なしのまま
    const cur = (await pool.query('SELECT currency FROM gacha_pools WHERE id=$1', [req.params.id])).rows[0];
    if (cur && cur.currency === 'sp') {
      await pool.query('UPDATE gacha_pools SET pull_types=$1, pull_limit=$2, no_gp_exchange=TRUE WHERE id=$3', ['single', limit, req.params.id]);
      return res.json({ message: '回数制限を保存しました（SPガチャの値段・出方は決まりです）' });
    }
    const r = await pool.query('UPDATE gacha_pools SET ss_rate=$1, s_rate=$2, single_cost=$3, multi_cost=$4, last_guarantee=$5, pull_types=$6, pull_limit=$7, no_gp_exchange=$8, last_unowned=$9 WHERE id=$10 RETURNING *', [ss, s, single, multi, guarantee, types, limit, noEx, unowned, req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: '見つかりません' });
    res.json({ message: '引き方・確率・コストを保存しました', pool: r.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 解放条件（events が空なら条件なし）
router.patch('/gacha/pools/:id/entry', async (req, res) => {
  const b = req.body || {};
  const events = [...new Set((Array.isArray(b.events) ? b.events : []).map(Number))].filter(n => Number.isInteger(n) && n > 0);
  let cond = null;
  if (events.length) {
    const attrs = [...new Set(Array.isArray(b.attrs) ? b.attrs : [])].filter(a => ATTRIBUTES.includes(a));
    const count = b.count === 'total' ? 'total' : 'per';
    const min = Number(b.min_attrs || 1);
    // 1つのイベントで投稿できるのは属性の数まで。合計ならそれにイベントの数を掛けた数まで
    const max = (attrs.length || ATTRIBUTES.length) * (count === 'total' ? events.length : 1);
    if (!Number.isInteger(min) || min < 1 || min > max) return res.status(400).json({ error: `必要な数は1〜${max}で入力してください` });
    cond = { events, mode: b.mode === 'any' ? 'any' : 'all', attrs, min_attrs: min, count, hide: b.hide === true, admin_pull: b.admin_pull === true };
  }
  try {
    if (cond) {
      const ev = await pool.query('SELECT COUNT(*)::int AS n FROM events WHERE id = ANY($1::int[])', [cond.events]);
      if (ev.rows[0].n !== cond.events.length) return res.status(400).json({ error: '見つからないイベントが含まれています' });
    }
    const r = await pool.query('UPDATE gacha_pools SET entry_cond=$1 WHERE id=$2 RETURNING id', [cond, req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: '見つかりません' });
    res.json({ message: cond ? '解放条件を保存しました' : '解放条件をなくしました', entry_cond: cond });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.put('/gacha/pools/:id', async (req, res) => {
  const { name, description, is_active, order_index, start_at, end_at, side } = req.body;
  if (!name) return res.status(400).json({ error: 'ガチャ名を入力してください' });
  try {
    // 期間は送られてきたときだけ変える（基本情報だけの保存で期間が消えないように。期間の変更は /period で）
    const hasPeriod = 'start_at' in req.body || 'end_at' in req.body;
    const result = await pool.query(
      `UPDATE gacha_pools SET name=$1, description=$2, is_active=$3, order_index=$4,
         start_at = CASE WHEN $9 THEN $5::timestamptz ELSE start_at END, end_at = CASE WHEN $9 THEN $6::timestamptz ELSE end_at END, side=$7
       WHERE id=$8 RETURNING *`,
      [name, description || null, is_active !== false, parseInt(order_index) || 0, start_at || null, end_at || null, side === '裏' ? '裏' : '表', req.params.id, hasPeriod]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: '見つかりません' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// プール期間のみ更新
router.patch('/gacha/pools/:id/period', async (req, res) => {
  const { start_at, end_at } = req.body;
  try {
    await pool.query(
      'UPDATE gacha_pools SET start_at=$1, end_at=$2 WHERE id=$3',
      [start_at || null, end_at || null, req.params.id]
    );
    res.json({ message: '期間を更新しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.delete('/gacha/pools/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM gacha_pools WHERE id=$1', [req.params.id]);
    res.json({ message: '削除しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// プール内アイコン一覧
router.get('/gacha/pools/:id/icons', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT gi.id FROM gacha_pool_icons gpi
       JOIN gacha_icons gi ON gi.id = gpi.icon_id
       WHERE gpi.pool_id = $1`,
      [req.params.id]
    );
    res.json(result.rows.map(r => r.id));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// プール内アイコン一括更新（icon_ids で全置換）
router.put('/gacha/pools/:id/icons', async (req, res) => {
  const { icon_ids } = req.body;
  if (!Array.isArray(icon_ids)) return res.status(400).json({ error: 'icon_ids が必要です' });
  // SPガチャに入れられるのは SS と SSR だけ
  const cur = (await pool.query('SELECT currency FROM gacha_pools WHERE id=$1', [req.params.id])).rows[0];
  if (cur && cur.currency === 'sp' && icon_ids.length) {
    const bad = await pool.query(`SELECT COUNT(*)::int AS n FROM gacha_icons WHERE id = ANY($1::int[]) AND rarity NOT IN ('SS', 'SSR')`, [icon_ids.map(Number)]);
    if (bad.rows[0].n) return res.status(400).json({ error: 'SPガチャに入れられるのは SS と SSR のアイコンだけです' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM gacha_pool_icons WHERE pool_id=$1', [req.params.id]);
    for (const iconId of icon_ids) {
      await client.query(
        'INSERT INTO gacha_pool_icons (pool_id, icon_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [req.params.id, iconId]
      );
    }
    await client.query('COMMIT');
    res.json({ message: 'アイコン設定を更新しました' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

// プールのピックアップアイコン取得
router.get('/gacha/pools/:id/pickups', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT icon_id FROM gacha_pool_pickups WHERE pool_id=$1',
      [req.params.id]
    );
    res.json(result.rows.map(r => r.icon_id));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// プールのピックアップアイコン一括更新
router.put('/gacha/pools/:id/pickups', async (req, res) => {
  const { icon_ids } = req.body;
  if (!Array.isArray(icon_ids)) return res.status(400).json({ error: 'icon_ids が必要です' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM gacha_pool_pickups WHERE pool_id=$1', [req.params.id]);
    for (const iconId of icon_ids) {
      await client.query(
        'INSERT INTO gacha_pool_pickups (pool_id, icon_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [req.params.id, iconId]
      );
    }
    await client.query('COMMIT');
    res.json({ message: 'ピックアップ設定を更新しました' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

// ===== ログインボーナス（デイリーバトル）設定 =====
router.get('/login-bonus-settings', async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT key, value FROM settings WHERE key LIKE 'login_bonus_score_%'"
    );
    const pts = { m2: 10, m1: 15, '0': 25, p1: 45, p2: 100 };
    result.rows.forEach(r => { pts[r.key.replace('login_bonus_score_', '')] = parseInt(r.value); });
    res.json(pts);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.put('/login-bonus-settings', async (req, res) => {
  const keys = ['m2', 'm1', '0', 'p1', 'p2'];
  try {
    for (const k of keys) {
      const v = parseInt(req.body[k]);
      if (isNaN(v) || v < 0) return res.status(400).json({ error: '無効な値です' });
      await pool.query(
        "INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2",
        [`login_bonus_score_${k}`, String(v)]
      );
    }
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// デイリーバトル 敵カード（複数登録・ランダム表示）
router.get('/login-bonus/enemies', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM login_bonus_enemies ORDER BY created_at DESC');
    res.json(r.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.post('/login-bonus/enemies', upload.single('image'), async (req, res) => {
  const { name } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: '名前は必須です' });
  if (!req.file) return res.status(400).json({ error: '画像は必須です' });
  try {
    const result = await new Promise((resolve, reject) => {
      cloudinary.uploader
        // 表示は最大280px幅なので、保存時点で幅800pxまでに縮めて画質も自動調整する
        .upload_stream({ folder: 'hbr-ranking/login-bonus', resource_type: 'image', quality: 'auto:good', fetch_format: 'auto', width: 800, crop: 'limit' }, (err, r) => {
          if (err) reject(err); else resolve(r);
        })
        .end(req.file.buffer);
    });
    const r = await pool.query(
      'INSERT INTO login_bonus_enemies (name, image_url) VALUES ($1,$2) RETURNING *',
      [name.trim(), result.secure_url]
    );
    res.json(r.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.delete('/login-bonus/enemies/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM login_bonus_enemies WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ===== 特別ログインボーナス =====
router.get('/special-bonuses', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM special_login_bonuses ORDER BY created_at DESC'
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.post('/special-bonuses', async (req, res) => {
  const { title, start_date, end_date, max_claims, points_per_claim } = req.body;
  if (!title || !start_date || !end_date || !max_claims || !points_per_claim)
    return res.status(400).json({ error: '全項目を入力してください' });
  try {
    const result = await pool.query(
      'INSERT INTO special_login_bonuses (title, start_date, end_date, max_claims, points_per_claim) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [title, start_date, end_date, parseInt(max_claims), parseInt(points_per_claim)]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.put('/special-bonuses/:id', async (req, res) => {
  const { title, start_date, end_date, max_claims, points_per_claim, is_active } = req.body;
  try {
    const result = await pool.query(
      'UPDATE special_login_bonuses SET title=$1, start_date=$2, end_date=$3, max_claims=$4, points_per_claim=$5, is_active=$6 WHERE id=$7 RETURNING *',
      [title, start_date, end_date, parseInt(max_claims), parseInt(points_per_claim), is_active, req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: '見つかりません' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.delete('/special-bonuses/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM special_login_bonuses WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ===== 内部/外部管理 (admin3用) =====

// ユーザーの is_internal フラグ更新
router.patch('/users/:id/internal', async (req, res) => {
  const { is_internal } = req.body;
  try {
    await pool.query('UPDATE users SET is_internal=$1 WHERE id=$2', [!!is_internal, req.params.id]);
    res.json({ message: '更新しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// パスワード強制変更
router.patch('/users/:id/password', async (req, res) => {
  const { new_password } = req.body;
  try {
    const loginId = (await pool.query('SELECT user_code FROM users WHERE id = $1', [req.params.id])).rows[0]?.user_code;
    const pwErr = require('../utils/password').passwordError(new_password, loginId);
    if (pwErr) return res.status(400).json({ error: pwErr });
    const bcrypt = require('bcryptjs');
    const hash = await bcrypt.hash(new_password, 10);
    await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [hash, req.params.id]);
    res.json({ message: 'パスワードを変更しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 称号一覧（scope付き）
router.get('/titles', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM titles ORDER BY id ASC');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 称号の scope 更新
router.patch('/titles/:id/scope', async (req, res) => {
  const { scope } = req.body;
  if (!['common', 'internal', 'external'].includes(scope))
    return res.status(400).json({ error: '無効なスコープです' });
  try {
    await pool.query('UPDATE titles SET scope=$1 WHERE id=$2', [scope, req.params.id]);
    res.json({ message: '更新しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 敵の external_image_url 更新（URLのみ、JSON）
router.patch('/enemies/:id/external-image', async (req, res) => {
  const { image_url } = req.body;
  try {
    await pool.query('UPDATE enemies SET external_image_url=$1 WHERE id=$2', [image_url || null, req.params.id]);
    res.json({ message: '更新しました', image_url: image_url || null });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 敵の external_image_url をファイルアップロードで更新
router.post('/enemies/:id/external-image/upload', upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '画像ファイルが必要です' });
  try {
    const uploadResult = await new Promise((resolve, reject) => {
      cloudinary.uploader
        .upload_stream({ folder: 'hbr-ranking/enemies-external', resource_type: 'image' }, (err, result) => {
          if (err) reject(err);
          else resolve(result);
        })
        .end(req.file.buffer);
    });
    await pool.query('UPDATE enemies SET external_image_url=$1 WHERE id=$2', [uploadResult.secure_url, req.params.id]);
    res.json({ image_url: uploadResult.secure_url });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 全イベントの敵一覧（external_image_url管理用）
router.get('/enemies', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT en.id, en.name, en.image_url, en.external_image_url, e.name AS event_name, e.event_number
       FROM enemies en
       JOIN events e ON en.event_id = e.id
       ORDER BY e.event_number DESC, en.order_index ASC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// Cloudinary使用量
router.get('/cloudinary/usage', async (req, res) => {
  try {
    const usage = await fetchUsage(req.query.force === '1');
    res.json(usage);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 帯域制限設定 取得
router.get('/cloudinary/limit', async (req, res) => {
  try {
    const r = await pool.query("SELECT value FROM settings WHERE key='cloudinary_bw_limit'");
    res.json({ limit: r.rows[0]?.value ?? null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 帯域制限設定 保存
router.put('/cloudinary/limit', async (req, res) => {
  try {
    const { limit } = req.body;
    const val = (limit === null || limit === '' || limit === undefined) ? null : String(Number(limit));
    await pool.query(
      "INSERT INTO settings (key,value) VALUES ('cloudinary_bw_limit',$1) ON CONFLICT (key) DO UPDATE SET value=$1",
      [val]
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 動画承認待ち一覧
router.get('/pending-videos', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT pv.id, pv.event_id, pv.attribute, pv.video_url, pv.status, pv.created_at,
              pv.pending_score, pv.pending_image_url,
              e.name AS event_name, e.event_number,
              u.id AS user_id, u.username
       FROM pending_videos pv
       JOIN events e ON e.id = pv.event_id
       JOIN users u ON u.id = pv.user_id
       WHERE pv.status = 'pending'
       ORDER BY pv.created_at ASC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 動画承認
router.post('/pending-videos/:id/approve', async (req, res) => {
  try {
    const pv = await pool.query('SELECT * FROM pending_videos WHERE id = $1', [req.params.id]);
    if (!pv.rows.length) return res.status(404).json({ error: '見つかりません' });
    const video = pv.rows[0];
    if (video.status !== 'pending') return res.status(400).json({ error: '既に処理済みです' });

    const scoreRow = await pool.query(
      `SELECT is_anonymous, ranking_scope FROM scores WHERE user_id = $1 AND event_id = $2 AND attribute = $3`,
      [video.user_id, video.event_id, video.attribute]
    );
    const s = scoreRow.rows[0] || {};

    await pool.query(
      `UPDATE pending_videos SET status = 'approved', updated_at = NOW() WHERE id = $1`,
      [video.id]
    );

    await pool.query(
      `INSERT INTO video_board (user_id, event_id, attribute, video_url, approved_image_url, approved_score, is_anonymous, ranking_scope)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (user_id, event_id, attribute, video_url) DO UPDATE SET
         approved_image_url = EXCLUDED.approved_image_url,
         approved_score = EXCLUDED.approved_score,
         is_anonymous = EXCLUDED.is_anonymous`,
      [video.user_id, video.event_id, video.attribute, video.video_url,
       video.pending_image_url, video.pending_score,
       s.is_anonymous ?? false, s.ranking_scope ?? 'public']
    );

    res.json({ message: '承認しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 動画却下
router.post('/pending-videos/:id/reject', async (req, res) => {
  const { note } = req.body;
  try {
    const result = await pool.query(
      `UPDATE pending_videos SET status = 'rejected', admin_note = $2, updated_at = NOW() WHERE id = $1 RETURNING id`,
      [req.params.id, note || null]
    );
    if (!result.rows.length) return res.status(404).json({ error: '見つかりません' });
    res.json({ message: '却下しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ---- チャートゲームデータ管理 ----

// 戻り値は { line: CSV上の行番号, cols: 列の配列 }（ヘッダ行は除く）
// 1\u884C\u3092\u5217\u306B\u5206\u3051\u308B\uFF08"..." \u3067\u56F2\u3093\u3060\u5217\u306F\u30AB\u30F3\u30DE\u3092\u542B\u3081\u3089\u308C\u308B\u3002"" \u306F " 1\u6587\u5B57\uFF09
function splitCSVLine(text) {
  const cols = [];
  let cur = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { cols.push(cur); cur = ''; }
    else cur += ch;
  }
  cols.push(cur);
  return cols.map(s => s.trim());
}

function parseCSVBuffer(buf) {
  return buf.toString('utf-8').replace(/^\uFEFF/, '').split('\n')
    .map((text, i) => ({ line: i + 1, cols: splitCSVLine(text) }))
    .slice(1)
    .filter(r => r.cols.some(Boolean));
}

// スキップ理由は多すぎるとアラートが埋まるので先頭だけ返す
function importResultMessage(label, count, updated, skips) {
  let msg = `${label}: ${count}件追加・${updated}件更新・${skips.length}件スキップ`;
  if (skips.length) msg += `\n` + skips.slice(0, 10).join('\n') + (skips.length > 10 ? `\n…ほか${skips.length - 10}件` : '');
  return msg;
}

// CSV取り込みは途中で失敗したら全件ロールバックする
async function inTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// CSVにない行・全削除の対象のうち、チャートで使われていないものだけ消す
// kind: characters / styles / skills、keepIds: 残す行のid（CSVにあった行）
const CHART_MASTER = {
  characters: { table: 'chart_characters', label: 'キャラ', used: 'SELECT 1 FROM chart_members u WHERE u.character_id = t.id' },
  styles: { table: 'chart_styles', label: 'スタイル', used: 'SELECT 1 FROM chart_members u WHERE u.style_id = t.id' },
  skills: { table: 'chart_skills', label: '技', used: 'SELECT 1 FROM chart_actions u WHERE u.skill_id = t.id' },
};
async function deleteUnusedChartRows(client, kind, keepIds = []) {
  const m = CHART_MASTER[kind];
  const kept = await client.query(
    `SELECT t.name FROM ${m.table} t WHERE NOT (t.id = ANY($1::int[])) AND EXISTS (${m.used}) ORDER BY t.id`, [keepIds]);
  const del = await client.query(
    `DELETE FROM ${m.table} t WHERE NOT (t.id = ANY($1::int[])) AND NOT EXISTS (${m.used})`, [keepIds]);
  return { deleted: del.rowCount, kept: kept.rows.map(r => r.name) };
}
function deleteResultMessage(prefix, r) {
  let msg = `${prefix}: ${r.deleted}件削除`;
  if (r.kept.length) msg += `・${r.kept.length}件はチャートで使用中のため残しました（${r.kept.slice(0, 5).join('、')}${r.kept.length > 5 ? ' ほか' : ''}）`;
  return msg;
}
// CSV取り込み後の同期（sync=1 のとき）。スキップがあったときは消しすぎないよう何もしない
async function syncAfterImport(client, req, kind, keepIds, skips) {
  if (req.body?.sync !== '1') return '';
  const label = CHART_MASTER[kind].label;
  if (skips.length) return `\nスキップした行があるため、CSVにない${label}の削除はしませんでした`;
  return '\n' + deleteResultMessage(`CSVにない${label}`, await deleteUnusedChartRows(client, kind, keepIds));
}

router.get('/chart-data/stats', async (req, res) => {
  try {
    const [chars, styles, skills] = await Promise.all([
      pool.query('SELECT COUNT(*) FROM chart_characters'),
      pool.query('SELECT COUNT(*) FROM chart_styles'),
      pool.query('SELECT COUNT(*) FROM chart_skills'),
    ]);
    res.json({
      characters: parseInt(chars.rows[0].count),
      styles: parseInt(styles.rows[0].count),
      skills: parseInt(skills.rows[0].count),
    });
  } catch (err) { res.status(500).json({ error: 'サーバーエラー' }); }
});

// チャート用アイコン（キャラごとに1枚）
router.get('/chart-data/characters', async (req, res) => {
  try {
    const r = await pool.query('SELECT id, name, abbreviation, sort_order, icon_url FROM chart_characters ORDER BY sort_order, name');
    res.json(r.rows);
  } catch (err) { console.error(err); res.status(500).json({ error: 'サーバーエラー' }); }
});

router.post('/chart-data/characters/:id/icon', upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '画像ファイルが必要です' });
  try {
    const uploadResult = await new Promise((resolve, reject) => {
      cloudinary.uploader
        .upload_stream({ folder: 'hbr-ranking/chart-icons', resource_type: 'image' }, (err, result) => {
          if (err) reject(err);
          else resolve(result);
        })
        .end(req.file.buffer);
    });
    const r = await pool.query('UPDATE chart_characters SET icon_url=$1 WHERE id=$2 RETURNING id', [uploadResult.secure_url, req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'キャラが見つかりません' });
    res.json({ icon_url: uploadResult.secure_url });
  } catch (err) { console.error(err); res.status(500).json({ error: 'サーバーエラー' }); }
});

router.delete('/chart-data/characters/:id/icon', async (req, res) => {
  try {
    await pool.query('UPDATE chart_characters SET icon_url=NULL WHERE id=$1', [req.params.id]);
    res.json({ message: '削除しました' });
  } catch (err) { console.error(err); res.status(500).json({ error: 'サーバーエラー' }); }
});

router.post('/chart-data/import-characters', upload.single('csv'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'ファイルがありません' });
  try {
    const rows = parseCSVBuffer(req.file.buffer);
    const message = await inTransaction(async client => {
      let count = 0, updated = 0;
      const skips = [], ids = [];
      for (const { line, cols: [sort_order, name, abbreviation] } of rows) {
        if (!name) { skips.push(`${line}行目: キャラ名が空です`); continue; }
        const r = await client.query(
          `INSERT INTO chart_characters (name, abbreviation, sort_order) VALUES ($1, $2, $3)
           ON CONFLICT (name) DO UPDATE SET abbreviation=$2, sort_order=$3
           RETURNING id, (xmax = 0) AS inserted`,
          [name, abbreviation || null, parseInt(sort_order) || 0]
        );
        ids.push(r.rows[0].id);
        if (r.rows[0].inserted) count++; else updated++;
      }
      return importResultMessage('キャラクター', count, updated, skips) + await syncAfterImport(client, req, 'characters', ids, skips);
    });
    res.json({ message });
  } catch (err) { console.error(err); res.status(500).json({ error: 'サーバーエラー' }); }
});

router.post('/chart-data/import-styles', upload.single('csv'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'ファイルがありません' });
  try {
    const rows = parseCSVBuffer(req.file.buffer);
    const message = await inTransaction(async client => {
      let count = 0, updated = 0;
      const skips = [];
      const ids = [];
      for (const { line, cols: [style_name, abbreviation, character_name, has_special] } of rows) {
        if (!character_name || !style_name) { skips.push(`${line}行目: スタイル名かキャラ名が空です`); continue; }
        const c = await client.query('SELECT id FROM chart_characters WHERE name=$1', [character_name]);
        if (!c.rows.length) { skips.push(`${line}行目: キャラ「${character_name}」が未登録です`); continue; }
        const r = await client.query(
          `INSERT INTO chart_styles (character_id, name, abbreviation, has_special_skill) VALUES ($1, $2, $3, $4)
           ON CONFLICT (character_id, name) DO UPDATE SET abbreviation=$3, has_special_skill=$4
           RETURNING id, (xmax = 0) AS inserted`,
          [c.rows[0].id, style_name, abbreviation || null, has_special === '1']
        );
        ids.push(r.rows[0].id);
        if (r.rows[0].inserted) count++; else updated++;
      }
      return importResultMessage('スタイル', count, updated, skips) + await syncAfterImport(client, req, 'styles', ids, skips);
    });
    res.json({ message });
  } catch (err) { console.error(err); res.status(500).json({ error: 'サーバーエラー' }); }
});

router.post('/chart-data/import-skills', upload.single('csv'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'ファイルがありません' });
  try {
    const rows = parseCSVBuffer(req.file.buffer);
    const message = await inTransaction(async client => {
      let count = 0, updated = 0;
      const skips = [];
      const ids = [];
      for (const { line, cols: [skill_name, abbreviation, style_name, character_name, has_target, is_special] } of rows) {
        if (!skill_name) { skips.push(`${line}行目: 技名が空です`); continue; }
        let charId = null;
        if (character_name) {
          const c = await client.query('SELECT id FROM chart_characters WHERE name=$1', [character_name]);
          if (!c.rows.length) { skips.push(`${line}行目: キャラ「${character_name}」が未登録です`); continue; }
          charId = c.rows[0].id;
        }
        let styleId = null;
        if (style_name) {
          // スタイルが見つからないまま登録するとキャラ共通技に化けるので、登録せずに知らせる
          if (!charId) { skips.push(`${line}行目: スタイル「${style_name}」にキャラ名がありません`); continue; }
          const s = await client.query('SELECT id FROM chart_styles WHERE character_id=$1 AND name=$2', [charId, style_name]);
          if (!s.rows.length) { skips.push(`${line}行目: スタイル「${style_name}」が未登録です`); continue; }
          styleId = s.rows[0].id;
        }
        const exists = await client.query(
          `SELECT id FROM chart_skills WHERE name=$1
           AND character_id IS NOT DISTINCT FROM $2::int
           AND style_id IS NOT DISTINCT FROM $3::int`,
          [skill_name, charId, styleId]
        );
        if (exists.rows.length) {
          await client.query(
            'UPDATE chart_skills SET abbreviation=$1, has_target=$2, is_special=$3 WHERE id=$4',
            [abbreviation || null, has_target === '1', is_special === '1', exists.rows[0].id]
          );
          ids.push(exists.rows[0].id);
          updated++;
          continue;
        }
        const ins = await client.query(
          `INSERT INTO chart_skills (character_id, name, abbreviation, has_target, style_id, is_special) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [charId, skill_name, abbreviation || null, has_target === '1', styleId, is_special === '1']
        );
        ids.push(ins.rows[0].id);
        count++;
      }
      return importResultMessage('技', count, updated, skips) + await syncAfterImport(client, req, 'skills', ids, skips);
    });
    res.json({ message });
  } catch (err) { console.error(err); res.status(500).json({ error: 'サーバーエラー' }); }
});

// 全削除：チャートで使われている行は残す（キャラを消すとそのスタイル・技も、スタイルを消すとその専用技も消える）
for (const kind of ['skills', 'styles', 'characters']) {
  router.delete(`/chart-data/${kind}`, async (req, res) => {
    try {
      const r = await inTransaction(client => deleteUnusedChartRows(client, kind));
      res.json({ message: deleteResultMessage(`${CHART_MASTER[kind].label}の全削除`, r) });
    } catch (err) { console.error(err); res.status(500).json({ error: 'サーバーエラー' }); }
  });
}

// ===== お知らせ =====
router.get('/announcements', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM announcements ORDER BY created_at DESC');
    res.json(r.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.post('/announcements', upload.single('image'), async (req, res) => {
  const { title, body, link_url, link_label, modal_start, modal_end, notify_registered_before } = req.body;
  if (!title || !title.trim()) return res.status(400).json({ error: 'タイトルは必須です' });
  if (!body || !body.trim()) return res.status(400).json({ error: '本文は必須です' });
  try {
    let imageUrl = null;
    if (req.file) {
      const result = await new Promise((resolve, reject) => {
        cloudinary.uploader
          .upload_stream({ folder: 'hbr-ranking/announcements', resource_type: 'image' }, (err, r) => {
            if (err) reject(err); else resolve(r);
          })
          .end(req.file.buffer);
      });
      imageUrl = result.secure_url;
    }
    const r = await pool.query(
      `INSERT INTO announcements (title, body, link_url, link_label, image_url, modal_start, modal_end, notify_registered_before) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [title.trim(), body.trim(), link_url || null, link_label ? link_label.trim() : null, imageUrl, modal_start || null, modal_end || null, notify_registered_before || null]
    );
    res.json(r.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.put('/announcements/:id', upload.single('image'), async (req, res) => {
  const { title, body, link_url, link_label, is_active, modal_start, modal_end, notify_registered_before } = req.body;
  if (!title || !title.trim()) return res.status(400).json({ error: 'タイトルは必須です' });
  if (!body || !body.trim()) return res.status(400).json({ error: '本文は必須です' });
  try {
    const existing = await pool.query('SELECT image_url FROM announcements WHERE id=$1', [req.params.id]);
    if (existing.rows.length === 0) return res.status(404).json({ error: '見つかりません' });
    let imageUrl = existing.rows[0].image_url;
    if (req.file) {
      const result = await new Promise((resolve, reject) => {
        cloudinary.uploader
          .upload_stream({ folder: 'hbr-ranking/announcements', resource_type: 'image' }, (err, r) => {
            if (err) reject(err); else resolve(r);
          })
          .end(req.file.buffer);
      });
      imageUrl = result.secure_url;
    }
    const r = await pool.query(
      `UPDATE announcements SET title=$1, body=$2, link_url=$3, link_label=$4, image_url=$5, is_active=$6, modal_start=$7, modal_end=$8, notify_registered_before=$10, updated_at=NOW() WHERE id=$9 RETURNING *`,
      [title.trim(), body.trim(), link_url || null, link_label ? link_label.trim() : null, imageUrl, is_active !== 'false' && is_active !== false, modal_start || null, modal_end || null, req.params.id, notify_registered_before || null]
    );
    res.json(r.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.delete('/announcements/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM announcements WHERE id=$1', [req.params.id]);
    res.json({ message: '削除しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 掲示板：投稿削除
router.delete('/chat/:id', async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM chat_messages WHERE id=$1 RETURNING image_public_id', [req.params.id]);
    const publicId = result.rows[0]?.image_public_id;
    if (publicId) {
      try { await cloudinary.uploader.destroy(publicId, { resource_type: 'image' }); } catch { /* Cloudinary削除失敗はメッセージ削除自体を妨げない */ }
    }
    res.json({ message: '削除しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

module.exports = router;
