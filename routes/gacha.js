const express = require('express');
const router = express.Router();
const pool = require('../db/index');
const { authenticateToken, optionalAuth } = require('../middleware/auth');
const { optimizeUrl } = require('../utils/cloudinary');
const { SP_GACHA_COST, SP_GACHA_RARITIES, addSp } = require('../utils/sp');

// SPガチャで、まだ持っていない出るもの（SS・SSR）の数
async function spUnownedCount(db, poolId, userId) {
  const r = await db.query(
    `SELECT COUNT(*)::int AS n FROM gacha_pool_icons gpi JOIN gacha_icons gi ON gi.id = gpi.icon_id
     WHERE gpi.pool_id = $1 AND gi.is_active = TRUE AND gi.rarity = ANY($3)
       AND NOT EXISTS (SELECT 1 FROM user_icons ui WHERE ui.user_id = $2 AND ui.icon_id = gi.id)`, [poolId, userId || 0, SP_GACHA_RARITIES]);
  return r.rows[0].n;
}

// 引くときの確率・コスト・重複補償。標準のガチャ設定に、ガチャ（プール）ごとの上書きを重ねる
// 上書きは確率（SS・S）・コスト（単発・10連）・10連の最後の1枚の確定だけ。重複補償は標準のまま。Aの確率は100から引いた残り
async function gachaParams(db, poolRow = null) {
  const r = await db.query(
    "SELECT key, value FROM settings WHERE key IN ('gacha_ss_rate','gacha_s_rate','gacha_single_cost','gacha_multi_cost','gacha_dup_ss_pts','gacha_dup_s_pts','gacha_dup_a_pts')"
  );
  const sm = {};
  r.rows.forEach(x => { sm[x.key] = x.value; });
  const pick = (v, base) => (v === null || v === undefined ? base : Number(v));
  return {
    ss_rate: pick(poolRow?.ss_rate, parseFloat(sm.gacha_ss_rate || '3')),
    s_rate: pick(poolRow?.s_rate, parseFloat(sm.gacha_s_rate || '15')),
    single_cost: pick(poolRow?.single_cost, parseInt(sm.gacha_single_cost || '50')),
    multi_cost: pick(poolRow?.multi_cost, parseInt(sm.gacha_multi_cost || '450')),
    last_guarantee: poolRow?.last_guarantee === 'SS' ? 'SS' : 'S', // 10連の最後の1枚
    last_unowned: !!poolRow?.last_unowned, // 最後の1枚は未所持から
    dupMap: { SS: parseInt(sm.gacha_dup_ss_pts || '30'), S: parseInt(sm.gacha_dup_s_pts || '10'), A: parseInt(sm.gacha_dup_a_pts || '3') },
  };
}

// そのガチャで引けるか（引ける種類・1人の回数制限）。引けないときはエラーの文を返す
// 解放条件の達成状況。イベントごとに、承認済みのスコアがある属性（指定があればその中だけ）を数える。
// count が per：min_attrs 種類以上あればそのイベントは達成。mode が all なら全イベント、any ならどれか1つで達成
// count が total：選んだイベントの投稿（イベント×属性）を合わせて min_attrs 以上で達成
async function entryProgress(db, userId, cond) {
  if (!cond || !Array.isArray(cond.events) || !cond.events.length) return null;
  const got = {};
  if (userId) {
    const r = await db.query(
      `SELECT event_id, array_agg(DISTINCT attribute) AS attrs FROM scores
       WHERE user_id=$1 AND event_id = ANY($2::int[]) AND approved_score IS NOT NULL GROUP BY event_id`,
      [userId, cond.events]
    );
    r.rows.forEach(x => { got[x.event_id] = x.attrs; });
  }
  const need = Math.max(1, cond.min_attrs || 1);
  const attrs = Array.isArray(cond.attrs) ? cond.attrs : [];
  const per = cond.events.map(id => {
    const a = (got[id] || []).filter(x => !attrs.length || attrs.includes(x));
    return { event_id: id, attrs: a, ok: a.length >= need };
  });
  if (cond.count === 'total') {
    const total = per.reduce((n, x) => n + x.attrs.length, 0);
    return { met: total >= need, per: per.map(x => ({ ...x, ok: x.attrs.length > 0 })), total };
  }
  return { met: cond.mode === 'any' ? per.some(x => x.ok) : per.every(x => x.ok), per };
}

async function pullBlocked(db, user, poolRow, type) {
  if (!poolRow) return null;
  const userId = user.id;
  // 管理者は、そのガチャで許していれば条件を満たしていなくても引ける
  if (poolRow.entry_cond && !(user.role === 'admin' && poolRow.entry_cond.admin_pull)) {
    const ep = await entryProgress(db, userId, poolRow.entry_cond);
    if (ep && !ep.met) return 'このガチャの解放条件を満たしていません';
  }
  if (poolRow.pull_types && poolRow.pull_types !== type) return poolRow.pull_types === 'single' ? 'このガチャは単発のみです' : 'このガチャは10連のみです';
  if (poolRow.pull_limit != null) {
    const r = await db.query('SELECT COUNT(*)::int AS n FROM gacha_pull_logs WHERE user_id=$1 AND pool_id=$2', [userId, poolRow.id]);
    if (r.rows[0].n >= poolRow.pull_limit) return `このガチャは1人${poolRow.pull_limit}回までです`;
  }
  return null;
}

// ガチャ設定（公開）
router.get('/settings', async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT key, value FROM settings WHERE key IN ('gacha_ss_rate','gacha_s_rate','gacha_a_rate','gacha_single_cost','gacha_multi_cost','gacha_show_nav')"
    );
    const map = {};
    result.rows.forEach(r => { map[r.key] = r.value; });
    res.json({
      ss_rate: parseFloat(map.gacha_ss_rate || '3'),
      s_rate: parseFloat(map.gacha_s_rate || '15'),
      a_rate: parseFloat(map.gacha_a_rate || '82'),
      single_cost: parseInt(map.gacha_single_cost || '50'),
      multi_cost: parseInt(map.gacha_multi_cost || '450'),
      show_nav: map.gacha_show_nav === 'true'
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// アクティブなガチャプール一覧（公開）
router.get('/pools', optionalAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT gp.id, gp.name, gp.description, gp.image_url, gp.order_index,
              gp.start_at, gp.end_at, gp.ss_rate::float AS ss_rate, gp.s_rate::float AS s_rate, gp.single_cost, gp.multi_cost, gp.last_guarantee, gp.last_unowned,
              gp.pull_types, gp.pull_limit, gp.entry_cond, gp.no_gp_exchange, gp.currency,
              gp.rerun_of IS NOT NULL AS is_rerun,
              COUNT(DISTINCT gpi.icon_id)::int AS icon_count,
              COALESCE(
                (SELECT json_agg(jsonb_build_object('id', gi.id, 'name', gi.name, 'image_url', gi.image_url) ORDER BY gi.id)
                 FROM gacha_pool_pickups gpp
                 JOIN gacha_icons gi ON gi.id = gpp.icon_id AND gi.is_active = TRUE
                 WHERE gpp.pool_id = gp.id),
                '[]'::json
              ) AS pickup_icons
       FROM gacha_pools gp
       LEFT JOIN gacha_pool_icons gpi ON gp.id = gpi.pool_id
       WHERE gp.is_active = TRUE
         AND (gp.start_at IS NULL OR gp.start_at <= NOW())
         AND (gp.end_at IS NULL OR gp.end_at > NOW())
       GROUP BY gp.id
       ORDER BY gp.order_index ASC, gp.id ASC`
    );
    // ログインしていれば、回数制限のあるガチャで自分が引いた回数も返す
    const myPulls = {};
    if (req.user && result.rows.some(r => r.pull_limit != null)) {
      const c = await pool.query('SELECT pool_id, COUNT(*)::int AS n FROM gacha_pull_logs WHERE user_id=$1 AND pool_id IS NOT NULL GROUP BY pool_id', [req.user.id]);
      c.rows.forEach(x => { myPulls[x.pool_id] = x.n; });
    }
    // 回数制限まで引いたガチャは、その人には出さない
    const rows = result.rows.filter(r => !(req.user && r.pull_limit != null && (myPulls[r.id] || 0) >= r.pull_limit));
    // 解放条件のあるガチャは、条件の中身（イベント名つき）と自分の達成状況を付ける。満たしていなければ鍵つきで出す
    const evIds = [...new Set(rows.flatMap(r => (r.entry_cond && r.entry_cond.events) || []))];
    const evMap = {};
    if (evIds.length) {
      const ev = await pool.query('SELECT id, event_number, name FROM events WHERE id = ANY($1::int[])', [evIds]);
      ev.rows.forEach(e => { evMap[e.id] = e; });
    }
    // SPガチャ：値段は決まり（単発のみ）。まだ持っていない出るものの数（0 なら「すべて所持済み」）
    for (const r of rows) {
      if (r.currency !== 'sp') continue;
      Object.assign(r, { single_cost: SP_GACHA_COST, multi_cost: null, pull_types: 'single', no_gp_exchange: true });
      r.sp_left = await spUnownedCount(pool, r.id, req.user && req.user.id);
    }
    const entry = {};
    const hidden = new Set();
    const isAdmin = !!(req.user && req.user.role === 'admin');
    for (const r of rows) {
      const ep = await entryProgress(pool, req.user && req.user.id, r.entry_cond);
      if (!ep) continue;
      // 満たしていない人には出さない設定なら、鍵つきでも見せない（管理者にはいつも見せる）
      if (!ep.met && r.entry_cond.hide && !isAdmin) { hidden.add(r.id); continue; }
      entry[r.id] = {
        mode: r.entry_cond.mode === 'any' ? 'any' : 'all',
        attrs: r.entry_cond.attrs || [],
        min_attrs: Math.max(1, r.entry_cond.min_attrs || 1),
        count: r.entry_cond.count === 'total' ? 'total' : 'per',
        total: ep.total,
        met: ep.met,
        // 管理者で、このガチャは条件なしで引ける
        admin_pass: !ep.met && isAdmin && !!r.entry_cond.admin_pull,
        events: ep.per.map(x => ({ ...x, event_number: evMap[x.event_id]?.event_number, name: evMap[x.event_id]?.name })),
      };
    }
    // 確率・コストは上書きのない項目が null（画面で標準の設定と重ねる）
    res.json(rows.filter(r => !hidden.has(r.id)).map(({ entry_cond, ...r }) => ({
      ...r,
      entry: entry[r.id] || null,
      my_pulls: r.pull_limit != null ? (myPulls[r.id] || 0) : undefined,
      image_url: optimizeUrl(r.image_url),
      pickup_icons: (r.pickup_icons || []).map(p => ({ ...p, image_url: optimizeUrl(p.image_url) }))
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// プール内のアイコン一覧（公開）
// 解放条件を満たして引けるガチャの id（ナビの印用。期間外・回数制限まで引いたものは除く）
router.get('/unlocked', authenticateToken, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT id, entry_cond, pull_limit FROM gacha_pools
       WHERE is_active = TRUE AND entry_cond IS NOT NULL
         AND (start_at IS NULL OR start_at <= NOW()) AND (end_at IS NULL OR end_at > NOW())`);
    const ids = [];
    for (const p of r.rows) {
      if (p.pull_limit != null) {
        const c = await pool.query('SELECT COUNT(*)::int AS n FROM gacha_pull_logs WHERE user_id=$1 AND pool_id=$2', [req.user.id, p.id]);
        if (c.rows[0].n >= p.pull_limit) continue;
      }
      const ep = await entryProgress(pool, req.user.id, p.entry_cond);
      if (ep && ep.met) ids.push(p.id);
    }
    res.json({ ids });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

router.get('/pools/:id/icons', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT gi.id, gi.name, gi.rarity, gi.image_url,
              (gpp.icon_id IS NOT NULL) AS is_pickup
       FROM gacha_icons gi
       JOIN gacha_pool_icons gpi ON gi.id = gpi.icon_id
       LEFT JOIN gacha_pool_pickups gpp ON gi.id = gpp.icon_id AND gpp.pool_id = $1
       WHERE gpi.pool_id = $1 AND gi.is_active = TRUE
       ORDER BY gi.rarity ASC, gi.id ASC`,
      [req.params.id]
    );
    res.json(result.rows.map(r => ({ ...r, image_url: optimizeUrl(r.image_url) })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// アクティブなアイコン一覧（公開）
router.get('/icons', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, name, rarity, image_url FROM gacha_icons WHERE is_active=TRUE ORDER BY rarity ASC, id ASC'
    );
    res.json(result.rows.map(r => ({ ...r, image_url: optimizeUrl(r.image_url) })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// 自分の所持アイコン + 現在のポイント
router.get('/my', authenticateToken, async (req, res) => {
  try {
    const [iconsResult, userResult] = await Promise.all([
      pool.query(
        `SELECT gi.id, gi.name, gi.rarity, gi.unit, gi.image_url, ui.acquired_at,
                (u.equipped_icon_id = gi.id) AS is_equipped
         FROM user_icons ui
         JOIN gacha_icons gi ON ui.icon_id = gi.id
         JOIN users u ON u.id = $1
         WHERE ui.user_id = $1
         ORDER BY gi.id ASC`,
        [req.user.id]
      ),
      pool.query('SELECT points, gp, sp, equipped_icon_id FROM users WHERE id=$1', [req.user.id])
    ]);
    res.json({
      icons: iconsResult.rows.map(r => ({ ...r, image_url: optimizeUrl(r.image_url) })),
      points: userResult.rows[0]?.points || 0,
      gp: userResult.rows[0]?.gp || 0,
      sp: userResult.rows[0]?.sp || 0,
      equipped_icon_id: userResult.rows[0]?.equipped_icon_id ?? null
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// レアリティを抽選
function pickRarity(ss_rate, s_rate, forceAtLeastS = false) {
  const r = Math.random() * 100;
  if (r < ss_rate) return 'SS';
  if (forceAtLeastS || r < ss_rate + s_rate) return 'S';
  return 'A';
}

// レアリティからアイコンをランダム選択（なければ下位レアリティにフォールバック）
// SS かつ poolId ありの場合、ピックアップアイコンは各 PICKUP_RATE % の確率で当選
const PICKUP_RATE_PER_ICON = 0.75;

// opts.unownedBy：そのユーザーが持っていないアイコンだけから選ぶ。opts.only：下のレア度へ落とさない
async function pickIcon(client, rarity, poolId, ssRate, opts = {}) {
  const fallback = opts.only ? [rarity] : rarity === 'SS' ? ['SS', 'S', 'A'] : rarity === 'S' ? ['S', 'A'] : ['A'];
  const uid = opts.unownedBy ? parseInt(opts.unownedBy, 10) : null;
  const notOwned = uid ? ` AND NOT EXISTS (SELECT 1 FROM user_icons ui WHERE ui.user_id=${uid} AND ui.icon_id=gi.id)` : '';
  for (const r of fallback) {
    // SS + poolId の場合はピックアップ重み付き抽選
    if (r === 'SS' && poolId && ssRate !== undefined) {
      const res = await client.query(
        `SELECT gi.id, gi.name, gi.rarity, gi.image_url,
                (gpp.icon_id IS NOT NULL) AS is_pickup
         FROM gacha_icons gi
         JOIN gacha_pool_icons gpi ON gi.id = gpi.icon_id
         LEFT JOIN gacha_pool_pickups gpp ON gi.id = gpp.icon_id AND gpp.pool_id = $1
         WHERE gi.is_active=TRUE AND gi.rarity='SS' AND gpi.pool_id=$1${notOwned}`,
        [poolId]
      );
      if (res.rows.length === 0) continue; // SSアイコンなし → S/Aへフォールバック

      const pickups = res.rows.filter(ic => ic.is_pickup);
      const normals = res.rows.filter(ic => !ic.is_pickup);

      if (pickups.length === 0) {
        // ピックアップなし → 均等抽選
        return res.rows[Math.floor(Math.random() * res.rows.length)];
      }

      const totalPickupWeight = pickups.length * PICKUP_RATE_PER_ICON;
      const normalWeight = Math.max(0, ssRate - totalPickupWeight);

      if (normals.length === 0 || normalWeight <= 0) {
        // 通常SSなし or ピックアップが確率を超過 → ピックアップのみ均等
        return pickups[Math.floor(Math.random() * pickups.length)];
      }

      const normalWeightEach = normalWeight / normals.length;
      const allIcons = [...pickups, ...normals];
      const weights = [
        ...pickups.map(() => PICKUP_RATE_PER_ICON),
        ...normals.map(() => normalWeightEach)
      ];
      const total = weights.reduce((a, b) => a + b, 0);
      const rand = Math.random() * total;
      let cum = 0;
      for (let i = 0; i < allIcons.length; i++) {
        cum += weights[i];
        if (rand < cum) return allIcons[i];
      }
      return allIcons[allIcons.length - 1];
    }

    // SS以外 or poolIdなし → 通常抽選
    let result;
    if (poolId) {
      result = await client.query(
        `SELECT gi.id, gi.name, gi.rarity, gi.image_url
         FROM gacha_icons gi
         JOIN gacha_pool_icons gpi ON gi.id = gpi.icon_id
         WHERE gi.is_active=TRUE AND gi.rarity=$1 AND gpi.pool_id=$2${notOwned}`,
        [r, poolId]
      );
    } else {
      result = await client.query(
        `SELECT gi.id, gi.name, gi.rarity, gi.image_url FROM gacha_icons gi WHERE gi.is_active=TRUE AND gi.rarity=$1${notOwned}`,
        [r]
      );
    }
    if (result.rows.length > 0) {
      return result.rows[Math.floor(Math.random() * result.rows.length)];
    }
  }
  return null;
}

// 共通: アイコン獲得処理（重複チェック＋補償ポイント付与）
async function acquireIcon(client, userId, icon, dupMap) {
  const ins = await client.query(
    'INSERT INTO user_icons (user_id, icon_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
    [userId, icon.id]
  );
  const isDup = ins.rowCount === 0;
  const dupPts = isDup ? (dupMap[icon.rarity] || 0) : 0;
  if (dupPts > 0) {
    await client.query('UPDATE users SET points=points+$1 WHERE id=$2', [dupPts, userId]);
    await client.query(
      'INSERT INTO point_history (user_id, amount, reason) VALUES ($1,$2,$3)',
      [userId, dupPts, `ガチャ重複補償（${icon.rarity}）`]
    );
  }
  return { ...icon, image_url: optimizeUrl(icon.image_url), is_dup: isDup, dup_pts: dupPts };
}

// 単発ガチャ
router.post('/pull/single', authenticateToken, async (req, res) => {
  const { pool_id } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // pool_id 指定時はプールが存在・有効か確認
    let poolRow = null;
    if (pool_id) {
      const pr = await client.query('SELECT id, ss_rate, s_rate, single_cost, multi_cost, last_guarantee, last_unowned, pull_types, pull_limit, entry_cond, currency, start_at, end_at FROM gacha_pools WHERE id=$1 AND is_active=TRUE', [pool_id]);
      if (pr.rows.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: '指定されたガチャが存在しません' }); }
      poolRow = pr.rows[0];
    }

    // SPガチャ：SP で引く。そのガチャの SS・SSR のうち、まだ持っていないものから1枚（重複補償・GP はなし）
    if (poolRow && poolRow.currency === 'sp') {
      const now = Date.now();
      if ((poolRow.start_at && new Date(poolRow.start_at) > now) || (poolRow.end_at && new Date(poolRow.end_at) <= now)) {
        await client.query('ROLLBACK'); return res.status(400).json({ error: 'このガチャは期間外です' });
      }
      const u = (await client.query('SELECT sp FROM users WHERE id=$1 FOR UPDATE', [req.user.id])).rows[0];
      const blocked = await pullBlocked(client, req.user, { ...poolRow, pull_types: 'single' }, 'single');
      if (blocked) { await client.query('ROLLBACK'); return res.status(400).json({ error: blocked }); }
      if (u.sp < SP_GACHA_COST) { await client.query('ROLLBACK'); return res.status(400).json({ error: `SPが不足しています（必要: ${SP_GACHA_COST}SP）` }); }
      const cand = (await client.query(
        `SELECT gi.id, gi.name, gi.rarity, gi.image_url FROM gacha_icons gi JOIN gacha_pool_icons gpi ON gpi.icon_id = gi.id
         WHERE gpi.pool_id = $1 AND gi.is_active = TRUE AND gi.rarity = ANY($3)
           AND NOT EXISTS (SELECT 1 FROM user_icons ui WHERE ui.user_id = $2 AND ui.icon_id = gi.id)`, [poolRow.id, req.user.id, SP_GACHA_RARITIES])).rows;
      if (!cand.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'すべて所持済みです' }); }
      const icon = cand[Math.floor(Math.random() * cand.length)];
      await addSp(client, req.user.id, -SP_GACHA_COST, 'SPガチャ');
      const result = await acquireIcon(client, req.user.id, icon, {});
      await client.query('INSERT INTO gacha_pull_logs (user_id, pool_id, pull_type) VALUES ($1,$2,$3)', [req.user.id, poolRow.id, 'single']);
      await client.query('COMMIT');
      return res.json({ results: [result], new_sp: u.sp - SP_GACHA_COST, sp_left: cand.length - 1 });
    }

    const gp = await gachaParams(client, poolRow);
    const { ss_rate, s_rate, dupMap } = gp;
    const cost = gp.single_cost;

    const userResult = await client.query('SELECT points FROM users WHERE id=$1 FOR UPDATE', [req.user.id]);
    // 引ける種類・回数制限（ユーザーの行を押さえてから数えるので、同時に引いても超えない）
    const blocked = await pullBlocked(client, req.user, poolRow, 'single');
    if (blocked) { await client.query('ROLLBACK'); return res.status(400).json({ error: blocked }); }
    if (userResult.rows[0].points < cost) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `ポイントが不足しています（必要: ${cost}pt）` });
    }

    await client.query('UPDATE users SET points=points-$1 WHERE id=$2', [cost, req.user.id]);
    await client.query('INSERT INTO point_history (user_id, amount, reason) VALUES ($1,$2,$3)', [req.user.id, -cost, 'ガチャ（単発）']);

    const rarity = pickRarity(ss_rate, s_rate);
    const icon = await pickIcon(client, rarity, pool_id || null, ss_rate);
    if (!icon) { await client.query('ROLLBACK'); return res.status(400).json({ error: '排出可能なアイコンがありません' }); }

    const result = await acquireIcon(client, req.user.id, icon, dupMap);
    await client.query('UPDATE users SET gp=gp+1 WHERE id=$1', [req.user.id]);
    await client.query('INSERT INTO gp_history (user_id, amount, reason) VALUES ($1,1,$2)', [req.user.id, 'ガチャ（単発）']);
    await client.query('INSERT INTO gacha_pull_logs (user_id, pool_id, pull_type) VALUES ($1,$2,$3)', [req.user.id, pool_id || null, 'single']);
    const newPoints = userResult.rows[0].points - cost + result.dup_pts;
    const gpResult = await client.query('SELECT gp FROM users WHERE id=$1', [req.user.id]);
    await client.query('COMMIT');
    res.json({ results: [result], new_points: newPoints, new_gp: gpResult.rows[0].gp });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

// 10連ガチャ（最後の1枚はSレア以上確定。ガチャによってはSS確定、未所持確定）
router.post('/pull/multi', authenticateToken, async (req, res) => {
  const { pool_id } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // pool_id 指定時はプールが存在・有効か確認
    let poolRow = null;
    if (pool_id) {
      const pr = await client.query('SELECT id, ss_rate, s_rate, single_cost, multi_cost, last_guarantee, last_unowned, pull_types, pull_limit, entry_cond, currency, start_at, end_at FROM gacha_pools WHERE id=$1 AND is_active=TRUE', [pool_id]);
      if (pr.rows.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: '指定されたガチャが存在しません' }); }
      poolRow = pr.rows[0];
    }
    if (poolRow && poolRow.currency === 'sp') { await client.query('ROLLBACK'); return res.status(400).json({ error: 'このガチャは単発のみです' }); }

    const gp = await gachaParams(client, poolRow);
    const { ss_rate, s_rate, dupMap } = gp;
    const cost = gp.multi_cost;

    const userResult = await client.query('SELECT points FROM users WHERE id=$1 FOR UPDATE', [req.user.id]);
    // 引ける種類・回数制限（ユーザーの行を押さえてから数えるので、同時に引いても超えない）
    const blocked = await pullBlocked(client, req.user, poolRow, 'multi');
    if (blocked) { await client.query('ROLLBACK'); return res.status(400).json({ error: blocked }); }
    if (userResult.rows[0].points < cost) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `ポイントが不足しています（必要: ${cost}pt）` });
    }

    await client.query('UPDATE users SET points=points-$1 WHERE id=$2', [cost, req.user.id]);
    await client.query('INSERT INTO point_history (user_id, amount, reason) VALUES ($1,$2,$3)', [req.user.id, -cost, 'ガチャ（10連）']);

    const results = [];
    let totalDupPts = 0;
    for (let i = 0; i < 10; i++) {
      const isLast = (i === 9);
      const rarity = isLast && gp.last_guarantee === 'SS' ? 'SS' : pickRarity(ss_rate, s_rate, isLast);
      let icon = null;
      // 最後の1枚を未所持から：出たレア度→確定の範囲のもう一方（S以上確定ならSとSS）の順に、持っていないものを探す（この10連で出たものも持っている扱い）
      if (isLast && gp.last_unowned) {
        const tries = gp.last_guarantee === 'SS' ? ['SS'] : [rarity, rarity === 'SS' ? 'S' : 'SS'];
        for (const r of tries) {
          icon = await pickIcon(client, r, pool_id || null, ss_rate, { unownedBy: req.user.id, only: true });
          if (icon) break;
        }
      }
      if (!icon) icon = await pickIcon(client, rarity, pool_id || null, ss_rate);
      if (!icon) { await client.query('ROLLBACK'); return res.status(400).json({ error: '排出可能なアイコンがありません' }); }
      const result = await acquireIcon(client, req.user.id, icon, dupMap);
      results.push(result);
      totalDupPts += result.dup_pts;
    }

    await client.query('UPDATE users SET gp=gp+10 WHERE id=$1', [req.user.id]);
    await client.query('INSERT INTO gp_history (user_id, amount, reason) VALUES ($1,10,$2)', [req.user.id, 'ガチャ（10連）']);
    await client.query('INSERT INTO gacha_pull_logs (user_id, pool_id, pull_type) VALUES ($1,$2,$3)', [req.user.id, pool_id || null, 'multi']);
    const newPoints = userResult.rows[0].points - cost + totalDupPts;
    const gpResult = await client.query('SELECT gp FROM users WHERE id=$1', [req.user.id]);
    await client.query('COMMIT');
    res.json({ results, new_points: newPoints, new_gp: gpResult.rows[0].gp });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

// GP交換の条件：200GPを払う。交換するガチャを合計100回以上引いていること（10連は10回と数える）
const EXCHANGE_GP_COST = 200;
const EXCHANGE_PULLS_REQUIRED = 100;

// そのガチャ（pool_id、プールなしは null）を引いた回数
async function poolPullCount(db, userId, poolId) {
  const r = await db.query(
    `SELECT COALESCE(SUM(CASE WHEN pull_type = 'multi' THEN 10 ELSE 1 END), 0)::int AS n
     FROM gacha_pull_logs WHERE user_id = $1 AND pool_id IS NOT DISTINCT FROM $2::int`,
    [userId, poolId]);
  return r.rows[0].n;
}

// 交換できるSS：PUがあればPUだけ、なければそのガチャのSS（プールなしは全SS）
async function exchangeableIconIds(db, poolId) {
  if (!poolId) {
    const r = await db.query("SELECT id FROM gacha_icons WHERE is_active = TRUE AND rarity = 'SS'");
    return r.rows.map(x => x.id);
  }
  const pu = await db.query(
    `SELECT gi.id FROM gacha_pool_pickups gpp JOIN gacha_icons gi ON gi.id = gpp.icon_id
     WHERE gpp.pool_id = $1 AND gi.is_active = TRUE AND gi.rarity = 'SS'`, [poolId]);
  if (pu.rows.length) return pu.rows.map(x => x.id);
  const r = await db.query(
    `SELECT gi.id FROM gacha_pool_icons gpi JOIN gacha_icons gi ON gi.id = gpi.icon_id
     WHERE gpi.pool_id = $1 AND gi.is_active = TRUE AND gi.rarity = 'SS'`, [poolId]);
  return r.rows.map(x => x.id);
}

// GP交換の状態（そのガチャを引いた回数など）
router.get('/exchange-status', authenticateToken, async (req, res) => {
  try {
    const poolId = req.query.pool_id ? parseInt(req.query.pool_id, 10) : null;
    const pulls = await poolPullCount(pool, req.user.id, poolId);
    res.json({ pulls, required: EXCHANGE_PULLS_REQUIRED, cost: EXCHANGE_GP_COST });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// GP交換（200GP → SSアイコン選択）
router.post('/exchange', authenticateToken, async (req, res) => {
  const GP_COST = EXCHANGE_GP_COST;
  const { icon_id } = req.body;
  const poolId = req.body.pool_id ? parseInt(req.body.pool_id, 10) : null;
  if (!icon_id) return res.status(400).json({ error: 'アイコンを選択してください' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const userResult = await client.query('SELECT gp FROM users WHERE id=$1 FOR UPDATE', [req.user.id]);
    if (userResult.rows[0].gp < GP_COST) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `GPが不足しています（必要: ${GP_COST}GP）` });
    }

    if (poolId) {
      const pr = await client.query('SELECT no_gp_exchange FROM gacha_pools WHERE id=$1', [poolId]);
      if (pr.rows[0]?.no_gp_exchange) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'このガチャではGP交換はできません' }); }
    }
    const pulls = await poolPullCount(client, req.user.id, poolId);
    if (pulls < EXCHANGE_PULLS_REQUIRED) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `このガチャをあと${EXCHANGE_PULLS_REQUIRED - pulls}回引くと交換できます` });
    }

    const allowed = await exchangeableIconIds(client, poolId);
    const iconResult = await client.query(
      'SELECT id, name, rarity, image_url FROM gacha_icons WHERE id=$1 AND rarity=$2 AND is_active=TRUE',
      [icon_id, 'SS']
    );
    if (iconResult.rows.length === 0 || !allowed.includes(iconResult.rows[0].id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '対象のSSアイコンが見つかりません' });
    }
    const icon = iconResult.rows[0];

    const ownedResult = await client.query(
      'SELECT 1 FROM user_icons WHERE user_id=$1 AND icon_id=$2',
      [req.user.id, icon_id]
    );
    if (ownedResult.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `「${icon.name}」はすでに所持しています` });
    }

    const settingsResult = await client.query(
      "SELECT key, value FROM settings WHERE key IN ('gacha_dup_ss_pts')"
    );
    const sm = {};
    settingsResult.rows.forEach(r => { sm[r.key] = r.value; });
    const dupMap = { SS: parseInt(sm.gacha_dup_ss_pts || '30'), S: 0, A: 0 };

    await client.query('UPDATE users SET gp=gp-$1 WHERE id=$2', [GP_COST, req.user.id]);
    await client.query('INSERT INTO gp_history (user_id, amount, reason) VALUES ($1,$2,$3)', [req.user.id, -GP_COST, `GP交換（${icon.name}）`]);
    const result = await acquireIcon(client, req.user.id, icon, dupMap);
    const gpResult = await client.query('SELECT gp FROM users WHERE id=$1', [req.user.id]);
    await client.query('COMMIT');
    res.json({ result, new_gp: gpResult.rows[0].gp });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  } finally {
    client.release();
  }
});

// GP移行（過去のガチャ回数分を一度だけ付与）
router.post('/gp-migrate', authenticateToken, async (req, res) => {
  try {
    const userResult = await pool.query('SELECT gp_migrated FROM users WHERE id=$1', [req.user.id]);
    if (userResult.rows[0].gp_migrated) return res.json({ gp_awarded: 0, already_done: true });

    const histResult = await pool.query(
      `SELECT reason, COUNT(*) AS cnt FROM point_history
       WHERE user_id=$1 AND reason IN ('ガチャ（単発）','ガチャ（10連）')
       GROUP BY reason`,
      [req.user.id]
    );
    let gp = 0;
    for (const row of histResult.rows) {
      if (row.reason === 'ガチャ（単発）') gp += parseInt(row.cnt);
      if (row.reason === 'ガチャ（10連）') gp += parseInt(row.cnt) * 10;
    }
    const updated = await pool.query(
      'UPDATE users SET gp=gp+$1, gp_migrated=TRUE WHERE id=$2 RETURNING gp',
      [gp, req.user.id]
    );
    if (gp > 0) {
      await pool.query(
        'INSERT INTO gp_history (user_id, amount, reason) VALUES ($1,$2,$3)',
        [req.user.id, gp, '初回GP移行（過去のガチャ回数分）']
      );
    }
    res.json({ gp_awarded: gp, new_gp: updated.rows[0].gp });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

// アイコン装備
router.post('/equip', authenticateToken, async (req, res) => {
  const { icon_id } = req.body;
  try {
    if (icon_id === null || icon_id === undefined) {
      await pool.query('UPDATE users SET equipped_icon_id=NULL WHERE id=$1', [req.user.id]);
      return res.json({ message: 'アイコンを外しました' });
    }
    const owned = await pool.query(
      'SELECT 1 FROM user_icons WHERE user_id=$1 AND icon_id=$2',
      [req.user.id, icon_id]
    );
    if (owned.rows.length === 0) return res.status(403).json({ error: 'このアイコンは所持していません' });
    await pool.query('UPDATE users SET equipped_icon_id=$1 WHERE id=$2', [icon_id, req.user.id]);
    res.json({ message: 'アイコンを装備しました' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラー' });
  }
});

module.exports = router;
