// ミッション：達成したかはスコアなどから毎回求め、受け取ったものだけを mission_claims に残す。
// 一覧は { event, monthly, season, total }。ひとつずつ { key, name, cur, max, done, rw, ended }（wait: 締めるまで受け取れない）
//
// イベント（恒常）：受付が始まった回ごとに「投稿する・2属性・3属性」。報酬はポイント。
//   ・受け取ったら一覧から消える
//   ・受付が終わった回は、達成していないものは消える（達成して受け取っていないものは受け取るまで残る）
//   ・投稿は承認されたスコアだけを数える（承認待ち・却下は数えない）
// その回だけのミッションは EVENT_EXTRA に足す（通常と EX を合わせて1つ）。
// SPイベントは「投稿する・2属性・3属性」のかわりに「参加する」（報酬は SP。属性はない）。
// 最終配布の「参加ボーナス」をここに移した（スコアアタック#107 から）。それより前の回は最終配布で渡し済みなので出さない。
const EVENT_MISSIONS_FROM = '2026-12-11T00:00:00Z';
const { SP_JOIN, addSp } = require('./sp');
const EVENT_STEPS = [
  { n: 1, pt: 200, label: 'スコアを投稿する' },
  { n: 2, pt: 150, label: '2属性スコアを投稿する' },
  { n: 3, pt: 150, label: '3属性スコアを投稿する' },
];
// その回だけのミッション。通常と EX を合わせて1つ（name の回と「name EX」の回のどちらかに、属性のどれかで承認されたスコアがあれば達成）。報酬はポイント
const EVENT_EXTRA = [
  { name: 'スコアアタック#107', tag: 'ice_thunder', attrs: ['氷', '雷'], pt: 100, label: '氷または雷属性でスコアを投稿する' },
  { name: 'スコアアタック#107', tag: 'light_none', attrs: ['光', '無'], pt: 100, label: '光または無属性でスコアを投稿する' },
];

// 自分のイベントのミッション（受け取ったものは除く）
async function eventMissions(db, userId) {
  const evs = (await db.query(
    `SELECT id, name, event_type, submission_end FROM events
     WHERE is_active = TRUE AND submission_start >= $1 AND submission_start <= NOW()
     ORDER BY submission_start, id`, [EVENT_MISSIONS_FROM])).rows;
  if (!evs.length) return [];
  const ids = evs.map(e => e.id);
  const [cnt, got] = await Promise.all([
    db.query(`SELECT event_id, array_agg(DISTINCT attribute) AS attrs FROM scores
              WHERE user_id = $1 AND event_id = ANY($2) AND approved_score IS NOT NULL GROUP BY event_id`, [userId, ids]),
    db.query(`SELECT mission_key FROM mission_claims WHERE user_id = $1 AND mission_key LIKE 'ev%:%'`, [userId]),
  ]);
  const attrsOf = Object.fromEntries(cnt.rows.map(r => [r.event_id, r.attrs || []]));
  const claimed = new Set(got.rows.map(r => r.mission_key));
  const now = Date.now();
  const out = [];
  const extra = [];
  for (const e of evs) {
    const open = !e.submission_end || new Date(e.submission_end).getTime() >= now;
    const n = (attrsOf[e.id] || []).length;
    if (e.event_type === 'sp') {
      const key = `evsp:${e.id}`;
      if (claimed.has(key) || (!open && !n)) continue;
      out.push({ key, name: `SPイベント「${e.name}」に参加する`, cur: n ? 1 : 0, max: 1, done: n > 0, rw: { sp: SP_JOIN }, ended: !open });
      continue;
    }
    for (const s of EVENT_STEPS) {
      const key = `ev:${e.id}:${s.n}`;
      if (claimed.has(key)) continue;
      const done = n >= s.n;
      if (!open && !done) continue;
      out.push({ key, name: `「${e.name}」で${s.label}`, cur: Math.min(n, s.n), max: s.n, done, rw: { pt: s.pt }, ended: !open });
    }
  }
  // その回だけのもの（通常と EX のどちらかの受付が続いていれば出す。キーは通常の回の id。一覧では上に出す）
  for (const x of EVENT_EXTRA) {
    const evx = evs.filter(e => e.name === x.name || e.name === `${x.name} EX`);
    const base = evx.find(e => e.name === x.name) || evx[0];
    if (!base) continue;
    const key = `evx:${base.id}:${x.tag}`;
    if (claimed.has(key)) continue;
    const open = evx.some(e => !e.submission_end || new Date(e.submission_end).getTime() >= now);
    const done = evx.some(e => (attrsOf[e.id] || []).some(a => x.attrs.includes(a)));
    if (!open && !done) continue;
    extra.push({ key, name: `「${x.name}」（通常・EX）で${x.label}`, cur: done ? 1 : 0, max: 1, done, rw: { pt: x.pt }, ended: !open, limited: true });
  }
  // その回だけのものを上に
  return [...extra, ...out];
}

// マンスリー：討伐ガチャの今の敵を討伐する。報酬はその敵の限定アイコン（以前はガチャ画面で倒したときに渡していた）
//   ・今の敵は、倒していなくても出す（0/1）
//   ・敵が替わったら、倒していないものは消える。倒して受け取っていないものは受け取るまで残る
//   ・アイコンをもう持っている（ミッションより前に倒した）ものは出さない
async function bossMissions(db, userId) {
  const r = await db.query(
    `WITH cur AS (SELECT id FROM special_gacha_enemies WHERE is_active = TRUE ORDER BY id DESC LIMIT 1)
     SELECT e.id, e.name, e.ssr_icon_id, gi.name AS icon_name, gi.image_url AS icon_url,
            p.defeated_at IS NOT NULL AS done, e.id = (SELECT id FROM cur) AS current
     FROM special_gacha_enemies e
     JOIN gacha_icons gi ON gi.id = e.ssr_icon_id
     LEFT JOIN user_special_gacha_progress p ON p.enemy_id = e.id AND p.user_id = $1
     WHERE (e.id = (SELECT id FROM cur) OR p.defeated_at IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM user_icons ui WHERE ui.user_id = $1 AND ui.icon_id = e.ssr_icon_id)
       AND NOT EXISTS (SELECT 1 FROM mission_claims mc WHERE mc.user_id = $1 AND mc.mission_key = 'boss:' || e.id)
     ORDER BY e.id`, [userId]);
  return r.rows.map(e => ({
    key: `boss:${e.id}`, name: `討伐ガチャで「${e.name}」を討伐する`, cur: e.done ? 1 : 0, max: 1, done: e.done,
    rw: { item: 'icon', name: e.icon_name, image_url: e.icon_url, icon_id: e.ssr_icon_id }, ended: !e.current,
  }));
}

// シーズン：2026冬から。今のシーズンと、締めたシーズンの受け取っていないもの
//   ・6回参加する 500pt（参加は最終配布が済んだ回で数える。レートの計算と同じ）
//   ・すべての回に参加する 1000pt（回の数はシーズンが終わるまで決まらないので、締めてから受け取れる）
//   ・最終ランクの報酬（以前は締めたときに自動で渡していた。額と LEGEND の称号は締めたときに season_states に記録してある）
//     シーズン中は「○○で終える」をランクごとにすべて「シーズン後」として出す（今のランクの行はバーが埋まる）。締めたら終えたランクの1つだけが受け取れる
//   ・シーズンが終わったら、達成していないものは消える
const SEASON_PARTICIPATE = { n: 6, pt: 500 };
const SEASON_ALL_PT = 1000;
async function seasonMissions(db, userId) {
  const S = require('./seasons');
  const list = S.seasonsUntil(new Date()).filter(s => s.key >= S.SEASON_MISSIONS_FROM);
  if (!list.length) return [];
  const live = await S.liveSeasonKey(db);
  const keys = list.map(s => s.key);
  const [doneR, stR, gotR] = await Promise.all([
    db.query('SELECT season_key FROM seasons_done WHERE season_key = ANY($1)', [keys]),
    db.query('SELECT season_key, events, final_rank, reward_points, reward_title FROM season_states WHERE user_id = $1 AND season_key = ANY($2)', [userId, keys]),
    db.query(`SELECT mission_key FROM mission_claims WHERE user_id = $1 AND mission_key LIKE 'season:%'`, [userId]),
  ]);
  const finished = new Set(doneR.rows.map(r => r.season_key));
  const stOf = Object.fromEntries(stR.rows.map(r => [r.season_key, r]));
  const claimed = new Set(gotR.rows.map(r => r.mission_key));
  const out = [];
  for (const s of list) {
    const fin = finished.has(s.key), current = s.key === live;
    if (!fin && !current) continue;
    // このシーズンの回の数（最終配布が済んだもの。締めたあとはシーズンの全部の回）
    const total = (await db.query(
      `SELECT COUNT(*)::int AS n FROM events WHERE is_active = TRUE AND points_distributed_external = TRUE
         AND event_type IN ('score_attack', 'seraph', 'score_attack_ex')
         AND COALESCE(submission_start, submission_end) >= $1 AND COALESCE(submission_start, submission_end) < $2`, [s.start, s.end])).rows[0].n;
    const st = stOf[s.key] || {};
    const n = st.events || 0;
    const push = (key, m) => { if (!claimed.has(key) && (m.done || !fin)) out.push({ key, ...m, ended: fin }); };
    push(`season:${s.key}:p${SEASON_PARTICIPATE.n}`, { name: `「${s.name}」で${SEASON_PARTICIPATE.n}回参加する`, cur: Math.min(n, SEASON_PARTICIPATE.n), max: SEASON_PARTICIPATE.n,
      done: n >= SEASON_PARTICIPATE.n, rw: { pt: SEASON_PARTICIPATE.pt } });
    push(`season:${s.key}:all`, { name: `「${s.name}」のすべての回に参加する`, cur: Math.min(n, total), max: Math.max(total, 1),
      done: fin && total > 0 && n >= total, wait: !fin, rw: { pt: SEASON_ALL_PT } });
    const rankLabel = r => r === 'Legend' ? 'LEGEND' : r;
    if (fin && st.reward_points > 0) {
      push(`season:${s.key}:rank`, { name: `「${s.name}」を${rankLabel(st.final_rank)}で終える（最終ランクの報酬）`, cur: 1, max: 1, done: true,
        rw: { pt: st.reward_points, ...(st.reward_title ? { title: st.reward_title } : {}) } });
    } else if (!fin) {
      const now = n > 0 ? st.final_rank : null;
      for (const r of ['C', 'B', 'A', 'S', 'X', 'Ex', 'Legend']) {
        push(`season:${s.key}:rank:${r}`, { name: `「${s.name}」を${rankLabel(r)}で終える`, cur: r === now ? 1 : 0, max: 1,
          done: false, wait: true, rw: { pt: S.SEASON_REWARD_POINTS[r], ...(r === 'Legend' ? { title: 'LEGEND' } : {}) } });
      }
    }
  }
  return out;
}

// 累計：数字が大きくなっていくもの。達成して受け取っていない段階はすべて、まだの段階は次の1つだけ出す
//   ・ライバルを○人登録する（今登録している人数で数える。解除して登録し直しても、同じ段階は1回だけ）
//   ・累計ログイン○日（デイリーバトルを受け取った日数 users.total_login_days）。7日、25日、そのあとは25日ごとにずっと
//   ・初めてスコアを投稿する（新規登録ボーナス。承認されたスコアで数える。キーは「ランクボードに登録する」だったころの total:reg のまま。
//     以前は登録したときに渡していた。それより前からいる人は受け取り済みにしてある：db/init.js）
//   ・アイコンガチャを○回引く（10連は10回。gacha_pull_logs）。報酬は称号で、段階と名前は GACHA_TITLES に足していく
const REGISTER_PT = 300;
const RIVAL_STEPS = [1, 2, 3, 4, 5];
const RIVAL_PT = 50;
const LOGIN_PT = 50;
const loginSteps = upTo => { const s = [7]; for (let d = 25; d <= upTo; d += 25) s.push(d); return s; };
// 段階と称号の名前（足すときはここに1行）
const GACHA_TITLES = { 2000: '10天井分回した', 5000: '本物のガチャで引けたなら', 10000: '管理者テスト並みにガチャ引いてる' };
const GACHA_STEPS = Object.keys(GACHA_TITLES).map(Number).sort((a, b) => a - b);
const gachaTitle = n => GACHA_TITLES[n];
async function totalMissions(db, userId) {
  const [u, rv, gc, gotR, firstR] = await Promise.all([
    db.query('SELECT total_login_days FROM users WHERE id = $1', [userId]),
    db.query('SELECT COUNT(*)::int AS n FROM rivals WHERE user_id = $1', [userId]),
    db.query(`SELECT COALESCE(SUM(CASE WHEN pull_type = 'multi' THEN 10 ELSE 1 END), 0)::int AS n FROM gacha_pull_logs WHERE user_id = $1`, [userId]),
    db.query(`SELECT mission_key FROM mission_claims WHERE user_id = $1 AND mission_key LIKE 'total:%'`, [userId]),
    db.query('SELECT EXISTS (SELECT 1 FROM scores WHERE user_id = $1 AND approved_score IS NOT NULL) AS ok', [userId]),
  ]);
  const claimed = new Set(gotR.rows.map(r => r.mission_key));
  const out = [];
  if (!claimed.has('total:reg')) { const ok = firstR.rows[0].ok; out.push({ key: 'total:reg', name: '初めてスコアを投稿する', cur: ok ? 1 : 0, max: 1, done: ok, rw: { pt: REGISTER_PT } }); }
  // 段階のあるもの：達成したものはすべて、まだのものは次の1つだけ
  const series = (kind, steps, n, name, rw) => {
    for (const s of steps) {
      const key = `total:${kind}:${s}`;
      if (claimed.has(key)) continue;
      out.push({ key, name: name(s), cur: Math.min(n, s), max: s, done: n >= s, rw: rw(s) });
      if (n < s) break;
    }
  };
  const login = u.rows[0]?.total_login_days || 0;
  series('rival', RIVAL_STEPS, rv.rows[0].n, s => `ライバルを${s}人登録する`, () => ({ pt: RIVAL_PT }));
  series('login', loginSteps(login + 25), login, s => `累計ログイン${s}日`, () => ({ pt: LOGIN_PT }));
  series('gacha', GACHA_STEPS, gc.rows[0].n, s => `アイコンガチャを${s.toLocaleString('ja-JP')}回引く`,
    s => ({ item: 'title', name: gachaTitle(s), title: gachaTitle(s), title_desc: `アイコンガチャを${s.toLocaleString('ja-JP')}回引いた` }));
  return out;
}

async function listMissions(db, userId) {
  const [event, monthly, season, total] = await Promise.all([eventMissions(db, userId), bossMissions(db, userId), seasonMissions(db, userId), totalMissions(db, userId)]);
  return { event, monthly, season, total };
}

// 受け取る（keys を渡せばそれだけ、なければ受け取れるものすべて）。同じものを二度受け取らないよう users の行を押さえて行う
async function claimMissions(client, userId, keys = null) {
  await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
  const all = Object.values(await listMissions(client, userId)).flat();
  const want = all.filter(m => m.done && (!keys || keys.includes(m.key)));
  let points = 0, sp = 0;
  const items = [];
  const claimed = [];
  for (const m of want) {
    const pt = m.rw.pt || 0;
    const ins = await client.query(
      'INSERT INTO mission_claims (user_id, mission_key, points) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING mission_key',
      [userId, m.key, pt]);
    if (!ins.rows.length) continue;
    if (pt) {
      await client.query('UPDATE users SET points = points + $1 WHERE id = $2', [pt, userId]);
      await client.query('INSERT INTO point_history (user_id, amount, reason) VALUES ($1, $2, $3)', [userId, pt, `ミッション ${m.name}`]);
    }
    if (m.rw.sp) { await addSp(client, userId, m.rw.sp, `ミッション ${m.name}`); sp += m.rw.sp; }
    if (m.rw.icon_id) {
      await client.query('INSERT INTO user_icons (user_id, icon_id) VALUES ($1, $2) ON CONFLICT (user_id, icon_id) DO NOTHING', [userId, m.rw.icon_id]);
      items.push({ item: 'icon', name: m.rw.name, image_url: m.rw.image_url });
    }
    if (m.rw.title) {
      // 称号がまだなければ作る（ガチャの回数の称号など。LEGEND の称号はシーズンを締めたときに作ってある）
      const t = (await client.query("SELECT id FROM titles WHERE name = $1 AND scope = 'external'", [m.rw.title])).rows[0]
        || (await client.query("INSERT INTO titles (name, description, point_cost, is_active, scope) VALUES ($1, $2, NULL, TRUE, 'external') RETURNING id", [m.rw.title, m.rw.title_desc || m.name])).rows[0];
      if (t) await client.query('INSERT INTO user_titles (user_id, title_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [userId, t.id]);
      items.push({ item: 'title', name: m.rw.title });
    }
    points += pt;
    claimed.push(m.key);
  }
  return { claimed, points, sp, items };
}

module.exports = { EVENT_MISSIONS_FROM, EVENT_STEPS, listMissions, claimMissions };
