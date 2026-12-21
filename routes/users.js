const express = require('express');
const router = express.Router();
const { IN_SEASON, rateAbove, liveSeasonKey, userProgress, currentSeason, seasonsUntil, seasonByKey, display: seasonDisplay } = require('../utils/seasons');
const pool = require('../db/index');
const { optionalAuth, authenticateToken } = require('../middleware/auth');
const { optimizeUrl } = require('../utils/cloudinary');
const { ptForEventType } = require('./rankUtils');

const HISTORY_EVENT_TYPES = ['score_attack', 'seraph', 'score_attack_ex'];
const HISTORY_RECENT_N = 5;

// 直近N回のpt推移の向き（傾きを平均ptに対する割合で判定）。ptそのものは返さない
function historyTrend(pts) {
  const recent = pts.slice(-HISTORY_RECENT_N);
  if (recent.length < 3) return null;
  const n = recent.length, mx = (n - 1) / 2, my = recent.reduce((a, b) => a + b, 0) / n;
  const slope = recent.reduce((s, y, i) => s + (i - mx) * (y - my), 0) / recent.reduce((s, _, i) => s + (i - mx) ** 2, 0);
  const change = my > 0 ? slope * (n - 1) / my : 0;
  return change > 0.05 ? 'up' : change < -0.05 ? 'down' : 'flat';
}

// レートランキング（X/Ex/Legend ユーザー、管理者はSランクも閲覧可）
// 締めた過去のシーズンのレートランキング（今のランキングと同じ形で返す）
async function pastSeasonRanking(key, scopeFilter, isAdmin) {
  const { rows } = await pool.query(
    `SELECT u.id, u.username, st.level, st.final_rank,
            gi.image_url AS equipped_icon_url, gi.rarity AS equipped_icon_rarity, f.css_class AS equipped_frame
     FROM season_states st JOIN users u ON u.id = st.user_id
     LEFT JOIN gacha_icons gi ON u.equipped_icon_id = gi.id
     LEFT JOIN frames f ON u.equipped_frame_id = f.id
     WHERE st.season_key = $1 AND st.events > 0 ${scopeFilter}
     ORDER BY st.level DESC, st.total_pt DESC, u.id`,
    [key]
  );
  // 管理者は C まで全員、ほかの人は X 以上
  const shown = isAdmin ? ['C', 'B', 'A', 'S', 'X', 'Ex', 'Legend'] : ['X', 'Ex', 'Legend'];
  let legendN = 0, exN = 0;
  return rows.map(r => {
    const d = seasonDisplay(r.level, r.final_rank === 'Legend');
    const legend_rank = d.rank === 'Legend' ? ++legendN : null;
    if (['Ex', 'Legend'].includes(d.rank)) exN++;
    return { id: r.id, username: r.username, comp_rank: d.rank, s_rate: d.sRate, x_rate: d.xRate, legend_rank,
      ex_rank: d.rank === 'Ex' ? exN : null, equipped_icon_url: optimizeUrl(r.equipped_icon_url), equipped_icon_rarity: r.equipped_icon_rarity, equipped_frame: r.equipped_frame };
  }).filter(r => shown.includes(r.comp_rank));
}

// シーズンの一覧（新しい順）。締めたシーズンは1位も。
// 今のシーズン（current）は、ランクとレートに出しているシーズン。日付で次のシーズンに入っても、
// 前のシーズンの最後の回の最終配布がすんで締まるまでは前のシーズンのまま（tallying：集計中）。次のシーズンはまだ一覧に出さない
router.get('/seasons', async (req, res) => {
  try {
    const now = new Date();
    const done = new Map((await pool.query(
      'SELECT d.season_key, d.winner_user_id, u.username FROM seasons_done d LEFT JOIN users u ON u.id = d.winner_user_id'
    )).rows.map(r => [r.season_key, r]));
    const live = await liveSeasonKey(pool, now);
    const list = seasonsUntil(now);
    const upto = list.findIndex(s => s.key === live);
    res.json((upto >= 0 ? list.slice(0, upto + 1) : list).reverse().map(s => ({
      key: s.key, name: s.name, test: s.test, start: s.start, last_day: new Date(s.end.getTime() - 24 * 60 * 60 * 1000),
      done: done.has(s.key), current: s.key === live, tallying: s.key === live && s.end <= now,
      winner: done.get(s.key)?.winner_user_id ? { id: done.get(s.key).winner_user_id, username: done.get(s.key).username } : null,
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 今のレートのシーズン（名前・期間・数えた回の数）
router.get('/season', async (req, res) => {
  try {
    // 前のシーズンが締まるまでは前のシーズン（/seasons の current と同じ）
    const season = seasonByKey(await liveSeasonKey(pool)) || currentSeason();
    if (!season) return res.json(null);
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM events WHERE is_active = TRUE AND points_distributed_external = TRUE
         AND event_type IN ('score_attack', 'seraph', 'score_attack_ex') AND ${IN_SEASON}`,
      [season.start, season.end]
    );
    const last = new Date(season.end.getTime() - 24 * 60 * 60 * 1000);
    res.json({ key: season.key, name: season.name, test: season.test, start: season.start, last_day: last, events: rows[0].n });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// スマホのメニューに出す自分のランク・レート・ポイント・GP（メニューを開いたときだけ読む）
router.get('/me/menu', authenticateToken, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.points, u.gp, u.sp, u.comp_rank, u.s_rate, u.x_rate,
              CASE WHEN u.comp_rank = 'Ex' THEN
                (SELECT COUNT(*) + 1 FROM users u2 WHERE u2.comp_rank IN ('Ex','Legend') AND ${rateAbove('u2', 'u')})
              ELSE NULL END AS ex_rank,
              CASE WHEN u.x_rate >= 2000 THEN
                (SELECT COUNT(*) + 1 FROM users u2 WHERE u2.x_rate >= 2000 AND ${rateAbove('u2', 'u')})
              ELSE NULL END AS legend_rank
       FROM users u WHERE u.id = $1`,
      [req.user.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'ユーザーが見つかりません' });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 自分のレートのシーズン内の推移（TOPのレート更新の通知用）
router.get('/me/rate-progress', authenticateToken, async (req, res) => {
  try {
    // 管理画面でお知らせを止めている間は返さない（TOP は何も出さず、見た回の記録も進めない）
    const sw = await pool.query("SELECT value FROM settings WHERE key = 'rate_notice_enabled'");
    if (sw.rows[0]?.value !== 'true') return res.json(null);
    res.json(await userProgress(pool, req.user.id));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// レートランキング（内部・外部の区別なしで全体）
router.get('/rate-ranking', optionalAuth, async (req, res) => {
  const isAdmin = !!(req.user && req.user.role === 'admin');
  try {
    const scopeFilter = '';
    // ?rivals=1：自分とライバルだけ（ライバルの画面のシーズン成績。ランクに関係なく全員）
    const only = req.query.rivals && req.user
      ? [req.user.id, ...(await pool.query('SELECT rival_id FROM rivals WHERE user_id = $1', [req.user.id])).rows.map(r => r.rival_id)]
      : null;
    // 管理者は C まで全員、ほかの人は X 以上
    const ranksFilter = isAdmin || only ? "('C','B','A','S','X','Ex','Legend')" : "('X','Ex','Legend')";
    // 締めた過去のシーズン：シーズン最後の水準からランクとレートを出す
    if (req.query.season) {
      const done = await pool.query('SELECT 1 FROM seasons_done WHERE season_key = $1', [req.query.season]);
      if (done.rows.length) {
        const list = await pastSeasonRanking(req.query.season, scopeFilter, isAdmin || !!only);
        return res.json(only ? list.filter(r => only.includes(r.id)) : list);
      }
    }
    // 今のシーズンにまだ参加していない人は出さない
    const live = await liveSeasonKey(pool);
    const result = await pool.query(
      `SELECT u.id, u.username, u.comp_rank, u.x_rate, u.s_rate,
              CASE WHEN u.comp_rank = 'Ex' THEN
                (SELECT COUNT(*)+1 FROM users u2 WHERE u2.comp_rank IN ('Ex','Legend') AND ${rateAbove('u2', 'u')})
              ELSE NULL END AS ex_rank,
              CASE WHEN u.x_rate >= 2000 THEN
                (SELECT COUNT(*)+1 FROM users u2 WHERE u2.x_rate >= 2000 AND ${rateAbove('u2', 'u')})
              ELSE NULL END AS legend_rank,
              gi.image_url AS equipped_icon_url,
              gi.rarity AS equipped_icon_rarity,
              f.css_class AS equipped_frame
       FROM users u
       -- 今のシーズンに参加した人だけ。並びはシーズンの水準（ランクをまたいでも1本のものさし）→ 合計 → 番号
       JOIN season_states st ON st.user_id = u.id AND st.season_key = $1 AND st.events > 0
       LEFT JOIN gacha_icons gi ON u.equipped_icon_id = gi.id
       LEFT JOIN frames f ON u.equipped_frame_id = f.id
       WHERE u.comp_rank IN ${ranksFilter} ${scopeFilter} ${only ? 'AND u.id = ANY($2)' : ''}
       ORDER BY st.level DESC, st.total_pt DESC, u.id`,
      only ? [live, only] : [live]
    );
    res.json(result.rows.map(r => ({ ...r, equipped_icon_url: optimizeUrl(r.equipped_icon_url) })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 戦績グラフ用：初参加の回から、終了済みの最新の回までの各回ベストと順位。
// pt換算は非公開のため、グラフの高さはユーザー内で0〜1に正規化した値(y)だけを返す
router.get('/:id/history', async (req, res) => {
  try {
    const [eventsResult, bestResult, rankResult] = await Promise.all([
      pool.query(
        `SELECT id, event_number, name, event_type, COALESCE(display_type, event_type) AS display_type,
                COALESCE(score_multiplier, 1.0)::float AS score_multiplier
         FROM events
         WHERE is_active = TRUE AND event_type = ANY($1) AND exclude_from_history = FALSE
           -- 開催中（受付終了日時が未設定・未到来）の回は結果が確定していないので含めない
           AND submission_end IS NOT NULL AND submission_end < NOW()
         ORDER BY event_number ASC`,
        [HISTORY_EVENT_TYPES]
      ),
      pool.query(
        `SELECT DISTINCT ON (event_id) event_id, attribute, approved_score::float AS score
         FROM scores
         WHERE user_id = $1 AND approved_score IS NOT NULL
         ORDER BY event_id, approved_score DESC`,
        [req.params.id]
      ),
      // ユーザーページの「外部順位」と同じ基準（公開ランキングの全属性順位）
      pool.query(
        `WITH event_ranks AS (
           SELECT s.event_id, s.user_id,
             RANK() OVER (PARTITION BY s.event_id ORDER BY MAX(s.approved_score) DESC) AS rank
           FROM scores s
           WHERE s.approved_score IS NOT NULL AND s.ranking_scope IN ('public', 'external')
           GROUP BY s.event_id, s.user_id
         )
         SELECT event_id, rank::int FROM event_ranks WHERE user_id = $1`,
        [req.params.id]
      ),
    ]);
    const bestMap = new Map(bestResult.rows.map(r => [r.event_id, r]));
    const rankMap = new Map(rankResult.rows.map(r => [r.event_id, r.rank]));

    const firstIdx = eventsResult.rows.findIndex(e => bestMap.has(e.id));
    if (firstIdx === -1) return res.json({ events: [], summary: null });

    const rows = eventsResult.rows.slice(firstIdx).map(e => {
      const best = bestMap.get(e.id);
      return {
        // 点の形・ラベルは表示上の種類、ptの換算は計算用の種類（event_type）で行う
        event_id: e.id, event_number: e.event_number, name: e.name, event_type: e.display_type,
        joined: !!best,
        attribute: best ? best.attribute : null,
        score: best ? best.score : null,
        rank: rankMap.get(e.id) || null,
        pt: best ? ptForEventType(e.event_type, best.score * e.score_multiplier) : null,
      };
    });

    const joined = rows.filter(r => r.joined);
    const pts = joined.map(r => r.pt);
    const minPt = Math.min(...pts), maxPt = Math.max(...pts);
    const recentRanks = joined.map(r => r.rank).filter(r => r != null).slice(-HISTORY_RECENT_N);

    res.json({
      events: rows.map(({ pt, ...r }) => ({
        ...r,
        y: r.joined ? (maxPt > minPt ? (pt - minPt) / (maxPt - minPt) : 0.5) : null,
      })),
      summary: {
        joined_count: joined.length,
        recent_avg_rank: recentRanks.length ? recentRanks.reduce((a, b) => a + b, 0) / recentRanks.length : null,
        recent_rank_count: recentRanks.length,
        best_rank: recentRanks.length ? Math.min(...recentRanks) : null, // 平均順位と同じ、参加した直近5回の中の最高
        trend: historyTrend(pts),
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// ユーザー詳細（承認済みスコア一覧付き）
router.get('/:id', optionalAuth, async (req, res) => {
  try {
    const userResult = await pool.query(
      `SELECT u.id, u.username, u.oshi_character, u.created_at, u.equipped_title_id,
              u.is_internal,
              u.comp_rank, u.rank_points, u.s_rate, u.x_rate, u.twitter_username, u.youtube_channel,
              CASE WHEN u.comp_rank = 'Ex' THEN
                (SELECT COUNT(*) + 1 FROM users u2 WHERE u2.comp_rank IN ('Ex','Legend') AND ${rateAbove('u2', 'u')})
              ELSE NULL END AS ex_rank,
              CASE WHEN u.x_rate >= 2000 THEN
                (SELECT COUNT(*) + 1 FROM users u2 WHERE u2.x_rate >= 2000 AND ${rateAbove('u2', 'u')})
              ELSE NULL END AS legend_rank,
              gi.image_url AS equipped_icon_url,
              gi.rarity AS equipped_icon_rarity,
              f.css_class AS equipped_frame
       FROM users u
       LEFT JOIN gacha_icons gi ON u.equipped_icon_id = gi.id
       LEFT JOIN frames f ON u.equipped_frame_id = f.id
       WHERE u.id = $1`,
      [req.params.id]
    );
    if (userResult.rows.length === 0)
      return res.status(404).json({ error: 'ユーザーが見つかりません' });

    const user = userResult.rows[0];

    // 装備中称号
    let equippedTitle = null;
    if (user.equipped_title_id) {
      const titleResult = await pool.query('SELECT name, description FROM titles WHERE id=$1', [user.equipped_title_id]);
      if (titleResult.rows.length > 0) equippedTitle = titleResult.rows[0];
    }

    // 各イベント・各属性の承認済みスコア
    const scoresResult = await pool.query(
      `SELECT
         s.event_id,
         e.event_number,
         e.name AS event_name,
         COALESCE(e.display_type, e.event_type) AS event_type,
         e.submission_end,
         s.attribute,
         s.approved_score,
         s.approved_image_url,
         s.youtube_url,
         s.youtube_score
       FROM scores s
       JOIN events e ON s.event_id = e.id
       WHERE s.user_id = $1
         AND s.approved_score IS NOT NULL
       ORDER BY e.event_number DESC, s.approved_score DESC`,
      [req.params.id]
    );

    // 外部順位（ranking_scope='public' or 'external'）と、その回の参加人数
    const extRankResult = await pool.query(
      `WITH event_ranks AS (
         SELECT s.event_id, s.user_id,
           RANK() OVER (PARTITION BY s.event_id ORDER BY MAX(s.approved_score) DESC) AS rank,
           COUNT(*) OVER (PARTITION BY s.event_id) AS participants
         FROM scores s
         WHERE s.approved_score IS NOT NULL AND s.ranking_scope IN ('public', 'external')
         GROUP BY s.event_id, s.user_id
       )
       SELECT event_id, rank, participants::int FROM event_ranks WHERE user_id = $1`,
      [req.params.id]
    );
    const extRankMap = {}, participantsMap = {};
    extRankResult.rows.forEach(r => { extRankMap[r.event_id] = r.rank; participantsMap[r.event_id] = r.participants; });

    const extAttrRankResult = await pool.query(
      `WITH attr_ranks AS (
         SELECT event_id, attribute, user_id,
           RANK() OVER (PARTITION BY event_id, attribute ORDER BY approved_score DESC) AS rank,
           COUNT(*) OVER (PARTITION BY event_id, attribute) AS n
         FROM scores
         WHERE approved_score IS NOT NULL AND ranking_scope IN ('public', 'external')
       )
       SELECT event_id, attribute, rank, n::int FROM attr_ranks WHERE user_id = $1`,
      [req.params.id]
    );
    const extAttrRankMap = {}, attrParticipantsMap = {};
    extAttrRankResult.rows.forEach(r => {
      extAttrRankMap[`${r.event_id}_${r.attribute}`] = r.rank;
      attrParticipantsMap[`${r.event_id}_${r.attribute}`] = r.n;
    });

    res.json({
      ...user,
      equipped_icon_url: optimizeUrl(user.equipped_icon_url),
      equipped_title: equippedTitle?.name || null,
      equipped_title_desc: equippedTitle?.description || null,
      scores: scoresResult.rows.map(r => ({ ...r, approved_image_url: optimizeUrl(r.approved_image_url) })),
      ranks: extRankMap,
      participants: participantsMap,
      attr_ranks: extAttrRankMap,
      attr_participants: attrParticipantsMap,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

module.exports = router;
