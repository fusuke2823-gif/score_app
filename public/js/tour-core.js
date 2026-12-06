// 画面の案内（チュートリアル）の共通の部品
//   tourCard(html)：画面の真ん中にカードを出す（tourCloseCard で閉じる）
//   tourSpot(steps, { onEnd })：画面を暗くして、押してほしい所だけ明るく抜き、近くに説明を出す
//     step = { el: セレクタ, title, text（i18n のキー）, done: () => 済んだか（あれば操作で次へ、なければ「次へ」ボタン）,
//              fit: 'children'（中の要素だけを囲む。横に広い入れ物の中身だけ明るくしたいとき） }
//     最後まで進むか「スキップ」で onEnd(true)。暗い所は押せない。「次へ」で進む段階は、明るい所も押せない（見るだけ）
const TOUR_CSS = `
.tour-spot { position:fixed; z-index:9000; border-radius:12px; pointer-events:none; box-shadow:0 0 0 9999px rgba(4,3,12,0.74); transition:left .3s, top .3s, width .3s, height .3s; }
.tour-spot::after { content:""; position:absolute; inset:-4px; border-radius:inherit; border:2px solid #ff4d65; box-shadow:0 0 18px rgba(255,77,101,0.7); animation:tourPulse 1.6s ease-in-out infinite; }
@keyframes tourPulse { 50% { inset:-8px; opacity:.55; } }
.tour-block { position:fixed; z-index:8999; }
.tour-tip { position:fixed; z-index:9001; left:16px; right:16px; max-width:420px; margin:0 auto; padding:12px 14px; border-radius:14px; background:linear-gradient(160deg,#241a33,#141024); border:1px solid rgba(255,77,101,0.5); box-shadow:0 12px 40px rgba(0,0,0,0.6); color:#fff; transition:top .3s; }
.tour-tip::before { content:""; position:absolute; left:var(--ax,50%); width:14px; height:14px; background:#1f1730; border:1px solid rgba(255,77,101,0.5); transform:translateX(-50%) rotate(45deg); }
.tour-tip.below::before { top:-8px; border-right:none; border-bottom:none; }
.tour-tip.above::before { bottom:-8px; border-left:none; border-top:none; background:#151026; }
.tour-head { display:flex; align-items:center; justify-content:space-between; margin-bottom:4px; }
.tour-step { font-family:"Orbitron",sans-serif; font-weight:800; font-size:0.66rem; letter-spacing:0.16em; color:#ff8a9b; }
.tour-skip { font-size:0.74rem; color:var(--text-muted); background:none; border:none; padding:4px 6px; cursor:pointer; }
.tour-title { font-weight:900; font-size:1rem; margin-bottom:3px; }
.tour-text { font-size:0.82rem; color:#d8d6ea; line-height:1.6; }
.tour-dots { display:flex; gap:5px; margin-top:8px; }
.tour-dots i { width:6px; height:6px; border-radius:50%; background:rgba(255,255,255,0.2); }
.tour-dots i.on { background:#ff4d65; width:16px; border-radius:3px; }
.tour-card-bg { position:fixed; inset:0; z-index:9000; background:rgba(4,3,12,0.78); display:flex; align-items:center; justify-content:center; padding:16px; }
.tour-card { width:100%; max-width:400px; padding:20px 18px 16px; border-radius:16px; background:linear-gradient(160deg,#241a33,#120e22); border:1px solid rgba(255,77,101,0.45); text-align:center; color:#fff; }
.tour-card .k { font-family:"Orbitron",sans-serif; font-weight:800; font-size:0.66rem; letter-spacing:0.22em; color:#ff8a9b; margin-bottom:6px; }
.tour-card h3 { margin:0 0 6px; font-size:1.12rem; }
.tour-card p { margin:0 0 14px; font-size:0.84rem; color:#d8d6ea; line-height:1.7; }
.tour-card .btns { display:flex; flex-direction:column; gap:8px; }
.tour-shot { margin:4px auto 12px; width:100%; max-width:320px; border-radius:10px; overflow:hidden; border:1px solid rgba(255,255,255,0.15); line-height:0; }
.tour-shot img { width:100%; height:auto; display:block; }
.tour-dl { display:inline-block; margin-bottom:12px; padding:5px 12px; border-radius:99px; background:rgba(255,77,101,0.14); border:1px solid rgba(255,77,101,0.45); font-size:0.8rem; font-weight:bold; }
@media (prefers-reduced-motion: reduce) { .tour-spot, .tour-tip { transition:none; } .tour-spot::after { animation:none; } }
.tour-attrs { display:flex; justify-content:center; gap:6px; margin:2px 0 12px; }
.tour-next { margin-top:10px; display:flex; justify-content:flex-end; }
.tour-next .btn { padding:6px 16px; font-size:0.84rem; }
`;

function tourInjectCss() {
  if (document.getElementById('tour-css')) return;
  const st = document.createElement('style');
  st.id = 'tour-css';
  st.textContent = TOUR_CSS;
  document.head.appendChild(st);
}

function tourCard(html) {
  tourInjectCss();
  document.querySelectorAll('.tour-card-bg').forEach(e => e.remove());
  const bg = document.createElement('div');
  bg.className = 'tour-card-bg';
  bg.innerHTML = `<div class="tour-card" role="dialog" aria-modal="true">${html}</div>`;
  document.body.appendChild(bg);
  lockBodyScroll();
  return bg;
}
function tourCloseCard() {
  if (!document.querySelector('.tour-card-bg')) return;
  document.querySelectorAll('.tour-card-bg').forEach(e => e.remove());
  unlockBodyScroll();
}

let _tour = null; // 進めている案内

function tourSpot(steps, { onEnd } = {}) {
  tourInjectCss();
  tourSpotEnd(false);
  const spot = document.createElement('div');
  spot.className = 'tour-spot';
  const blocks = [0, 1, 2, 3].map(() => { const b = document.createElement('div'); b.className = 'tour-block'; return b; });
  const tip = document.createElement('div');
  tip.className = 'tour-tip';
  document.body.append(...blocks, spot, tip);
  _tour = { i: -1, steps, spot, tip, blocks, raf: 0, onEnd };
  tourSpotNext();
  // 位置合わせと「済んだら次へ」を毎フレーム見る（スクロール・キーボード・画像の読み込みで位置が変わるため）
  const loop = () => {
    if (!_tour) return;
    const s = _tour.steps[_tour.i];
    if (s && s.done && s.done()) tourSpotNext();
    else tourSpotPlace();
    if (_tour) _tour.raf = requestAnimationFrame(loop);
  };
  _tour.raf = requestAnimationFrame(loop);
}

function tourSpotNext() {
  const tr = _tour;
  let i = tr.i + 1;
  // すでに済んでいる段階・見つからない（見えていない）段階は飛ばす
  const shown = sel => { const el = document.querySelector(sel); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  while (i < tr.steps.length && ((tr.steps[i].done && tr.steps[i].done() && i < tr.steps.length - 1) || !shown(tr.steps[i].el))) i++;
  if (i >= tr.steps.length) return tourSpotEnd(true);
  tr.i = i;
  const s = tr.steps[i];
  // 操作で進む段階だけ明るい所を押せる。「次へ」で進む段階は押しても画面が変わらないようにふさぐ
  tr.spot.style.pointerEvents = s.done ? 'none' : 'auto';
  document.querySelector(s.el).scrollIntoView({ block: 'center', behavior: 'smooth' });
  const last = i === tr.steps.length - 1;
  tr.tip.innerHTML = `
    <div class="tour-head"><span class="tour-step">${tr.steps.length > 1 ? `STEP ${i + 1} / ${tr.steps.length}` : 'NEW'}</span><button type="button" class="tour-skip">${t('tour.skip')}</button></div>
    <div class="tour-title">${t(s.title)}</div><div class="tour-text">${t(s.text)}</div>
    ${tr.steps.length > 1 ? `<div class="tour-dots">${tr.steps.map((_, k) => `<i class="${k === i ? 'on' : ''}"></i>`).join('')}</div>` : ''}
    ${s.done ? '' : `<div class="tour-next"><button type="button" class="btn btn-primary">${t(last ? 'tour.finish' : 'tour.next')}</button></div>`}`;
  tr.tip.querySelector('.tour-skip').onclick = () => tourSpotEnd(true);
  const nb = tr.tip.querySelector('.tour-next .btn');
  if (nb) nb.onclick = () => (last ? tourSpotEnd(true) : tourSpotNext());
  tourSpotPlace();
}

// 明るく抜く場所・吹き出し・押せなくする四方の板を、対象の今の位置に合わせる
function tourSpotPlace() {
  const tr = _tour;
  const step = tr.steps[tr.i];
  const el = document.querySelector(step.el);
  if (!el) return;
  let r = el.getBoundingClientRect();
  if (step.fit === 'children' && el.children.length) {
    const rs = [...el.children].map(c => c.getBoundingClientRect()).filter(c => c.width && c.height);
    if (rs.length) {
      const l = Math.min(...rs.map(c => c.left)), tp = Math.min(...rs.map(c => c.top));
      r = { left: l, top: tp, width: Math.max(...rs.map(c => c.right)) - l, height: Math.max(...rs.map(c => c.bottom)) - tp };
    }
  }
  const pad = 6;
  const x = r.left - pad, y = r.top - pad, w = r.width + pad * 2, h = r.height + pad * 2;
  Object.assign(tr.spot.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' });
  const [top, bottom, left, right] = tr.blocks;
  Object.assign(top.style, { left: 0, top: 0, width: '100vw', height: Math.max(0, y) + 'px' });
  Object.assign(bottom.style, { left: 0, top: y + h + 'px', width: '100vw', height: Math.max(0, innerHeight - y - h) + 'px' });
  Object.assign(left.style, { left: 0, top: y + 'px', width: Math.max(0, x) + 'px', height: h + 'px' });
  Object.assign(right.style, { left: x + w + 'px', top: y + 'px', width: Math.max(0, innerWidth - x - w) + 'px', height: h + 'px' });
  const th = tr.tip.offsetHeight;
  const below = y + h + 14 + th < innerHeight - 8 || y - 14 - th < 8;
  tr.tip.classList.toggle('below', below);
  tr.tip.classList.toggle('above', !below);
  tr.tip.style.top = (below ? y + h + 14 : y - 14 - th) + 'px';
  const tl = tr.tip.getBoundingClientRect().left;
  tr.tip.style.setProperty('--ax', Math.min(Math.max(x + w / 2 - tl, 24), tr.tip.offsetWidth - 24) + 'px');
}

// 案内を閉じる。done：最後まで進んだ・スキップした
function tourSpotEnd(done) {
  if (!_tour) return;
  const tr = _tour;
  _tour = null;
  cancelAnimationFrame(tr.raf);
  [tr.spot, tr.tip, ...tr.blocks].forEach(e => e.remove());
  if (tr.onEnd) tr.onEnd(done);
}

// 案内を見終えたことをサーバーに記録する（もう出さない）
function tourMarkDone(name) {
  return apiFetch('/auth/me/tour-done', { method: 'POST', body: JSON.stringify({ tour: name }) }).catch(() => {});
}
