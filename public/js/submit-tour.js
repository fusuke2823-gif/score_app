// 投稿画面の案内（はじめての投稿）。部品は tour-core.js
// まだ一度も投稿していない人に、開くたびに「スクショはある？」と聞く。
//   ある  → 画面を暗くして押してほしい所だけ明るく抜き、実際に操作したら次へ進む（イベント → 属性 → 画像 → スコア → 投稿）
//   まだない → どの画面を撮ればいいかと締め切りを見せて閉じる（次に開いたときもまた聞く）
// 最後まで進む（投稿を押す）か「スキップ」を押したら、もう出さない（サーバーに記録：users.submit_tour_done）

// リザルト画面の見本（実際のゲームのスコア結果の画面）
const SB_TOUR_SHOT = '<img src="/img/sample_result_1.webp" alt="" width="640" height="294" loading="lazy">';

// 案内のあいだは、ほかのお知らせ（デイリーバトルなど）を待たせる。common.js が window._tourGate として待つ
// （案内がいらないとき・カードや案内を閉じたときに解く。読み込みに失敗しても10秒で解く）
let _sbGateResolve;
window._pageTourGate = new Promise(r => { _sbGateResolve = r; setTimeout(r, 10000); });

async function maybeStartSubmitTour(active) {
  if (!getToken() || !active || !active.length) return _sbGateResolve();
  let me = null;
  try { me = await window._meOnLoad; } catch (_) {}
  if (!me || me.has_posted || me.submit_tour_done) return _sbGateResolve();
  sbTourAsk(active);
}

// 最初の分かれ道
function sbTourAsk(active) {
  const bg = tourCard(`
    <div class="k">FIRST POST</div><h3>${t('tour.ask_title')}</h3>
    <div class="tour-shot">${SB_TOUR_SHOT}</div>
    <p>${t('tour.ask_text')}</p>
    <div class="btns">
      <button type="button" class="btn btn-primary" data-a="yes">${t('tour.ask_yes')}</button>
      <button type="button" class="btn btn-secondary" data-a="no">${t('tour.ask_no')}</button>
    </div>`);
  bg.querySelector('[data-a="yes"]').onclick = () => { tourCloseCard(); sbTourStart(); };
  bg.querySelector('[data-a="no"]').onclick = () => sbTourNotYet(active);
}

// スクショがまだない人：どの画面を撮るかと締め切り
function sbTourNotYet(active) {
  // 一番早く締め切る回
  const ev = [...active].filter(e => e.submission_end).sort((a, b) => new Date(a.submission_end) - new Date(b.submission_end))[0];
  const dl = ev ? (() => { const d = new Date(ev.submission_end); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; })() : '';
  const bg = tourCard(`
    <div class="k">HOW TO POST</div><h3>${t('tour.none_title')}</h3>
    <div class="tour-shot">${SB_TOUR_SHOT}</div>
    <p>${t('tour.none_text')}</p>
    ${ev ? `<div class="tour-dl">${escHtml(t('tour.deadline', typeof eventLabel === 'function' ? eventLabel(ev.name) : ev.name, dl))}</div>` : ''}
    <div class="btns"><button type="button" class="btn btn-primary">${t('tour.ok')}</button></div>`);
  bg.querySelector('button').onclick = () => { tourCloseCard(); _sbGateResolve(); };
}

// スコアは入力のたびに進むと打っている途中で次へ行くので、欄から離れた（または決定した）ときに進める
let sbTourScoreDone = false;

function sbTourStart() {
  const sel = document.getElementById('event-select');
  const score = document.getElementById('score-input');
  const form = document.getElementById('submit-form');
  sbTourScoreDone = false;
  const onScore = () => { if (score.value.trim()) sbTourScoreDone = true; };
  // 最後の段階（投稿ボタン）で投稿したら終わり
  const onSubmit = () => { if (_tour && _tour.i === _tour.steps.length - 1) tourSpotEnd(true); };
  score.addEventListener('change', onScore);
  score.addEventListener('blur', onScore);
  form.addEventListener('submit', onSubmit, true);
  tourSpot([
    { el: '#sb-events', title: 'tour.s_event', text: 'tour.s_event_t', done: () => !!sel.value },
    { el: '#attr-select', title: 'tour.s_attr', text: 'tour.s_attr_t', done: () => !!document.querySelector('input[name="attribute"]:checked') },
    { el: '#sb-drop', title: 'tour.s_image', text: 'tour.s_image_t', done: () => !!document.getElementById('image-input').files[0] },
    { el: '#score-input', title: 'tour.s_score', text: 'tour.s_score_t', done: () => sbTourScoreDone },
    { el: '#submit-btn', title: 'tour.s_submit', text: 'tour.s_submit_t', done: () => false },
  ], {
    onEnd: done => {
      score.removeEventListener('change', onScore);
      score.removeEventListener('blur', onScore);
      form.removeEventListener('submit', onSubmit, true);
      if (done) tourMarkDone('submit');
      _sbGateResolve();
    },
  });
}

// 投稿のあと：属性ごとに別々に投稿できることを知らせる（同じ回に2つ以上の属性を投稿したことがない人に、1回だけ）
async function maybeShowMultiAttrTip(eventId) {
  try {
    if (localStorage.getItem('hbr_multi_attr_tip')) return;
    const me = await window._meOnLoad;
    if (!me || me.multi_attr_posted) return;
    const mine = await apiFetch(`/scores/my/${eventId}`);
    if (mine.length >= 2) return;
    localStorage.setItem('hbr_multi_attr_tip', '1');
  } catch (_) { return; }
  // 投稿のお知らせ（画面の上の吹き出し）が見えてから出す
  await new Promise(r => setTimeout(r, 900));
  const attrs = ['火', '氷', '雷', '光', '闇', '無'];
  const bg = tourCard(`
    <div class="k">TIPS</div><h3>${t('tour.multi_title')}</h3>
    <div class="tour-attrs">${attrs.map(a => attrBadge(a)).join('')}</div>
    <p>${t('tour.multi_text')}</p>
    <div class="btns">
      <button type="button" class="btn btn-primary" data-a="more">${t('tour.multi_more')}</button>
      <button type="button" class="btn btn-secondary" data-a="close">${t('close')}</button>
    </div>`);
  bg.querySelector('[data-a="close"]').onclick = tourCloseCard;
  bg.querySelector('[data-a="more"]').onclick = () => {
    tourCloseCard();
    document.querySelectorAll('input[name="attribute"]').forEach(i => { i.checked = false; i.dispatchEvent(new Event('change', { bubbles: true })); });
    document.getElementById('attr-select').scrollIntoView({ block: 'center', behavior: 'smooth' });
  };
}
