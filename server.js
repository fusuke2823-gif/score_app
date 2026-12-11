require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { rateLimitKey } = require('./utils/clientIp');

const app = express();
const PORT = process.env.PORT || 3000;

// シンプルなレート制限（15分間に20回まで）
const _rateLimitStore = new Map();
function authLimiter(req, res, next) {
  const key = rateLimitKey(req); // 利用者ごとに数える（req.ip は Render の中継のIPなので使わない）
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const max = 20;
  const entry = _rateLimitStore.get(key) || { count: 0, resetAt: now + windowMs };
  if (now > entry.resetAt) { entry.count = 0; entry.resetAt = now + windowMs; }
  entry.count++;
  _rateLimitStore.set(key, entry);
  if (entry.count > max) return res.status(429).json({ error: 'しばらくしてから再試行してください' });
  next();
}

app.disable('x-powered-by');
// セキュリティ用の応答ヘッダー：ほかのサイトに埋め込ませない（クリックジャッキング対策）、ファイルの種類を推測させない、
// ほかのサイトへ移るときにURLの細かい部分を渡さない
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
app.use(cors());
app.use(express.json({ limit: '10mb' }));
// HTML の中の /js/・/css/ に版の印（中身のハッシュ ?v=）を付けて返す。印つきの JS・CSS はブラウザに1年覚えさせ、
// ページを移るたびに「変わっていないか」をサーバーに確かめる待ち（約0.1秒）をなくす。中身が変わると印も変わるので、デプロイ後は読み直される。
// HTML は毎回確かめる。本番ではハッシュと書き換えた HTML を覚えておく（デプロイで入れ替わる）、手元では毎回読み直す
const PUBLIC_DIR = path.join(__dirname, 'public');
const CACHE_PAGES = process.env.NODE_ENV === 'production';
const assetHashes = new Map();
function assetHash(urlPath) {
  if (CACHE_PAGES && assetHashes.has(urlPath)) return assetHashes.get(urlPath);
  let h = null;
  try { h = crypto.createHash('md5').update(fs.readFileSync(path.join(PUBLIC_DIR, urlPath))).digest('hex').slice(0, 10); } catch {}
  assetHashes.set(urlPath, h);
  return h;
}
const pageCache = new Map();
function versionedPage(file) {
  if (CACHE_PAGES && pageCache.has(file)) return pageCache.get(file);
  let html = null;
  try {
    html = fs.readFileSync(file, 'utf8').replace(/((?:src|href)=")(\/(?:js|css)\/[^"?#]+\.(?:js|css))"/g, (m, a, u) => {
      const h = assetHash(u);
      return h ? `${a}${u}?v=${h}"` : m;
    });
  } catch {}
  pageCache.set(file, html);
  return html;
}
app.use(async (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  let p = req.path;
  if (p.endsWith('/')) p += 'index.html';
  if (!p.endsWith('.html')) return next();
  const file = path.join(PUBLIC_DIR, p);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return next();
  let html = versionedPage(file);
  if (html == null) return next();
  res.setHeader('Cache-Control', 'no-cache');
  // TOP はイベント一覧を最初から埋め込む（JS を読み終えたらすぐ一覧を描ける。/api/events の往復を待たない）。失敗したらこれまでどおり画面から取りに行く
  if (p === '/index.html') {
    try {
      const events = await require('./routes/events').listEvents();
      const json = JSON.stringify(events).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
      html = html.replace('<script src="/js/common.js', `<script>window.__EVENTS__=${json};</script>\n<script src="/js/common.js`);
    } catch (err) { console.error('TOP のイベント一覧の埋め込みに失敗:', err.message); }
  }
  res.type('html').send(html);
});

// 画像は中身がほとんど変わらないので、ブラウザに30日覚えさせる（デプロイのたびに全員が読み直して転送量が増えないように）。
// 画像を差し替えるときはファイル名を変える。印（?v=）つきの JS・CSS は1年。それ以外の HTML・CSS・JS は毎回確かめる
app.use(express.static(PUBLIC_DIR, {
  setHeaders: (res, filePath) => {
    if (/[\\/]img[\\/]/.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=2592000');
    else if (/\.(js|css)$/.test(filePath) && res.req && res.req.query && res.req.query.v) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  },
}));

app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);
app.use('/api/auth/google/register', authLimiter);
app.use('/api/auth', require('./routes/auth'));
app.use('/api/events', require('./routes/events'));
app.use('/api/scores', require('./routes/scores'));
app.use('/api/users', require('./routes/users'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/shop', require('./routes/shop'));
app.use('/api/gacha', require('./routes/gacha'));
app.use('/api/special-gacha', require('./routes/specialGacha'));
app.use('/api/feedback', require('./routes/feedback'));
app.use('/api/videos', require('./routes/videos'));
app.use('/api/my-videos', require('./routes/my-videos'));
app.use('/api/announcements', require('./routes/announcements'));
app.use('/api/charts', require('./routes/charts'));
app.use('/api/analytics', require('./routes/analytics'));
app.use('/api/chat', require('./routes/chat'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/rivals', require('./routes/rivals'));
app.use('/api/missions', require('./routes/missions'));

// Google Client ID 公開
app.get('/api/auth/google/client-id', (req, res) => {
  res.json({ client_id: process.env.GOOGLE_CLIENT_ID || '' });
});

// 公開設定（バージョン等）
const pool = require('./db/index');
const { fetchUsage } = require('./utils/cloudinary');
app.get('/api/image-mode', async (req, res) => {
  try {
    const r = await pool.query("SELECT value FROM settings WHERE key='cloudinary_bw_limit'");
    const limitPct = r.rows[0]?.value != null ? Number(r.rows[0].value) : null;
    if (limitPct === null) return res.json({ showImages: true });
    const usage = await fetchUsage();
    const bwPct = usage.bandwidth?.used_percent || 0;
    res.json({ showImages: bwPct < limitPct, bwPct, limitPct });
  } catch {
    res.json({ showImages: true });
  }
});

// 結果画像シェア
const cloudinary = require('cloudinary').v2;
cloudinary.config({ cloud_name: process.env.CLOUDINARY_CLOUD_NAME, api_key: process.env.CLOUDINARY_API_KEY, api_secret: process.env.CLOUDINARY_API_SECRET });
const { authenticateToken: _authToken } = require('./middleware/auth');

app.post('/api/share-image', _authToken, async (req, res) => {
  const { dataUrl, eventName } = req.body;
  if (!dataUrl || !eventName) return res.status(400).json({ error: 'パラメータ不足' });
  try {
    const uploadRes = await cloudinary.uploader.upload(dataUrl, { folder: 'hbr-ranking/share', resource_type: 'image' });
    const id = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
    await pool.query(
      'INSERT INTO share_images (id, image_url, event_name) VALUES ($1, $2, $3)',
      [id, uploadRes.secure_url, eventName]
    );
    res.json({ id, url: `/s/${id}` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'アップロード失敗' });
  }
});

app.get('/s/:id', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM share_images WHERE id = $1', [req.params.id]);
    if (!r.rows[0]) return res.status(404).send('Not found');
    const { image_url, event_name } = r.rows[0];
    const title = `${event_name} - ヘブバン ランクボード`;
    // X の大きな画像カードは横長（約1.91:1）で中央が切り抜かれるので、縦長の結果画像を横長の枠に全体が収まるよう余白で埋める
    const ogImage = image_url.includes('res.cloudinary.com')
      ? image_url.replace('/upload/', '/upload/c_pad,w_1200,h_630,b_rgb:0d0d1a/')
      : image_url;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">
<meta property="og:type" content="website">
<meta property="og:title" content="${title.replace(/"/g, '&quot;')}">
<meta property="og:image" content="${ogImage}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:description" content="ヘブバン ランクボードで生成した結果画像">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${title.replace(/"/g, '&quot;')}">
<meta name="twitter:image" content="${ogImage}">
<title>${title.replace(/</g, '&lt;')}</title>
</head><body style="margin:0;background:#0d0d1a;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh">
<img src="${image_url}" style="max-width:100%;border-radius:8px">
<p style="color:#aaa;font-size:0.85rem;margin-top:12px"><a href="/" style="color:#e8d070">ヘブバン ランクボード</a></p>
</body></html>`);
  } catch (err) {
    console.error(err);
    res.status(500).send('Error');
  }
});

// DB初期化してからサーバー起動
require('./db/init')()
  .then(() => {
    // レートのシーズン：起動時と1時間ごとに、シーズンの切り替わりと今のシーズンの計算をそろえる
    const { syncSeasons } = require('./utils/seasons');
    const runSeasons = async () => {
      const client = await pool.connect();
      try { await client.query('BEGIN'); await syncSeasons(client); await client.query('COMMIT'); }
      catch (err) { await client.query('ROLLBACK').catch(() => {}); console.error('シーズンの計算に失敗:', err); }
      finally { client.release(); }
    };
    runSeasons();
    setInterval(runSeasons, 60 * 60 * 1000);
    // 通知：時刻で決まる通知（受付開始・締め切り前日）を5分ごとに積み、まだ送っていないプッシュを1分ごとに送る
    const notify = require('./utils/notify');
    const runNotify = () => notify.runNotifySchedule().catch(err => console.error('通知の予定の処理に失敗:', err.message));
    setTimeout(runNotify, 20 * 1000);
    setInterval(runNotify, 5 * 60 * 1000);
    setInterval(() => notify.flushPush().catch(err => console.error('プッシュ通知の送信に失敗:', err.message)), 60 * 1000);
    app.listen(PORT, () => {
      console.log(`サーバー起動: http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('DB初期化失敗:', err);
    process.exit(1);
  });
