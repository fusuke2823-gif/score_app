// 通知：サイト内の通知（ナビのベル）と、プッシュ通知（サイトを開いていなくても届く）
//   addNotices(client, rows)：通知を積む（呼び出し側のトランザクションの中で。積んだものは flushPush が送る）
//   flushPush()：まだ送っていない通知をプッシュで送る（1分ごとと、積んだ直後）
//   runNotifySchedule()：時刻で決まる通知（受付開始・締め切り前日）を積む（5分ごと）
// 通知の種類（KINDS）ごとに、プッシュを受け取るかを本人が選べる（users.notify_prefs。サイト内の通知は常に出す）
const webpush = require('web-push');
const pool = require('../db/index');

const KINDS = ['event_open', 'deadline', 'score', 'result', 'season'];

// ===== 鍵（VAPID）：環境変数にあればそれを、なければ初回に作って settings に保存する =====
let _keys = null;
async function vapidKeys() {
  if (_keys) return _keys;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    _keys = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  } else {
    const row = (await pool.query("SELECT value FROM settings WHERE key = 'vapid_keys'")).rows[0];
    if (row) _keys = JSON.parse(row.value);
    else {
      const k = webpush.generateVAPIDKeys();
      await pool.query("INSERT INTO settings (key, value) VALUES ('vapid_keys', $1) ON CONFLICT (key) DO NOTHING", [JSON.stringify(k)]);
      _keys = JSON.parse((await pool.query("SELECT value FROM settings WHERE key = 'vapid_keys'")).rows[0].value);
    }
  }
  // 送り主の名乗り。Apple（iPhone）は実在しない宛先（.invalid や localhost）だと受け取りを断るので、サイトの URL にする
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://hebuban-rankboard.com', _keys.publicKey, _keys.privateKey);
  return _keys;
}

// ===== 通知を積む =====
// rows: [{ user_id, kind, data, url, push }]。push:false はサイト内だけ（プッシュは送らない）
async function addNotices(client, rows) {
  if (!rows.length) return;
  for (let i = 0; i < rows.length; i += 500) {
    const part = rows.slice(i, i + 500);
    const vals = [], params = [];
    part.forEach((r, k) => {
      vals.push(`($${k * 5 + 1}, $${k * 5 + 2}, $${k * 5 + 3}::jsonb, $${k * 5 + 4}, $${k * 5 + 5})`);
      params.push(r.user_id, r.kind, JSON.stringify(r.data || {}), r.url || null, r.push === false);
    });
    await client.query(`INSERT INTO notifications (user_id, kind, data, url, pushed) VALUES ${vals.join(',')}`, params);
  }
  // 呼び出し側のトランザクションが終わってから送る
  setTimeout(() => flushPush().catch(err => console.error('プッシュ通知の送信に失敗:', err.message)), 1500);
}

// ===== プッシュの文面（サーバーで作る。サイト内の通知は画面側で同じ data から作る） =====
const fmtDate = (iso, lang) => {
  if (!iso) return '';
  const d = new Date(iso);
  const p = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d);
  const g = t => p.find(x => x.type === t)?.value;
  return `${g('month')}/${g('day')} ${g('hour')}:${g('minute')}`;
};
// 中国語ではイベント名を公式の繁体字の呼び名に（画面の eventLabel と同じ）
const zhName = s => String(s || '').replace(/セラフ遭遇戦演習/g, '熾天使遭遇戰演習').replace(/セラフ遭遇戦/g, '熾天使遭遇戰').replace(/スコアアタック/g, '積分挑戰');
const zhSeason = s => String(s || '').replace(/(\d{4})(冬|春|夏|秋)シーズン/g, '$1$2季賽季');
const names = (d, lang) => (d.events || []).map(e => `「${lang === 'zh' ? zhName(e) : e}」`).join(lang === 'zh' ? '、' : '');
const num = n => Number(n || 0).toLocaleString('ja-JP');
const TEXT = {
  ja: {
    test: () => ({ title: 'テスト通知', body: '通知は正しく届いています' }),
    event_open: d => ({ title: '受付が始まりました', body: `${names(d)}のスコア受付が始まりました。締め切り：${fmtDate(d.end)}` }),
    deadline: d => ({ title: '締め切りまであと1日', body: `${names(d)}はまだ投稿していません。締め切り：${fmtDate(d.end)}` }),
    score_ok: d => ({ title: 'スコアが承認されました', body: `「${d.event}」${d.attribute}属性 ${num(d.score)}。ランキングに載りました` }),
    score_ng: d => ({ title: 'スコアが承認されませんでした', body: `「${d.event}」${d.attribute}属性${d.note ? `：${d.note}` : ''}。内容を確かめて、もう一度投稿してください` }),
    result: d => ({ title: '結果が出ました', body: `「${d.event}」${d.rank}位（${d.participants}人中）。${num(d.points)}pt を受け取りました` }),
    season: d => ({ title: `${d.season}が終わりました`, body: `最終ランク ${d.rank === 'Legend' ? 'LEGEND' : d.rank}。報酬 ${num(d.points)}pt${d.title ? `と称号「${d.title}」` : ''}を受け取りました` }),
  },
  zh: {
    test: () => ({ title: '測試通知', body: '通知已正確送達' }),
    event_open: d => ({ title: '開始受理', body: `${names(d, 'zh')} 開始受理分數。截止：${fmtDate(d.end)}` }),
    deadline: d => ({ title: '距離截止還有1天', body: `${names(d, 'zh')} 尚未投稿。截止：${fmtDate(d.end)}` }),
    score_ok: d => ({ title: '分數已通過審核', body: `「${zhName(d.event)}」${d.attribute}屬性 ${num(d.score)}。已登上排行榜` }),
    score_ng: d => ({ title: '分數未通過審核', body: `「${zhName(d.event)}」${d.attribute}屬性${d.note ? `：${d.note}` : ''}。請確認內容後再次投稿` }),
    result: d => ({ title: '結果已公布', body: `「${zhName(d.event)}」第${d.rank}名（共${d.participants}人）。已獲得 ${num(d.points)}pt` }),
    season: d => ({ title: `${zhSeason(d.season)}已結束`, body: `最終段位 ${d.rank === 'Legend' ? 'LEGEND' : d.rank}。已獲得獎勵 ${num(d.points)}pt${d.title ? `與稱號「${d.title}」` : ''}` }),
  },
};
// 種類（設定の単位）と文面のキー
const textKey = n => n.kind === 'score' ? (n.data.ok ? 'score_ok' : 'score_ng') : n.kind;

// ===== まだ送っていない通知をプッシュで送る =====
let _flushing = false;
async function flushPush() {
  if (_flushing) return;
  _flushing = true;
  try {
    await vapidKeys();
    for (;;) {
      // 送る分を先に「送った」にしてから送る（二重に送らない）。古すぎるもの（6時間より前）は送らない
      const list = (await pool.query(
        `UPDATE notifications SET pushed = TRUE WHERE id IN (
           SELECT id FROM notifications WHERE pushed = FALSE ORDER BY id LIMIT 200 FOR UPDATE SKIP LOCKED)
         RETURNING id, user_id, kind, data, url, created_at`
      )).rows.filter(n => Date.now() - new Date(n.created_at).getTime() < 6 * 3600e3);
      if (!list.length) break;
      const userIds = [...new Set(list.map(n => n.user_id))];
      const subs = (await pool.query(
        `SELECT s.id, s.user_id, s.endpoint, s.p256dh, s.auth, s.lang, u.notify_prefs
         FROM push_subscriptions s JOIN users u ON u.id = s.user_id WHERE s.user_id = ANY($1)`, [userIds]
      )).rows;
      const jobs = [];
      for (const n of list) {
        for (const s of subs.filter(x => x.user_id === n.user_id)) {
          if ((s.notify_prefs || {})[n.kind] === false) continue;
          const tx = (TEXT[s.lang] || TEXT.ja)[textKey(n)];
          if (!tx) continue;
          const payload = JSON.stringify({ ...tx(n.data), url: n.url || '/', tag: `${n.kind}-${n.id}` });
          jobs.push(sendOne(s, payload));
        }
      }
      await Promise.all(jobs);
    }
  } finally {
    _flushing = false;
  }
}

async function sendOne(s, payload) {
  try {
    await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 24 * 3600 });
    await pool.query('UPDATE push_subscriptions SET last_ok_at = NOW(), last_error = NULL WHERE id = $1', [s.id]);
  } catch (err) {
    // 期限切れ・解除された宛先は消す。それ以外の失敗は理由を残す（届かないときに調べる用）
    if (err.statusCode === 404 || err.statusCode === 410) await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [s.id]);
    else {
      const why = `${err.statusCode || ''} ${String(err.body || err.message || '').slice(0, 300)}`.trim();
      console.error('プッシュ通知の送信に失敗:', why);
      await pool.query('UPDATE push_subscriptions SET last_error = $2, last_error_at = NOW() WHERE id = $1', [s.id, why]).catch(() => {});
    }
  }
}

// ===== 時刻で決まる通知 =====
// 同じ時刻に始まる（締め切る）回はまとめて1件にする。送ったかどうかは notify_sent に残す
const TARGET_TYPES = "('score_attack', 'seraph', 'score_attack_ex')";
const ORDER = "ORDER BY (event_type = 'score_attack_ex'), event_number";

async function runNotifySchedule(now = new Date()) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 受付開始：始まってから6時間以内の回（それより前のものは送らない。初めて動かしたときに古い回をまとめて送らないため）
    const opened = (await client.query(
      `SELECT id, name, submission_start, submission_end FROM events
       WHERE is_active = TRUE AND event_type IN ${TARGET_TYPES}
         AND submission_start <= $1 AND submission_start > $1::timestamptz - INTERVAL '6 hours'
         AND (submission_end IS NULL OR submission_end > $1)
         AND NOT EXISTS (SELECT 1 FROM notify_sent WHERE key = 'open:' || events.id) ${ORDER}`, [now]
    )).rows;
    for (const g of groupBy(opened, e => +new Date(e.submission_start))) {
      await markSent(client, g.map(e => 'open:' + e.id));
      const users = (await client.query('SELECT id FROM users')).rows;
      await addNotices(client, users.map(u => ({ user_id: u.id, kind: 'event_open', url: '/submit.html',
        data: { events: g.map(e => e.name), event_ids: g.map(e => e.id), end: g[0].submission_end } })));
    }
    // 締め切り前日：締め切りまで24時間を切った回。まとめた回のどれにもまだ投稿していない人に
    const closing = (await client.query(
      `SELECT id, name, submission_end FROM events
       WHERE is_active = TRUE AND event_type IN ${TARGET_TYPES}
         AND submission_end > $1 AND submission_end <= $1::timestamptz + INTERVAL '24 hours'
         AND (submission_start IS NULL OR submission_start <= $1)
         AND NOT EXISTS (SELECT 1 FROM notify_sent WHERE key = 'deadline:' || events.id) ${ORDER}`, [now]
    )).rows;
    for (const g of groupBy(closing, e => +new Date(e.submission_end))) {
      await markSent(client, g.map(e => 'deadline:' + e.id));
      const users = (await client.query(
        'SELECT u.id FROM users u WHERE NOT EXISTS (SELECT 1 FROM scores s WHERE s.user_id = u.id AND s.event_id = ANY($1))', [g.map(e => e.id)]
      )).rows;
      await addNotices(client, users.map(u => ({ user_id: u.id, kind: 'deadline', url: '/submit.html',
        data: { events: g.map(e => e.name), event_ids: g.map(e => e.id), end: g[0].submission_end } })));
    }
    // 古い通知（90日より前）は消す
    await client.query("DELETE FROM notifications WHERE created_at < $1::timestamptz - INTERVAL '90 days'", [now]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function groupBy(list, keyFn) {
  const m = new Map();
  for (const e of list) { const k = keyFn(e); if (!m.has(k)) m.set(k, []); m.get(k).push(e); }
  return [...m.values()];
}
async function markSent(client, keys) {
  for (const k of keys) await client.query('INSERT INTO notify_sent (key) VALUES ($1) ON CONFLICT DO NOTHING', [k]);
}

// ===== 出来事ごとの通知 =====
// スコアの承認・却下（管理者が手で決めたときだけ。投稿してすぐの自動承認は知らせない）
async function noticeScoreReview(client, scoreId, ok, note = null) {
  const r = (await client.query(
    `SELECT s.user_id, s.event_id, s.attribute, s.approved_score, e.name FROM scores s JOIN events e ON e.id = s.event_id WHERE s.id = $1`, [scoreId]
  )).rows[0];
  if (!r) return;
  await addNotices(client, [{ user_id: r.user_id, kind: 'score', url: ok ? `/ranking.html?id=${r.event_id}` : '/submit.html',
    data: { ok, event: r.name, event_id: r.event_id, attribute: r.attribute, score: ok ? r.approved_score : null, note: ok ? null : (note || null) } }]);
}

// 最終配布の結果（rows: [{ user_id, rank, total }]）
async function noticeResults(client, event, rows, participants) {
  await addNotices(client, rows.map(r => ({ user_id: r.user_id, kind: 'result', url: `/ranking.html?id=${event.id}`,
    data: { event: event.name, event_id: event.id, rank: Number(r.rank), participants, points: r.total } })));
}

// シーズンの終了と報酬（rows: [{ user_id, rank, points, title }]）
async function noticeSeason(client, season, rows) {
  await addNotices(client, rows.map(r => ({ user_id: r.user_id, kind: 'season', url: '/rate-ranking.html',
    data: { season: season.name, rank: r.rank, points: r.points, title: r.title } })));
}

module.exports = { TEXT, KINDS, vapidKeys, addNotices, flushPush, runNotifySchedule, noticeScoreReview, noticeResults, noticeSeason };
