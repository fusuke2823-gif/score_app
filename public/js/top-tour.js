// TOP画面の案内（登録したばかりの人に1回だけ）。部品は tour-core.js
//   ようこそのカード → イベントのカード → お知らせ・戦績グラフ・レート → メニュー → 最後のカード
//   最後のカード：まだ投稿していなければ受付中の回（すべて）への投稿へ案内、投稿してあれば（投稿画面から登録した人など）次にやることを伝える
// 対象：ログインしていて、登録から14日以内で、まだ見ていない人（users.top_tour_done）
// 案内のあいだは、ほかのお知らせ（結果・レート・デイリーバトルなど）を待たせる：startTopTour() の終わりを window._tourGate で待つ
const TOP_TOUR_DAYS = 14;

function startTopTour() {
  return new Promise(async resolve => {
    try {
      if (!getToken()) return resolve();
      const me = await window._meOnLoad;
      if (!me || me.top_tour_done || !me.created_at) return resolve();
      if (Date.now() - new Date(me.created_at).getTime() > TOP_TOUR_DAYS * 864e5) return resolve();
      // イベントのカードが並ぶまで待つ（最長5秒）
      for (let k = 0; k < 50 && !document.querySelector('#content .event-card'); k++) await new Promise(r => setTimeout(r, 100));
      window._topTourShown = true; // この回はベルの紹介（common.js）を出さない
      topTourWelcome(me, resolve);
    } catch (_) { resolve(); }
  });
}

function topTourWelcome(me, resolve) {
  const bg = tourCard(`
    <div class="k">WELCOME</div><h3>${t('ttour.welcome_title')}</h3>
    <p>${t('ttour.welcome_text')}</p>
    <div class="btns">
      <button type="button" class="btn btn-primary" data-a="go">${t('ttour.welcome_go')}</button>
      <button type="button" class="btn btn-secondary" data-a="skip">${t('tour.skip')}</button>
    </div>`);
  bg.querySelector('[data-a="skip"]').onclick = () => { tourCloseCard(); tourMarkDone('top'); resolve(); };
  bg.querySelector('[data-a="go"]').onclick = () => {
    tourCloseCard();
    tourSpot([
      { el: '#content .event-card', title: 'ttour.s_event', text: 'ttour.s_event_t' },
      { el: '.top-actions', title: 'ttour.s_acts', text: 'ttour.s_acts_t', fit: 'children' },
      { el: '#nav-hamburger', title: 'ttour.s_menu', text: 'ttour.s_menu_t' },
    ], {
      onEnd: done => {
        if (done) tourMarkDone('top');
        topTourLast(me, resolve);
      },
    });
  };
}

// 最後のカード
function topTourLast(me, resolve) {
  const now = Date.now();
  // 受付中の回をすべて（締め切りが早い順。同じなら EX より通常の回を先に）
  const open = (typeof allEvents !== 'undefined' ? allEvents : []).filter(e => e.event_type !== 'media_only'
    && (!e.submission_start || new Date(e.submission_start) <= now) && (!e.submission_end || new Date(e.submission_end) > now))
    .sort((a, b) => new Date(a.submission_end) - new Date(b.submission_end) || (a.event_type === 'score_attack_ex') - (b.event_type === 'score_attack_ex'));
  const close = () => { tourCloseCard(); resolve(); };
  if (!me.has_posted && open.length) {
    const name = open.map(e => typeof eventLabel === 'function' ? eventLabel(e.name) : e.name).join('」「');
    const bg = tourCard(`
      <div class="k">LET'S POST</div><h3>${t('ttour.post_title')}</h3>
      <p>${escHtml(t('ttour.post_text', name))}</p>
      <div class="btns">
        <button type="button" class="btn btn-primary" data-a="post">${t('ttour.post_go')}</button>
        <button type="button" class="btn btn-secondary" data-a="later">${t('ttour.later')}</button>
      </div>`);
    bg.querySelector('[data-a="later"]').onclick = close;
    // 投稿する：メニューを開いてもらい、メニューの中の「スコア投稿」を押してもらう（投稿画面ではそのまま投稿の案内が始まる）
    bg.querySelector('[data-a="post"]').onclick = () => {
      tourCloseCard();
      const menu = document.getElementById('nav-mobile');
      tourSpot([
        { el: '#nav-hamburger', title: 'ttour.s_open', text: 'ttour.s_open_t', done: () => !!(menu && menu.classList.contains('open')) },
        { el: '.nm-dock a[href="/submit.html"]', title: 'ttour.s_post', text: 'ttour.s_post_t', done: () => false },
      ], { onEnd: resolve });
    };
    return;
  }
  const bg = tourCard(`
    <div class="k">READY</div><h3>${t('ttour.ready_title')}</h3>
    <p>${t(me.has_posted ? 'ttour.ready_posted' : 'ttour.ready_text')}</p>
    <div class="btns"><button type="button" class="btn btn-primary">${t('tour.ok')}</button></div>`);
  bg.querySelector('button').onclick = close;
}
