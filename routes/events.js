const express = require('express');
const router = express.Router();
const pool = require('../db/index');
const { authenticateToken, optionalAuth } = require('../middleware/auth');
const { optimizeUrl } = require('../utils/cloudinary');
const { getCoopStatus, publicCoop } = require('../utils/coop');
const { rateAbove } = require('../utils/seasons');

// 全イベント一覧（公開：is_active=trueのみ）。TOP の HTML に埋め込むときも使う（server.js）
async function listEvents(openOnly = false) {
  const where = openOnly
    ? `WHERE e.is_active = TRUE AND (e.submission_start IS NULL OR e.submission_start <= NOW()) AND (e.submission_end IS NULL OR e.submission_end >= NOW())`
    : `WHERE e.is_active = TRUE`;
  const result = await pool.query(
    `SELECT e.*,
      (SELECT en.image_url FROM enemies en WHERE en.event_id = e.id ORDER BY en.order_index LIMIT 1) AS first_enemy_image,
      (SELECT en.weak_attributes FROM enemies en WHERE en.event_id = e.id ORDER BY en.order_index LIMIT 1) AS first_enemy_weak,
      (SELECT COUNT(*) FROM enemies en WHERE en.event_id = e.id) AS enemy_count,
      (SELECT en.destruction_rate FROM enemies en WHERE en.event_id = e.id ORDER BY en.order_index LIMIT 1) AS first_enemy_destruction_rate
     FROM events e ${where} ORDER BY e.event_number DESC`
  );
  return result.rows.map(({ coop_target, ...r }) => ({ ...r, first_enemy_image: optimizeUrl(r.first_enemy_image) }));
}

router.get('/', optionalAuth, async (req, res) => {
  try {
    res.json(await listEvents(req.query.open === 'true'));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 最近の最終配布一覧（通知用・7日以内・自分の順位＋配布pt付き）― /:id より前に定義
router.get('/final-distributions/recent', authenticateToken, async (req, res) => {
  try {
    // 外部最終配布のみ（内部・中間配布は廃止）。内訳（ext_distribution_details）がある回は本人の内訳も返す
    const result = await pool.query(
      `SELECT e.id AS event_id, e.points_distributed_external_at AS distributed_at,
              e.name AS event_name, e.event_number, 'external' AS type,
              COALESCE(dd.rank,
                (SELECT (regexp_match(ph.reason, '(\\d+)位'))[1]::integer
                 FROM point_history ph
                 WHERE ph.user_id = $1
                   AND ph.created_at BETWEEN e.points_distributed_external_at - INTERVAL '5 minutes'
                                         AND e.points_distributed_external_at + INTERVAL '5 minutes'
                   AND ph.reason LIKE '%（外部）%'
                 LIMIT 1)) AS user_rank,
              COALESCE(dd.total,
                (SELECT ph.amount
                 FROM point_history ph
                 WHERE ph.user_id = $1
                   AND ph.created_at BETWEEN e.points_distributed_external_at - INTERVAL '5 minutes'
                                         AND e.points_distributed_external_at + INTERVAL '5 minutes'
                   AND ph.reason LIKE '%（外部）%'
                 LIMIT 1)) AS user_pts,
              dd.breakdown,
              (SELECT array_agg(t.name)
               FROM user_titles ut
               JOIN titles t ON t.id = ut.title_id
               WHERE ut.user_id = $1
                 AND ut.acquired_at BETWEEN e.points_distributed_external_at - INTERVAL '5 minutes'
                                        AND e.points_distributed_external_at + INTERVAL '5 minutes'
                 AND t.scope = 'external'
              ) AS awarded_titles
       FROM events e
       LEFT JOIN ext_distribution_details dd ON dd.event_id = e.id AND dd.user_id = $1
       WHERE e.points_distributed_external = TRUE AND e.event_type <> 'sp'
         AND e.points_distributed_external_at IS NOT NULL
         AND e.points_distributed_external_at > NOW() - INTERVAL '7 days'
       ORDER BY e.points_distributed_external_at DESC`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 自分のリザルト＋属性別順位（最終配布通知の画像生成用）
router.get('/:id/my-results', authenticateToken, async (req, res) => {
  const scope = req.query.scope || 'external';
  const scopeFilter = scope === 'internal'
    ? `s.ranking_scope IN ('public','internal','external')`
    : `s.ranking_scope IN ('public','external')`;
  try {
    const result = await pool.query(
      `WITH attr_best AS (
         SELECT s.user_id, s.attribute, MAX(s.approved_score) AS best_score
         FROM scores s
         WHERE s.event_id = $1 AND s.approved_score IS NOT NULL AND ${scopeFilter}
         GROUP BY s.user_id, s.attribute
       ),
       attr_ranked AS (
         SELECT user_id, attribute, best_score,
           RANK() OVER (PARTITION BY attribute ORDER BY best_score DESC) AS attr_rank
         FROM attr_best
       )
       SELECT s.attribute, s.approved_score, s.approved_image_url, ar.attr_rank
       FROM scores s
       JOIN attr_ranked ar ON ar.user_id = s.user_id AND ar.attribute = s.attribute
       WHERE s.event_id = $1 AND s.user_id = $2 AND s.approved_score IS NOT NULL
       ORDER BY s.attribute`,
      [req.params.id, req.user.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// イベント詳細（敵情報含む）
router.get('/:id', optionalAuth, async (req, res) => {
  try {
    const eventResult = await pool.query('SELECT * FROM events WHERE id = $1', [req.params.id]);
    if (eventResult.rows.length === 0)
      return res.status(404).json({ error: 'イベントが見つかりません' });

    const event = eventResult.rows[0];
    const enemiesResult = await pool.query(
      `SELECT * FROM enemies WHERE event_id = $1 ORDER BY order_index`,
      [req.params.id]
    );
    const rulesResult = await pool.query(
      'SELECT * FROM event_rules WHERE event_id = $1 ORDER BY order_index',
      [req.params.id]
    );
    const notesResult = await pool.query(
      `SELECT n.* FROM event_notes n
       JOIN event_note_links l ON l.note_id = n.id
       WHERE l.event_id = $1
       ORDER BY l.order_index`,
      [req.params.id]
    );
    // 共闘目標は coop にまとめて返す
    const { coop_target, ...eventPublic } = event;
    const coop = publicCoop(await getCoopStatus(pool, event));
    res.json({ ...eventPublic, coop, enemies: enemiesResult.rows.map(e => ({ ...e, image_url: optimizeUrl(e.image_url) })), rules: rulesResult.rows, notes: notesResult.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ランキング取得
router.get('/:id/ranking', optionalAuth, async (req, res) => {
  const { attributes, scope } = req.query;
  // SPイベントは属性なし（'SP' の1枠）。並べ方はルールで変わる：高い順・目標に近い順・低い順
  const evRow = (await pool.query('SELECT event_type, sp_rule, sp_target FROM events WHERE id = $1', [req.params.id]).catch(() => ({ rows: [] }))).rows[0];
  const isSp = evRow?.event_type === 'sp';
  const spRule = isSp ? (evRow.sp_rule || 'high') : null;
  const target = spRule === 'near' ? Number(evRow.sp_target) || 0 : 0;
  const selectedAttrs = isSp ? ['SP'] : attributes !== undefined
    ? attributes.split(',').filter(Boolean)
    : ['火', '氷', '雷', '光', '闇', '無'];
  if (selectedAttrs.length === 0) return res.json([]);
  const order = spRule === 'near' ? 'ABS(bs.approved_score - $5::bigint) ASC, bs.updated_at ASC'
    : spRule === 'low' ? 'bs.approved_score ASC, bs.updated_at ASC'
    : 'bs.approved_score DESC';

  // スコープ判定: internal（内部）は認証済み内部ユーザーのみ
  const isInternalScope = scope === 'internal';
  if (isInternalScope && (!req.user || !req.user.is_internal)) {
    return res.status(403).json({ error: '内部ランキングは内部ユーザーのみ閲覧できます' });
  }

  const showIcons = true;

  try {
    const result = await pool.query(
      `WITH best_scores AS (
        SELECT DISTINCT ON (s.user_id)
          s.user_id,
          u.username,
          u.oshi_character,
          u.equipped_title_id,
          u.equipped_internal_title_id,
          u.equipped_frame_id,
          u.equipped_icon_id,
          u.comp_rank,
          u.s_rate,
          u.x_rate,
          u.season_total,
          s.attribute,
          s.approved_score,
          s.approved_image_url,
          s.youtube_url,
          s.youtube_score,
          s.is_anonymous,
          s.updated_at
        FROM scores s
        JOIN users u ON s.user_id = u.id
        WHERE s.event_id = $1
          AND s.attribute = ANY($2)
          AND s.approved_score IS NOT NULL
          ${spRule === 'low' ? 'AND s.approved_score > 0' : ''}
          AND (CASE WHEN $3 = 'internal' THEN s.ranking_scope IN ('public', 'internal') ELSE s.ranking_scope IN ('public', 'external') END)
        ORDER BY s.user_id, s.approved_score DESC
      )
      SELECT
        RANK() OVER (ORDER BY ${order}) AS rank,
        CASE WHEN $6 THEN ABS(bs.approved_score - $5::bigint) ELSE NULL END AS sp_diff,
        bs.user_id,
        bs.username,
        bs.oshi_character,
        CASE WHEN $3 = 'internal' THEN ti.name ELSE te.name END AS equipped_title,
        CASE WHEN $3 = 'internal' THEN ti.description ELSE te.description END AS equipped_title_desc,
        f.css_class AS equipped_frame,
        CASE WHEN $4 THEN gi.image_url ELSE NULL END AS equipped_icon_url,
        CASE WHEN $4 THEN gi.rarity ELSE NULL END AS equipped_icon_rarity,
        bs.comp_rank,
        bs.s_rate,
        bs.x_rate,
        CASE WHEN bs.comp_rank = 'Ex' THEN
          (SELECT COUNT(*) + 1 FROM users u2 WHERE u2.comp_rank IN ('Ex','Legend') AND ${rateAbove('u2', 'bs', 'u2.id', 'bs.user_id')})
        ELSE NULL END AS ex_rank,
        CASE WHEN bs.x_rate >= 2000 THEN
          (SELECT COUNT(*) + 1 FROM users u2 WHERE u2.x_rate >= 2000 AND ${rateAbove('u2', 'bs', 'u2.id', 'bs.user_id')})
        ELSE NULL END AS legend_rank,
        bs.attribute,
        bs.approved_score,
        bs.approved_image_url,
        bs.youtube_url,
        bs.youtube_score,
        bs.is_anonymous,
        MAX(bs.updated_at) OVER () AS last_updated_at
      FROM best_scores bs
      LEFT JOIN titles ti ON bs.equipped_internal_title_id = ti.id
      LEFT JOIN titles te ON bs.equipped_title_id = te.id
      LEFT JOIN frames f ON bs.equipped_frame_id = f.id
      LEFT JOIN gacha_icons gi ON bs.equipped_icon_id = gi.id
      ORDER BY ${order}`,
      [req.params.id, selectedAttrs, scope || 'public', showIcons, target, spRule === 'near']
    );
    res.json(result.rows.map(r => ({ ...r, approved_image_url: optimizeUrl(r.approved_image_url), equipped_icon_url: optimizeUrl(r.equipped_icon_url) })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

module.exports = router;
module.exports.listEvents = listEvents;
