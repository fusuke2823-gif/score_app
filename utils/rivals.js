// ライバル：対戦の結果を出す
//   比べるのは、公開ランキングと同じスコア（承認済み・public/external）の各人のベスト。
//   ライバルの匿名のスコアは使わない（その回のベストが匿名なら、その回は出ていないことにする）。自分のは匿名でも使う
//   勝ち負けは、終わった回（受付終了ずみ）で2人とも出ている回だけ。同じスコアは引き分け
const { ptForEventType } = require('../routes/rankUtils');

const TYPES = ['score_attack', 'seraph', 'score_attack_ex'];
const RIVAL_MAX = 5;

// 終わった回（古い順）。range: { start, end } があればそのシーズンの回だけ
async function endedEvents(db, range = null) {
  const params = [TYPES];
  let where = '';
  if (range) { params.push(range.start, range.end); where = 'AND COALESCE(submission_start, submission_end) >= $2 AND COALESCE(submission_start, submission_end) < $3'; }
  return (await db.query(
    `SELECT id, event_number, name, event_type, COALESCE(display_type, event_type) AS display_type,
            COALESCE(score_multiplier, 1.0)::float AS score_multiplier, submission_start, submission_end
     FROM events
     WHERE is_active = TRUE AND event_type = ANY($1) AND exclude_from_history = FALSE
       AND submission_end IS NOT NULL AND submission_end < NOW() ${where}
     ORDER BY COALESCE(submission_start, submission_end), event_number`, params
  )).rows;
}

// 各回の各人のベストと全体の順位（全員の中の順位と人数）。Map<event_id, Map<user_id, {attribute, score, rank, n, anon}>>
async function overallStats(db, eventIds, userIds) {
  const m = new Map();
  if (!eventIds.length || !userIds.length) return m;
  const rows = (await db.query(
    `WITH b AS (
       SELECT DISTINCT ON (event_id, user_id) event_id, user_id, attribute, approved_score::float AS score, is_anonymous
       FROM scores WHERE event_id = ANY($1) AND approved_score IS NOT NULL AND ranking_scope IN ('public', 'external')
       ORDER BY event_id, user_id, approved_score DESC
     ), r AS (
       SELECT b.*, RANK() OVER (PARTITION BY event_id ORDER BY score DESC)::int AS rank, COUNT(*) OVER (PARTITION BY event_id)::int AS n FROM b
     )
     SELECT * FROM r WHERE user_id = ANY($2)`, [eventIds, userIds]
  )).rows;
  for (const r of rows) {
    if (!m.has(r.event_id)) m.set(r.event_id, new Map());
    m.get(r.event_id).set(r.user_id, { attribute: r.attribute, score: r.score, rank: r.rank, n: r.n, anon: r.is_anonymous });
  }
  return m;
}

// 属性ごとのベストと属性の中の順位。Map<event_id, Map<user_id, Map<attribute, {score, rank, n, anon}>>>
async function attrStats(db, eventIds, userIds) {
  const m = new Map();
  if (!eventIds.length || !userIds.length) return m;
  const rows = (await db.query(
    `WITH b AS (
       SELECT DISTINCT ON (event_id, attribute, user_id) event_id, attribute, user_id, approved_score::float AS score, is_anonymous
       FROM scores WHERE event_id = ANY($1) AND approved_score IS NOT NULL AND ranking_scope IN ('public', 'external')
       ORDER BY event_id, attribute, user_id, approved_score DESC
     ), r AS (
       SELECT b.*, RANK() OVER (PARTITION BY event_id, attribute ORDER BY score DESC)::int AS rank,
              COUNT(*) OVER (PARTITION BY event_id, attribute)::int AS n FROM b
     )
     SELECT * FROM r WHERE user_id = ANY($2)`, [eventIds, userIds]
  )).rows;
  for (const r of rows) {
    if (!m.has(r.event_id)) m.set(r.event_id, new Map());
    const e = m.get(r.event_id);
    if (!e.has(r.user_id)) e.set(r.user_id, new Map());
    e.get(r.user_id).set(r.attribute, { score: r.score, rank: r.rank, n: r.n, anon: r.is_anonymous });
  }
  return m;
}

// その回のその人の成績（ライバルは匿名なら出ていないことに）
const pick = (stats, eventId, userId, isMe) => {
  const s = stats.get(eventId)?.get(userId);
  return s && (isMe || !s.anon) ? s : null;
};
const result = (a, b) => (a && b ? (a.score > b.score ? 'w' : a.score < b.score ? 'l' : 'd') : null);

// 自分と1人のライバルの、回ごとの結果（古い順）
function matchList(events, stats, meId, rivalId) {
  return events.map(e => {
    const me = pick(stats, e.id, meId, true), rv = pick(stats, e.id, rivalId, false);
    return { event: e, me, rv, res: result(me, rv) };
  });
}

// 勝ち・負け・引き分けと、いちばん長い連勝
function tally(list) {
  let w = 0, l = 0, d = 0, run = 0, best = 0;
  for (const m of list) {
    if (m.res === 'w') { w++; run++; best = Math.max(best, run); } else if (m.res) { run = 0; if (m.res === 'l') l++; else d++; }
  }
  return { w, l, d, n: w + l + d, streak: best };
}

const avg = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

// 得意な属性：その期間に出た属性のうち、属性の中の順位の平均がいちばん良いもの（同じなら回数の多いほう）
function bestAttr(events, astats, userId, isMe) {
  const by = new Map();
  for (const e of events) {
    for (const [a, s] of astats.get(e.id)?.get(userId) || []) {
      if (!isMe && s.anon) continue;
      if (!by.has(a)) by.set(a, []);
      by.get(a).push(s.rank);
    }
  }
  let best = null;
  for (const [a, ranks] of by) {
    const v = avg(ranks);
    if (!best || v < best.v || (v === best.v && ranks.length > best.c)) best = { a, v, c: ranks.length };
  }
  return best ? best.a : null;
}

module.exports = { TYPES, RIVAL_MAX, endedEvents, overallStats, attrStats, pick, result, matchList, tally, avg, bestAttr, ptForEventType };
