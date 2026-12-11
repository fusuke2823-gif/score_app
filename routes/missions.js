// ミッション（utils/missions.js）：一覧と受け取り
const express = require('express');
const router = express.Router();
const pool = require('../db/index');
const { authenticateToken } = require('../middleware/auth');
const M = require('../utils/missions');

router.use(authenticateToken);

router.get('/', async (req, res) => {
  try {
    res.json(await M.listMissions(pool, req.user.id));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// { key } で1つ、{ all: true } で受け取れるものすべて
router.post('/claim', async (req, res) => {
  const { key, all } = req.body || {};
  if (!all && (typeof key !== 'string' || key.length > 64)) return res.status(400).json({ error: '受け取るミッションを選んでください' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await M.claimMissions(client, req.user.id, all ? null : [key]);
    await client.query('COMMIT');
    if (!r.claimed.length) return res.status(409).json({ error: '受け取れるミッションがありません' });
    res.json(r);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

module.exports = router;
