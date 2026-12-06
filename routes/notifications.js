// 通知（utils/notify.js）：一覧・未読数・既読、プッシュ通知の宛先の登録と解除、種類ごとの受け取り設定
const express = require('express');
const router = express.Router();
const pool = require('../db/index');
const { authenticateToken } = require('../middleware/auth');
const { KINDS, vapidKeys } = require('../utils/notify');

// プッシュ通知の公開鍵（端末の登録に使う）
router.get('/vapid-key', async (req, res) => {
  try {
    res.json({ key: (await vapidKeys()).publicKey });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.use(authenticateToken);

// 新しい順に40件
router.get('/', async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT id, kind, data, url, created_at, read_at IS NOT NULL AS read FROM notifications WHERE user_id = $1 ORDER BY id DESC LIMIT 40',
      [req.user.id]
    );
    res.json(r.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.get('/unread-count', async (req, res) => {
  try {
    const r = await pool.query('SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL', [req.user.id]);
    res.json({ count: r.rows[0].n });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 全部読んだことにする（一覧を開いたとき）
router.post('/read-all', async (req, res) => {
  try {
    await pool.query('UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL', [req.user.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 種類ごとのプッシュの受け取り（false の種類だけ送らない）と、この端末が登録済みか
router.get('/prefs', async (req, res) => {
  try {
    const u = (await pool.query('SELECT notify_prefs FROM users WHERE id = $1', [req.user.id])).rows[0];
    const prefs = Object.fromEntries(KINDS.map(k => [k, (u?.notify_prefs || {})[k] !== false]));
    let subscribed = false;
    if (typeof req.query.endpoint === 'string' && req.query.endpoint) {
      subscribed = (await pool.query('SELECT 1 FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2', [req.user.id, req.query.endpoint])).rows.length > 0;
    }
    res.json({ prefs, subscribed });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.put('/prefs', async (req, res) => {
  try {
    const body = req.body?.prefs || {};
    const prefs = Object.fromEntries(KINDS.map(k => [k, body[k] !== false]));
    await pool.query('UPDATE users SET notify_prefs = $2::jsonb WHERE id = $1', [req.user.id, JSON.stringify(prefs)]);
    res.json({ prefs });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// この端末でプッシュ通知を受け取る
router.post('/subscribe', async (req, res) => {
  const { endpoint, keys, lang } = req.body || {};
  if (typeof endpoint !== 'string' || !/^https:\/\//.test(endpoint) || endpoint.length > 1000
      || !keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string' || keys.p256dh.length > 200 || keys.auth.length > 100) {
    return res.status(400).json({ error: '登録の内容が不正です' });
  }
  try {
    // 1人10台まで（古いものから消す）
    await pool.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, lang) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = $1, p256dh = $3, auth = $4, lang = $5`,
      [req.user.id, endpoint, keys.p256dh, keys.auth, lang === 'zh' ? 'zh' : 'ja']
    );
    await pool.query(
      `DELETE FROM push_subscriptions WHERE user_id = $1 AND id NOT IN (SELECT id FROM push_subscriptions WHERE user_id = $1 ORDER BY id DESC LIMIT 10)`,
      [req.user.id]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.post('/unsubscribe', async (req, res) => {
  try {
    await pool.query('DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2', [req.user.id, String(req.body?.endpoint || '')]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

module.exports = router;
