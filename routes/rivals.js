// ライバル：自分で選んだ相手（5人まで。相手の許可はいらず、相手には見えない）との対戦の結果
const express = require('express');
const router = express.Router();
const pool = require('../db/index');
const { authenticateToken } = require('../middleware/auth');
const { optimizeUrl } = require('../utils/cloudinary');
const { liveSeasonKey, seasonByKey } = require('../utils/seasons');
const R = require('../utils/rivals');

router.use(authenticateToken);

const fail = (res, err) => { console.error(err); res.status(500).json({ error: 'サーバーエラー' }); };
const profile = r => ({ id: r.id, username: r.username, icon_url: optimizeUrl(r.icon_url), icon_rarity: r.icon_rarity, frame: r.frame });
const PROFILE_SQL = `SELECT u.id, u.username, gi.image_url AS icon_url, gi.rarity AS icon_rarity, f.css_class AS frame
  FROM users u LEFT JOIN gacha_icons gi ON gi.id = u.equipped_icon_id LEFT JOIN frames f ON f.id = u.equipped_frame_id`;

async function rivalIds(userId) {
  return (await pool.query('SELECT rival_id FROM rivals WHERE user_id = $1 ORDER BY created_at, rival_id', [userId])).rows.map(r => r.rival_id);
}
// ?season= のシーズン（なければ今のシーズン）
async function seasonOf(req) {
  const s = (req.query.season && seasonByKey(String(req.query.season))) || seasonByKey(await liveSeasonKey(pool));
  return s ? { key: s.key, name: s.name, start: s.start, end: s.end } : null;
}

// 自分のライバル（登録した順）
router.get('/', async (req, res) => {
  try {
    const rows = (await pool.query(`${PROFILE_SQL} JOIN rivals r ON r.rival_id = u.id AND r.user_id = $1 ORDER BY r.created_at, u.id`, [req.user.id])).rows;
    res.json({ max: R.RIVAL_MAX, list: rows.map(profile) });
  } catch (err) { fail(res, err); }
});

router.post('/', async (req, res) => {
  const id = parseInt(req.body?.user_id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'ユーザーが不正です' });
  if (id === req.user.id) return res.status(400).json({ error: '自分はライバルにできません' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 同時に押しても5人を超えないように、自分の行を押さえてから数える
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [req.user.id]);
    if (!(await client.query('SELECT 1 FROM users WHERE id = $1', [id])).rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'ユーザーが見つかりません' });
    }
    const n = (await client.query('SELECT COUNT(*)::int AS n FROM rivals WHERE user_id = $1 AND rival_id <> $2', [req.user.id, id])).rows[0].n;
    if (n >= R.RIVAL_MAX) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `ライバルは${R.RIVAL_MAX}人までです` });
    }
    await client.query('INSERT INTO rivals (user_id, rival_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.user.id, id]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, err);
  } finally {
    client.release();
  }
});

router.delete('/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM rivals WHERE user_id = $1 AND rival_id = $2', [req.user.id, parseInt(req.params.id, 10) || 0]);
    res.json({ ok: true });
  } catch (err) { fail(res, err); }
});

// 名前で探す（自分は出さない）
router.get('/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 30);
  if (!q) return res.json([]);
  try {
    const like = q.replace(/[\\%_]/g, c => '\\' + c);
    const rows = (await pool.query(
      `${PROFILE_SQL.replace('SELECT ', 'SELECT EXISTS (SELECT 1 FROM rivals r WHERE r.user_id = $1 AND r.rival_id = u.id) AS is_rival, ')}
       WHERE u.id <> $1 AND u.username ILIKE $2
       ORDER BY (u.username ILIKE $3) DESC, LENGTH(u.username), u.id LIMIT 20`,
      [req.user.id, `%${like}%`, `${like}%`]
    )).rows;
    res.json(rows.map(r => ({ ...profile(r), is_rival: !!r.is_rival })));
  } catch (err) { fail(res, err); }
});

// トップのボタンの赤い印：ライバルの画面を最後に見てから「抜かれた」が来ているか
router.get('/alert', async (req, res) => {
  try {
    const r = (await pool.query(
      `SELECT EXISTS (SELECT 1 FROM notifications n WHERE n.user_id = u.id AND n.kind = 'rival' AND n.created_at > COALESCE(u.rival_seen_at, 'epoch')) AS alert
       FROM users u WHERE u.id = $1`, [req.user.id]
    )).rows[0];
    res.json({ alert: !!r?.alert });
  } catch (err) { fail(res, err); }
});

router.post('/seen', async (req, res) => {
  try {
    await pool.query('UPDATE users SET rival_seen_at = NOW() WHERE id = $1', [req.user.id]);
    res.json({ ok: true });
  } catch (err) { fail(res, err); }
});

// シーズン成績：ライバルごとの勝ち負けと、直近12回までの結果（古い順）。?season=all は通算
router.get('/season', async (req, res) => {
  try {
    const whole = req.query.season === 'all'; // 通算（全シーズン）
    const season = whole ? { key: 'all', name: '通算' } : await seasonOf(req);
    const ids = await rivalIds(req.user.id);
    if (!season || !ids.length) return res.json({ season, list: [] });
    const events = await R.endedEvents(pool, whole ? null : season);
    const stats = await R.overallStats(pool, events.map(e => e.id), [req.user.id, ...ids]);
    const profiles = new Map((await pool.query(`${PROFILE_SQL} WHERE u.id = ANY($1)`, [ids])).rows.map(r => [r.id, profile(r)]));
    const list = ids.filter(id => profiles.has(id)).map(id => {
      const ms = R.matchList(events, stats, req.user.id, id);
      return { ...profiles.get(id), ...R.tally(ms), last: ms.slice(-12).map(m => m.res || '-') };
    });
    res.json({ season: { key: season.key, name: season.name }, list });
  } catch (err) { fail(res, err); }
});

// 1人のライバルとの対戦（シーズンの総まとめ・スコアの推移・各回・全シーズンの通算）
router.get('/:id/vs', async (req, res) => {
  const rid = parseInt(req.params.id, 10);
  if (!Number.isFinite(rid) || rid === req.user.id) return res.status(400).json({ error: 'ユーザーが不正です' });
  try {
    const prof = (await pool.query(`${PROFILE_SQL} WHERE u.id = ANY($1)`, [[req.user.id, rid]])).rows;
    const rv = prof.find(p => p.id === rid), me = prof.find(p => p.id === req.user.id);
    if (!rv) return res.status(404).json({ error: 'ユーザーが見つかりません' });
    const isRival = (await pool.query('SELECT 1 FROM rivals WHERE user_id = $1 AND rival_id = $2', [req.user.id, rid])).rows.length > 0;
    if (!isRival) return res.json({ is_rival: false }); // 見られるのは自分のライバルだけ
    const season = await seasonOf(req);

    // 通算（全シーズン）
    const all = await R.endedEvents(pool);
    const users = [req.user.id, rid];
    const allStats = await R.overallStats(pool, all.map(e => e.id), users);
    const total = R.tally(R.matchList(all, allStats, req.user.id, rid));

    // このシーズン
    // ?season=all は通算（全シーズンの回）
    const whole = req.query.season === 'all';
    const range = !whole && season ? { start: new Date(season.start), end: new Date(season.end) } : null;
    const events = whole ? all : range ? all.filter(e => { const t = new Date(e.submission_start || e.submission_end); return t >= range.start && t < range.end; }) : [];
    const astats = await R.attrStats(pool, events.map(e => e.id), users);
    const ms = R.matchList(events, allStats, req.user.id, rid);
    const side = isMe => {
      const own = ms.map(m => (isMe ? m.me : m.rv)).filter(Boolean);
      const ranks = own.map(s => s.rank);
      return { joined: own.length, avg_rank: R.avg(ranks), best_rank: ranks.length ? Math.min(...ranks) : null,
        main_attr: R.mainAttr(events, astats, isMe ? req.user.id : rid, isMe) };
    };

    // スコアの推移：どちらかが出た回。2人を同じものさし（換算）で、2人の中の最低〜最高を 0〜1 にした高さだけ
    const shown = ms.filter(m => m.me || m.rv);
    const pt = (e, s) => (s ? R.ptForEventType(e.event_type, s.score * e.score_multiplier) : null);
    const pts = shown.flatMap(m => [pt(m.event, m.me), pt(m.event, m.rv)]).filter(v => v != null);
    const lo = Math.min(...pts), hi = Math.max(...pts);
    const y = v => (v == null ? null : hi > lo ? (v - lo) / (hi - lo) : 0.5);
    const chart = shown.map(m => ({ event_id: m.event.id, name: m.event.name, event_type: m.event.display_type, me: y(pt(m.event, m.me)), rv: y(pt(m.event, m.rv)) }));

    // 各回の対戦（2人とも出た回、新しい順）：全体と、2人とも出した属性ごと
    const pub = s => s && { attribute: s.attribute, score: s.score, rank: s.rank, n: s.n };
    const matches = ms.filter(m => m.res).reverse().map(m => {
      const mine = astats.get(m.event.id)?.get(req.user.id) || new Map();
      const theirs = astats.get(m.event.id)?.get(rid) || new Map();
      const attrs = ['火', '氷', '雷', '光', '闇', '無'].filter(a => mine.has(a) && theirs.has(a) && !theirs.get(a).anon).map(a => {
        const x = mine.get(a), o = theirs.get(a);
        return { attribute: a, me: { score: x.score, rank: x.rank, n: x.n }, rv: { score: o.score, rank: o.rank, n: o.n }, res: R.result(x, o) };
      });
      return { event_id: m.event.id, name: m.event.name, event_type: m.event.display_type, res: m.res, me: pub(m.me), rv: pub(m.rv), attrs };
    });

    res.json({
      me: profile(me), rival: profile(rv), is_rival: isRival,
      season: whole ? { key: 'all', name: '通算' } : season && { key: season.key, name: season.name },
      summary: { ...R.tally(ms), me: side(true), rv: side(false) },
      chart, matches, total,
    });
  } catch (err) { fail(res, err); }
});

module.exports = router;
