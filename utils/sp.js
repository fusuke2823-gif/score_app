// SP（SPイベントの通貨）
//   ・ミッション「SPイベントに参加する」で SP_JOIN
//   ・最終配布で順位に応じて 1位 SP_TOP 〜 最下位 0（間はまっすぐ割る。同じ順位は同じ量。1人だけなら SP_TOP）
//   ・順位の並びはランキング（routes/events.js の /:id/ranking）と同じ
const SP_JOIN = 10;
const SP_TOP = 20;
// SPガチャ：単発1回の SP。出るのはそのガチャの SS・SSR のうち、まだ持っていないもの
const SP_GACHA_COST = 100;
const SP_GACHA_RARITIES = ['SS', 'SSR'];
// ショップの SP のタブ：SP_EX_SP で SP_EX_PT に交換（まとめて何口でも）
const SP_EX_SP = 10;
const SP_EX_PT = 100;

// ルールごとの並び（ニアピン：目標に近い順・同じなら先に出した人、ロースコア：低い順、縛り：高い順）
function spOrder(rule) {
  return rule === 'near' ? 'ABS(bs.approved_score - $2::bigint) ASC, bs.updated_at ASC'
    : rule === 'low' ? 'bs.approved_score ASC, bs.updated_at ASC' : 'bs.approved_score DESC';
}

const spForRank = (rank, n) => (n <= 1 ? SP_TOP : Math.round(SP_TOP * (n - rank) / (n - 1)));

async function computeSpDistribution(db, event) {
  const r = await db.query(
    `WITH bs AS (
       SELECT DISTINCT ON (s.user_id) s.user_id, u.username, s.approved_score, s.updated_at
       FROM scores s JOIN users u ON u.id = s.user_id
       WHERE s.event_id = $1 AND s.attribute = 'SP' AND s.approved_score IS NOT NULL
         AND s.ranking_scope IN ('public', 'external')
         ${event.sp_rule === 'low' ? 'AND s.approved_score > 0' : ''}
       ORDER BY s.user_id, s.approved_score DESC
     )
     SELECT RANK() OVER (ORDER BY ${spOrder(event.sp_rule)})::int AS rank, bs.user_id, bs.username, bs.approved_score::bigint AS score,
            CASE WHEN $3 THEN ABS(bs.approved_score - $2::bigint) END AS diff
     FROM bs ORDER BY rank, bs.user_id`,
    [event.id, event.sp_target || 0, event.sp_rule === 'near']);
  const n = r.rows.length;
  const rows = r.rows.map(x => ({ ...x, score: Number(x.score), diff: x.diff == null ? null : Number(x.diff), sp: spForRank(x.rank, n) }));
  return { participants: n, total: rows.reduce((s, x) => s + x.sp, 0), rows };
}

// SP を増減して履歴に残す（client はトランザクションの中で）
async function addSp(client, userId, amount, reason) {
  if (!amount) return;
  await client.query('UPDATE users SET sp = sp + $1 WHERE id = $2', [amount, userId]);
  await client.query('INSERT INTO sp_history (user_id, amount, reason) VALUES ($1, $2, $3)', [userId, amount, reason]);
}

module.exports = { SP_JOIN, SP_TOP, SP_GACHA_COST, SP_GACHA_RARITIES, SP_EX_SP, SP_EX_PT, spOrder, spForRank, computeSpDistribution, addSp };
