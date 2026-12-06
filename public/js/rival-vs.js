// 1人のライバルとの対戦（rival-vs.html?id=&season=）
renderNav();
const RV_ID = parseInt(getParam('id'), 10);
const RV_FIRST = 3; // 各回の対戦で最初に見せる数（残りは「もっと見る」）
const RV_TYPES = {
  score_attack: { label: 'スコアタ', color: '#ff6b80' },
  seraph: { label: '遭遇戦', color: '#4fc3f7' },
  score_attack_ex: { label: 'EX', color: '#b46cff' },
};
const CHEV_DOWN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
let rvSeasons = [], rvSeasonKey = null, rvData = null, rvRates = [];

const num = n => Number(n).toLocaleString('ja-JP');
const signed = n => (n > 0 ? '+' : n < 0 ? '-' : '±') + num(Math.abs(n));
const md = d => { const x = new Date(d); return `${x.getMonth() + 1}/${x.getDate()}`; };
// 平均順位：小数1けた（.0 は付けない）
const avgRank = v => (v == null ? '-' : `${String(Math.round(v * 10) / 10)}位`);
// 「#103」「#103 EX」「演習#8」（グラフの下の短い名前）
function shortName(e) {
  const n = (e.name.match(/#\s*(\d+)/) || [])[1];
  if (!n) return e.name.slice(0, 6);
  return e.event_type === 'seraph' ? `演習#${n}` : e.event_type === 'score_attack_ex' ? `#${n} EX` : `#${n}`;
}

// ===== 見出し：左に自分、右に相手、真ん中にシーズンの勝ち負け =====
function headHtml(d) {
  const p = (u, row) => `<div class="vs-p"><a href="/user.html?id=${u.id}"><span class="rank-avatar">${rivalAvatar(u)}</span><b>${escHtml(u.username)}</b></a><span>${rivalRankHtml(row)}</span></div>`;
  const s = d.summary;
  return `<div class="vs-head">
    <span class="vs-bg">VS</span>
    <div class="vs-eyebrow">RIVAL MATCH</div>
    <div class="vs-grid">
      ${p(d.me, rvRates.find(r => r.id === d.me.id))}
      <div class="vs-score"><div class="n"><span class="c-me">${s.w}</span><i>-</i><span class="c-rv">${s.l}</span></div><small>${escHtml(seasonLabel(d.season?.name || ''))}</small></div>
      ${p(d.rival, rvRates.find(r => r.id === d.rival.id))}
    </div>
  </div>`;
}

// ===== シーズンの選択（レートランキングと同じ） =====
function pickHtml() {
  if (rvSeasons.length < 2) return '';
  const cur = rvSeasons.find(s => s.key === rvSeasonKey);
  const byYear = new Map();
  for (const s of rvSeasons) { const y = new Date(s.start).getFullYear(); if (!byYear.has(y)) byYear.set(y, []); byYear.get(y).push(s); }
  return `<div class="rr-pick" id="season-pick">
    <button type="button" class="rr-pick-btn" onclick="event.stopPropagation();this.parentNode.classList.toggle('open')">${cur?.current ? '<i class="dot"></i>' : ''}<span>${escHtml(seasonLabel(cur?.name || ''))}</span>${CHEV_DOWN}</button>
    <div class="rr-pick-menu">${[...byYear].map(([y, list]) => `
      <div class="rr-pick-year">${y}</div>
      ${list.map(s => `<button type="button" class="rr-pick-item ${s.key === rvSeasonKey ? 'active' : ''}" onclick="rvPickSeason('${s.key}')">${s.current ? '<i class="dot"></i>' : ''}${escHtml(seasonLabel(s.name))}<small>${s.current ? t('rate.live') : `${md(s.start)}〜`}</small></button>`).join('')}`).join('')}
    </div>
  </div>`;
}
document.addEventListener('click', e => { const p = document.getElementById('season-pick'); if (p && !p.contains(e.target)) p.classList.remove('open'); });
function rvPickSeason(key) {
  const u = new URL(location.href);
  u.searchParams.set('season', key);
  location.href = u.pathname + u.search;
}

// ===== 総まとめ：自分｜項目｜相手。良いほうに色の点 =====
function sumHtml(d) {
  const s = d.summary, me = s.me, rv = s.rv;
  // better: 1 = 自分が良い、-1 = 相手が良い、0 = 同じ（点なし）
  const row = (a, label, b, better) => `<div class="sum-row"><b class="${better > 0 ? 'win' : better < 0 ? 'lose' : ''}">${a}</b><span>${label}</span><b class="${better < 0 ? 'win' : better > 0 ? 'lose' : ''}">${b}</b></div>`;
  const cmp = (a, b, lowIsGood = false) => (a == null || b == null || a === b ? 0 : (lowIsGood ? a < b : a > b) ? 1 : -1);
  const pct = v => (s.n ? `${Math.round(v / s.n * 100)}%` : '-');
  return `<div class="sum">
    ${row(`${s.w}勝`, '勝ち負け', `${s.l}勝`, cmp(s.w, s.l))}
    ${row(pct(s.w), '勝率', pct(s.l), s.n ? cmp(s.w, s.l) : 0)}
    ${row(`${me.joined}回`, '参加回数', `${rv.joined}回`, cmp(me.joined, rv.joined))}
    ${row(avgRank(me.avg_rank), '平均順位', avgRank(rv.avg_rank), cmp(me.avg_rank, rv.avg_rank, true))}
    ${row(me.best_rank ? `${me.best_rank}位` : '-', '最高順位', rv.best_rank ? `${rv.best_rank}位` : '-', cmp(me.best_rank, rv.best_rank, true))}
    <div class="sum-row"><b>${me.best_attr ? attrBadge(me.best_attr, true) : '-'}</b><span>得意な属性</span><b>${rv.best_attr ? attrBadge(rv.best_attr, true) : '-'}</b></div>
  </div>`;
}

// ===== スコアの推移：2人の換算後のスコアの高さ（数値は出さない）。出ていない回は線を切る =====
function chartHtml(d) {
  const pts = d.chart;
  if (!pts.length) return '<div class="rv-none">このシーズンはまだ終わった回がありません</div>';
  const W = 340, L = 14, R = 330, TOP = 20, BOT = 128;
  const step = pts.length > 1 ? (R - L - 50) / (pts.length - 1) : 0;
  const x = i => (pts.length > 1 ? L + 25 + i * step : (L + R) / 2);
  const y = v => BOT - v * (BOT - TOP);
  const line = (key, color) => {
    let dpath = '', open = false;
    pts.forEach((p, i) => { if (p[key] == null) { open = false; return; } dpath += `${open ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[key]).toFixed(1)} `; open = true; });
    const dots = pts.map((p, i) => (p[key] == null ? '' : `<circle cx="${x(i).toFixed(1)}" cy="${y(p[key]).toFixed(1)}" r="3.5"/>`)).join('');
    return `<path d="${dpath}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" style="filter:drop-shadow(0 0 4px ${color}cc)"/><g fill="${color}">${dots}</g>`;
  };
  const fs = pts.length > 6 ? 8.5 : 9.5;
  return `<div class="chart-card">
    <div class="chart-legend"><span><i style="background:#ff4d65"></i>あなた</span><span><i style="background:#5ee2ff"></i>${escHtml(d.rival.username)}</span></div>
    <svg viewBox="0 0 ${W} 150" width="100%" style="display:block" aria-hidden="true">
      <g stroke="rgba(255,255,255,0.07)">${[TOP, 57, 94, BOT].map(v => `<line x1="${L}" y1="${v}" x2="${R}" y2="${v}"/>`).join('')}</g>
      <g fill="rgba(255,255,255,0.55)" font-size="${fs}" text-anchor="middle">${pts.map((p, i) => `<text x="${x(i).toFixed(1)}" y="145">${escHtml(shortName(p))}</text>`).join('')}</g>
      ${line('rv', '#5ee2ff')}${line('me', '#ff4d65')}
    </svg>
    <p style="margin:4px 4px 2px;font-size:0.68rem;color:var(--text-muted)">スコアアタック・遭遇戦・EXを同じ基準で比べられるように換算した高さです（数値は出しません）</p>
  </div>`;
}

// ===== 各回の対戦：全体と、2人とも出した属性ごと =====
const WL = { w: '勝', l: '負', d: '分' };
function mRow(who, cls, attr, s, lose) {
  return `<div class="m-row${lose ? ' lose' : ''}"><span class="m-who ${cls}">${escHtml(who)}</span>${attrBadge(attr, true)}<span class="m-score">${formatScore(s.score)}</span><span class="m-rank"><b>${s.rank}</b>位 / ${s.n}人</span></div>`;
}
function mDiff(a, b) {
  return `<div class="m-diff"><span>スコアの差 <b>${signed(a.score - b.score)}</b></span><span>順位の差 <b>${Math.abs(a.rank - b.rank)}位</b></span></div>`;
}
function matchHtml(m, name, hidden) {
  const type = RV_TYPES[m.event_type];
  const pairs = m.attrs.map(a => `<div class="m-pair">
      <div class="m-pair-h">${attrBadge(a.attribute, true)}<span class="wl ${a.res}">${WL[a.res]}</span></div>
      ${mRow('あなた', 'c-me', a.attribute, a.me, a.res === 'l')}${mRow(name, 'c-rv', a.attribute, a.rv, a.res === 'w')}${mDiff(a.me, a.rv)}
    </div>`).join('');
  return `<article class="res-card ${m.res}"${hidden ? ' hidden' : ''} style="--rt:${m.res === 'w' ? '#ff4d65' : m.res === 'l' ? '#5ee2ff' : '#888'}">
    <header class="res-card-head"><div class="res-card-info">${type ? `<span class="res-type" style="--et:${type.color}">${type.label}</span>` : ''}<a class="res-name" href="/ranking.html?rival=1&id=${m.event_id}">${escHtml(m.name)}</a></div><span class="wl ${m.res}">${WL[m.res]}</span></header>
    <div class="res-rows">
      <div class="m-sec">全体</div>
      ${mRow('あなた', 'c-me', m.me.attribute, m.me, m.res === 'l')}${mRow(name, 'c-rv', m.rv.attribute, m.rv, m.res === 'w')}${mDiff(m.me, m.rv)}
      ${pairs ? `<div class="m-sec">属性ごと（2人とも出した属性）</div>${pairs}` : ''}
    </div>
  </article>`;
}
function rvMore(btn) {
  document.querySelectorAll('#rv-matches .res-card[hidden]').forEach(c => { c.hidden = false; });
  btn.remove();
}

function render() {
  const d = rvData;
  document.title = `${d.rival.username} との対戦 - HBR`;
  const name = d.rival.username;
  const rest = d.matches.length - RV_FIRST;
  document.getElementById('rv-page').innerHTML = `
    ${headHtml(d)}
    ${pickHtml()}
    <div class="res-head"><span class="res-title">総まとめ</span><span class="res-count">対戦 ${d.summary.n}回</span></div>
    ${sumHtml(d)}
    <div class="res-head"><span class="res-title">スコアの推移</span><span class="res-count">各回のベスト</span></div>
    ${chartHtml(d)}
    <div class="res-head"><span class="res-title">各回の対戦</span><span class="res-count">新しい順</span></div>
    ${d.matches.length ? `<div class="res-list" id="rv-matches">${d.matches.map((m, i) => matchHtml(m, name, i >= RV_FIRST)).join('')}</div>
      ${rest > 0 ? `<button class="btn btn-secondary more" type="button" onclick="rvMore(this)">もっと見る（残り${rest}回）</button>` : ''}`
      : '<div class="rv-none">このシーズンはまだ2人とも出た回がありません</div>'}
    <div class="res-head"><span class="res-title">通算</span><span class="res-count">全シーズン</span></div>
    <div class="all">
      <div><b><span class="c-me">${d.total.w}</span> - <span class="c-rv">${d.total.l}</span></b><span>通算の勝ち負け</span></div>
      <div><b>${d.total.n}</b><span>対戦した回</span></div>
      <div><b class="c-me">${d.total.streak}</b><span>最長の連勝</span></div>
    </div>
    ${d.is_rival
      ? '<button class="rv-remove" type="button" onclick="rvRemove()">ライバルから外す</button>'
      : `<button class="btn btn-primary rv-add-here" type="button" onclick="rvAddThis(this)">${RV_PLUS}ライバルに登録</button>`}`;
}

async function rvRemove() {
  if (!confirm(`${rvData.rival.username} さんをライバルから外しますか？`)) return;
  try {
    await apiFetch(`/rivals/${RV_ID}`, { method: 'DELETE' });
    location.href = '/rate-ranking.html?rival=1';
  } catch (err) { showToast(err.message, 'error'); }
}
async function rvAddThis(btn) {
  btn.disabled = true;
  try {
    await apiFetch('/rivals', { method: 'POST', body: JSON.stringify({ user_id: RV_ID }) });
    rvData.is_rival = true;
    render();
    showToast('ライバルに登録しました');
  } catch (err) { btn.disabled = false; showToast(err.message, 'error'); }
}

(async () => {
  if (rivalNeedLogin()) return;
  if (!Number.isFinite(RV_ID)) { location.href = '/rate-ranking.html?rival=1'; return; }
  const page = document.getElementById('rv-page');
  try {
    rvSeasons = await apiFetch('/users/seasons').catch(() => []);
    const want = getParam('season');
    const cur = rvSeasons.find(s => s.key === want) || rvSeasons.find(s => s.current) || rvSeasons[0];
    rvSeasonKey = cur?.key || null;
    document.getElementById('rv-back').href = `/rate-ranking.html?rival=1${rvSeasonKey ? `&season=${encodeURIComponent(rvSeasonKey)}` : ''}`;
    const q = rvSeasonKey ? `?season=${encodeURIComponent(rvSeasonKey)}` : '';
    const [d, rates] = await Promise.all([
      apiFetch(`/rivals/${RV_ID}/vs${q}`),
      apiFetch(`/users/rate-ranking?rivals=1${cur && !cur.current ? `&season=${encodeURIComponent(cur.key)}` : ''}`).catch(() => []),
    ]);
    rvData = d; rvRates = rates || [];
    render();
  } catch (err) {
    page.innerHTML = `<div class="alert alert-error">${escHtml(err.message)}</div>`;
  }
})();
