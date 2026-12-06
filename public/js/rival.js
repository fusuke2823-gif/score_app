// ライバル：画面の上の見出し（イベント / シーズン）と、ライバルを探して追加するシート
//   ranking.html?rival=1（イベント）・rate-ranking.html?rival=1（シーズン）・rival-vs.html・user.html で使う
const RIVAL_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7.5" cy="8" r="3"/><circle cx="16.5" cy="8" r="3"/><path d="M2.5 19c0-3 2.2-5 5-5 1.3 0 2.4.4 3.2 1.1M21.5 19c0-3-2.2-5-5-5-1.3 0-2.4.4-3.2 1.1"/><path d="M12 13.2l-1.3 2.6h2.6L12 18.4" stroke-width="1.4"/></svg>';
const RV_PLUS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
const RV_LIST = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1" fill="currentColor"/><circle cx="4.5" cy="12" r="1" fill="currentColor"/><circle cx="4.5" cy="18" r="1" fill="currentColor"/></svg>';
const RV_CHEV = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';

let _rivals = null; // { max, list }
async function loadRivals(force = false) {
  if (!_rivals || force) _rivals = await apiFetch('/rivals');
  return _rivals;
}

// 見られるのはログインしている人だけ
function rivalNeedLogin() {
  if (getUser()) return false;
  location.href = `/login.html?redirect=${encodeURIComponent(location.pathname + location.search)}`;
  return true;
}

// 見出し：← トップ、「ライバル」、イベント / シーズン、人数と追加ボタン
function rivalTopHtml(tab) {
  const r = _rivals || { max: 5, list: [] };
  const left = r.max - r.list.length;
  return `
    <a class="back-link" href="/index.html">← トップ</a>
    <h2 class="page-title rv-title">ライバル</h2>
    <div class="rv-bar">
      <div class="rv-seg">
        <a href="/ranking.html?rival=1" class="${tab === 'now' ? 'active' : ''}">イベント</a>
        <a href="/rate-ranking.html?rival=1" class="${tab === 'season' ? 'active' : ''}">シーズン</a>
      </div>
      <button type="button" class="rv-add-btn rv-list-btn" onclick="openRivalList()">${RV_LIST}一覧<small>${r.list.length}/${r.max}</small></button>
      ${left > 0 ? `<button type="button" class="rv-add-btn" onclick="openRivalAdd()">${RV_PLUS}追加</button>` : ''}
    </div>`;
}

// まだライバルがいないときの案内
function rivalEmptyHtml() {
  return `<div class="empty-state rv-empty">
    <div class="empty-state-icon">${RIVAL_ICON}</div>
    <p>気になる人をライバルに登録すると、<br>毎回のスコアやシーズンの勝ち負けを比べられます。<br><small>最大5人・相手には知られません</small></p>
    <button type="button" class="btn btn-primary" onclick="openRivalAdd()">${RV_PLUS}ライバルを探す</button>
  </div>`;
}

// ライバルの画面を見た（トップのボタンの赤い印を消す）
function rivalMarkSeen() {
  apiFetch('/rivals/seen', { method: 'POST' }).catch(() => {});
}

// ===== ライバルを探して追加するシート =====
function openRivalAdd() {
  let m = document.getElementById('rv-add');
  if (!m) {
    m = document.createElement('div');
    m.id = 'rv-add';
    m.className = 'fl-modal';
    m.hidden = true;
    m.onclick = e => { if (e.target === m) closeRivalAdd(); };
    m.innerHTML = `
      <div class="fl-box">
        <div class="fl-head">${RIVAL_ICON}ライバルを追加<button type="button" class="fl-x" onclick="closeRivalAdd()" aria-label="閉じる"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
        <div class="fl-body">
          <p class="rv-add-note" id="rv-add-note"></p>
          <input type="search" id="rv-add-q" class="form-input" placeholder="名前で探す" autocomplete="off">
          <div id="rv-add-list" class="rv-add-list"></div>
        </div>
      </div>`;
    document.body.appendChild(m);
    if (typeof initSheetSwipe === 'function') initSheetSwipe(m);
    let timer = null;
    m.querySelector('#rv-add-q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(rivalSearch, 250); });
  }
  m.hidden = false;
  lockBodyScroll();
  rivalAddNote();
  document.getElementById('rv-add-list').innerHTML = '';
  const q = document.getElementById('rv-add-q');
  q.value = '';
  setTimeout(() => q.focus(), 50);
}
function closeRivalAdd() {
  const m = document.getElementById('rv-add');
  if (!m || m.hidden) return;
  m.hidden = true;
  unlockBodyScroll();
}
function rivalAddNote() {
  const r = _rivals || { max: 5, list: [] };
  document.getElementById('rv-add-note').textContent = `あと${r.max - r.list.length}人まで登録できます（相手には知られません）`;
}
async function rivalSearch() {
  const q = document.getElementById('rv-add-q').value.trim();
  const el = document.getElementById('rv-add-list');
  if (!q) { el.innerHTML = ''; return; }
  try {
    const list = await apiFetch(`/rivals/search?q=${encodeURIComponent(q)}`);
    const full = _rivals && _rivals.list.length >= _rivals.max;
    el.innerHTML = list.length ? list.map(u => `
      <div class="rv-add-item">
        <span class="rank-avatar">${rivalAvatar(u)}</span>
        <b>${escHtml(u.username)}</b>
        ${u.is_rival ? '<span class="rv-add-on">登録済み</span>'
          : `<button type="button" class="btn btn-sm btn-primary" ${full ? 'disabled' : ''} onclick="rivalAdd(${u.id}, this)">追加</button>`}
      </div>`).join('') : '<p class="rv-add-none">見つかりませんでした</p>';
  } catch (err) {
    el.innerHTML = `<div class="alert alert-error">${escHtml(err.message)}</div>`;
  }
}
async function rivalAdd(id, btn) {
  btn.disabled = true;
  try {
    await apiFetch('/rivals', { method: 'POST', body: JSON.stringify({ user_id: id }) });
    await loadRivals(true);
    btn.outerHTML = '<span class="rv-add-on">登録済み</span>';
    rivalAddNote();
    if (_rivals.list.length >= _rivals.max) document.querySelectorAll('#rv-add-list button').forEach(b => { b.disabled = true; });
    if (typeof onRivalsChanged === 'function') onRivalsChanged();
  } catch (err) {
    btn.disabled = false;
    showToast(err.message, 'error');
  }
}
// ===== 登録しているライバルの一覧（ここから外せる） =====
function openRivalList() {
  let m = document.getElementById('rv-listm');
  if (!m) {
    m = document.createElement('div');
    m.id = 'rv-listm';
    m.className = 'fl-modal';
    m.hidden = true;
    m.onclick = e => { if (e.target === m) closeRivalList(); };
    m.innerHTML = `
      <div class="fl-box">
        <div class="fl-head">${RIVAL_ICON}ライバルの一覧<button type="button" class="fl-x" onclick="closeRivalList()" aria-label="閉じる"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
        <div class="fl-body" id="rv-listm-body"></div>
      </div>`;
    document.body.appendChild(m);
    if (typeof initSheetSwipe === 'function') initSheetSwipe(m);
  }
  m.hidden = false;
  lockBodyScroll();
  renderRivalList();
}
function closeRivalList() {
  const m = document.getElementById('rv-listm');
  if (!m || m.hidden) return;
  m.hidden = true;
  unlockBodyScroll();
}
function renderRivalList() {
  const r = _rivals || { max: 5, list: [] };
  const body = document.getElementById('rv-listm-body');
  body.innerHTML = `
    <p class="rv-add-note">${r.list.length} / ${r.max}人（相手には知られません）</p>
    ${r.list.length ? r.list.map(u => `
      <div class="rv-add-item">
        <a class="rank-avatar" href="/rival-vs.html?id=${u.id}">${rivalAvatar(u)}</a>
        <b><a href="/rival-vs.html?id=${u.id}" class="rv-listm-name">${escHtml(u.username)}</a></b>
        <button type="button" class="btn btn-sm btn-secondary" onclick="rivalRemoveFromList(${u.id}, this)">外す</button>
      </div>`).join('') : '<p class="rv-add-none">まだライバルがいません</p>'}
    ${r.list.length < r.max ? `<button type="button" class="btn btn-primary rv-listm-add" onclick="closeRivalList();openRivalAdd()">${RV_PLUS}ライバルを追加</button>` : ''}`;
}
async function rivalRemoveFromList(id, btn) {
  const u = (_rivals?.list || []).find(x => x.id === id);
  if (!confirm(`${u ? u.username : ''} さんをライバルから外しますか？`)) return;
  btn.disabled = true;
  try {
    await apiFetch(`/rivals/${id}`, { method: 'DELETE' });
    await loadRivals(true);
    renderRivalList();
    if (typeof onRivalsChanged === 'function') onRivalsChanged();
  } catch (err) {
    btn.disabled = false;
    showToast(err.message, 'error');
  }
}
document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeRivalAdd(); closeRivalList(); } });

function rivalAvatar(u) {
  return u.icon_url
    ? `<img src="${escHtml(thumbUrl(u.icon_url))}" alt="" class="${u.icon_rarity ? `icon-rarity-${escHtml(u.icon_rarity)}` : ''}" style="width:100%;height:100%;object-fit:cover;border-radius:20%" loading="lazy">`
    : escHtml((u.username || '?').charAt(0));
}

// ランクの札とレート（レートランキングの1行から）。X 以上は通しのレート、C〜S はランクの中の 0〜1000
//   label = false なら札と数字だけ（ランクの名前を出さない）
function rivalRankHtml(r, label = true) {
  if (!r) return '<span class="rv-norate">シーズン未参加</span>';
  const rate = ['X', 'Ex', 'Legend'].includes(r.comp_rank) ? r.x_rate : r.s_rate;
  const img = r.comp_rank === 'Legend' ? `/img/legend${r.legend_rank}.webp` : `/img/rank_${r.comp_rank.toLowerCase()}.webp`;
  return `<img src="${img}" alt="${escHtml(r.comp_rank)}">${label ? `${r.comp_rank === 'Legend' ? 'LEGEND' : escHtml(r.comp_rank)}・` : ''}${rate != null ? Math.floor(rate) : '-'}`;
}
