/* 대연동 맛집 지도 — 화면과 지도
 *
 * 회색 점: 지도를 움직일 때마다 카카오에서 그때그때 받아오는 주변 음식점·카페 (저장하지 않음)
 * 색 점 / 이름 핀: 우리 리뷰가 있는 곳. 평균 별점에 따라 빨강·노랑·초록
 *   - 넓게 볼 때(LABEL_MAX_LEVEL 초과): 색 점만
 *   - 확대했을 때: 이름 + 별점 글자
 * 리뷰 저장은 data.js(Firebase)가 하고, 이 파일은 window.Data 를 통해서만 부른다.
 * 설정값은 config.js 에 있다.
 */
(function () {
  'use strict';

  const C = window.APP_CONFIG;
  const $ = (sel) => document.querySelector(sel);
  const S = {
    map: null, ps: null, popup: null,
    seg: 'all',                      // 'all' | 'ours' | 'new'
    cats: { FD6: true, CE7: true },  // FD6 음식점, CE7 카페
    author: '',                      // 작성자 uid (빈 값 = 모두)
    rating: '',                      // 평점 구간 'high'|'mid'|'low' (빈 값 = 모두)
    reviews: [],                     // 리뷰 전부 (Data.loadReviews)
    places: new Map(),               // 장소ID -> { placeId, name, place, reviews[] }
    placeCache: new Map(),           // 장소ID -> 카카오 장소 | null(못 찾음) | 'error'
    gray: new Map(), pins: [], labelMode: null,
    gen: 0, timer: null,
    data: null, user: undefined, afterLogin: null,
  };
  let mapReady;
  const mapReadyP = new Promise((r) => { mapReady = r; });

  // ---------- 작은 도우미 ----------
  // 화면 요소는 innerHTML 없이 만든다: 가게 이름·리뷰에 이상한 코드가 섞여 있어도 글자로만 보이게 (XSS 방지)
  function h(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false && kid !== '') n.append(kid);
    return n;
  }
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast.t);
    toast.t = setTimeout(() => { t.hidden = true; }, 2600);
  }
  function notice(title, body) {
    const n = $('#notice');
    n.replaceChildren(h('strong', { text: title }), h('p', { text: body }),
      h('button', { type: 'button', text: '닫기', onclick: () => { n.hidden = true; } }));
    n.hidden = false;
  }
  function hint(msg) { const el = $('#hint'); el.textContent = msg || ''; el.hidden = !msg; }
  const store = {
    get: (k) => { try { return localStorage.getItem('fm.' + k) || ''; } catch (e) { return ''; } },
    set: (k, v) => { try { localStorage.setItem('fm.' + k, v); } catch (e) { /* 없어도 됨 */ } },
  };
  const pos = (p) => new kakao.maps.LatLng(Number(p.y), Number(p.x));
  const shortCat = (c) => String(c || '').split('>').map((s) => s.trim()).filter(Boolean).pop() || '';
  const addrOf = (p) => (p && (p.road_address_name || p.address_name)) || '';
  const catOf = (p) => (p && p.category_group_code === 'CE7' ? 'CE7' : 'FD6');
  const short = (s, n) => (String(s).length > n ? String(s).slice(0, n) + '…' : String(s));
  const fmt1 = (v) => Number(v).toFixed(1);
  const tier = (avg) => (avg >= C.HIGH_FROM ? 'high' : avg >= C.LOW_BELOW ? 'mid' : 'low');
  // 평점 구간: 초록·노랑·빨강 (기준 점수는 config.js)
  const TIERS = ['high', 'mid', 'low'];
  const TIER_INFO = {
    high: { emoji: '🟢', color: '초록', label: () => C.HIGH_FROM + '점 이상' },
    mid: { emoji: '🟡', color: '노랑', label: () => C.LOW_BELOW + '~' + C.HIGH_FROM + '점 미만' },
    low: { emoji: '🔴', color: '빨강', label: () => C.LOW_BELOW + '점 미만' },
  };
  const tierOk = (v) => !S.rating || tier(v.avg) === S.rating;
  // 날짜: 올해면 12.12, 다른 해면 2025.12.12
  function md(t) {
    const d = new Date(t);
    return (d.getFullYear() !== new Date().getFullYear() ? d.getFullYear() + '.' : '') + (d.getMonth() + 1) + '.' + d.getDate();
  }
  // "작성 12.12" / 다른 날 고쳤으면 "작성 12.12 · 수정 12.14" / 같은 날 고쳤으면 "작성 12.12 · 수정됨"
  function dateLine(r) {
    const c = r.createdAt;
    const u = r.updatedAt;
    if (!c) return u ? md(u) : '';
    if (!u || u - c < 60000) return '작성 ' + md(c);
    const sameDay = new Date(c).toDateString() === new Date(u).toDateString();
    return '작성 ' + md(c) + ' · ' + (sameDay ? '수정됨' : '수정 ' + md(u));
  }
  function dongOf(p) {
    const parts = String((p && p.address_name) || '').split(' ');
    return parts.find((w, i) => i >= 2 && /[동읍면가리]$/.test(w)) || '부산 남구';
  }
  const naverUrl = (name, p) => 'https://map.naver.com/p/search/' + encodeURIComponent(name + ' ' + dongOf(p));
  const kakaoUrl = (p) => (p && p.place_url ? String(p.place_url).replace(/^http:/, 'https:') : null);
  function countBy(list) {
    const m = new Map();
    list.forEach((x) => m.set(x, (m.get(x) || 0) + 1));
    return [...m.entries()].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
  }

  // ---------- 시작 ----------
  function boot() {
    bindUI();
    hookData();
    if (!C.KAKAO_JS_KEY) { notice('카카오 키를 넣어주세요', 'config.js 의 KAKAO_JS_KEY 에 카카오 JavaScript 키를 넣어주세요.'); return; }
    const s = document.createElement('script');
    s.src = 'https://dapi.kakao.com/v2/maps/sdk.js?appkey=' + encodeURIComponent(C.KAKAO_JS_KEY) + '&libraries=services&autoload=false';
    s.onload = () => (window.kakao && kakao.maps ? kakao.maps.load(start) : failLoad());
    s.onerror = failLoad;
    document.head.append(s);
  }
  function failLoad() {
    notice('지도를 불러오지 못했어요',
      '① 카카오 JavaScript 키가 맞는지 ② 카카오 개발자 사이트의 JavaScript SDK 도메인에 이 사이트 주소가 등록됐는지 ③ 카카오맵 사용 설정이 ON인지 확인해 주세요.');
  }
  function start() {
    const center = new kakao.maps.LatLng(C.CENTER.lat, C.CENTER.lng);
    S.map = new kakao.maps.Map($('#map'), { center, level: C.START_LEVEL });
    S.map.addControl(new kakao.maps.ZoomControl(), kakao.maps.ControlPosition.RIGHT);
    S.ps = new kakao.maps.services.Places();
    S.popup = new kakao.maps.CustomOverlay({ position: center, clickable: true, yAnchor: 1, zIndex: 10 });
    kakao.maps.event.addListener(S.map, 'idle', () => { clearTimeout(S.timer); S.timer = setTimeout(refreshGray, 350); });
    kakao.maps.event.addListener(S.map, 'zoom_changed', () => {
      if ((S.map.getLevel() <= C.LABEL_MAX_LEVEL) !== S.labelMode) drawPins();
    });
    kakao.maps.event.addListener(S.map, 'click', closePopup);
    mapReady();
    drawPins();
    refreshGray();
  }

  // ---------- 리뷰 저장소 연결 ----------
  function hookData() {
    const attach = () => {
      S.data = window.Data;
      if (!S.data || !S.data.enabled) {
        S.user = null;
        renderAuth();
        notice('리뷰 저장소가 아직 연결 안 됐어요', 'config.js 의 FIREBASE 에 Firebase 설정값을 넣으면 리뷰를 쓰고 볼 수 있어요. 지도는 지금도 볼 수 있어요.');
        return;
      }
      S.data.onUser((u) => {
        S.user = u;
        renderAuth();
        if (u && S.afterLogin) { const f = S.afterLogin; S.afterLogin = null; f(); }
      });
      refreshReviews();
    };
    if (window.Data) attach();
    else {
      window.addEventListener('data-ready', attach, { once: true });
      setTimeout(() => {
        if (!S.data) notice('리뷰 저장소에 연결하지 못했어요', '인터넷 연결을 확인하고 새로고침해 주세요. 지도는 계속 볼 수 있어요.');
      }, 15000);
    }
  }

  async function refreshReviews() {
    if (!S.data || !S.data.enabled) return;
    try {
      S.reviews = await S.data.loadReviews();
    } catch (e) {
      notice('리뷰를 불러오지 못했어요', '잠시 뒤 새로고침해 보세요. (' + (e.code || e.message || e) + ')');
      S.reviews = [];
    }
    await mapReadyP;
    await buildPlaces();
    drawPins();
    refreshGray();
    renderList();
    renderAuthors();
  }

  async function buildPlaces() {
    const groups = new Map();
    for (const r of S.reviews) {
      if (!r.placeId) continue;
      if (!groups.has(r.placeId)) groups.set(r.placeId, { placeId: r.placeId, name: r.placeName, reviews: [] });
      groups.get(r.placeId).reviews.push(r);
    }
    await Promise.all([...groups.values()].map(async (g) => {
      if (!S.placeCache.has(g.placeId) || S.placeCache.get(g.placeId) === 'error') {
        S.placeCache.set(g.placeId, await resolvePlace(g.placeId, g.name));
      }
      g.place = S.placeCache.get(g.placeId);
    }));
    S.places = groups;
  }

  // 리뷰한 가게의 위치를 카카오에서 다시 찾는다 (좌표·분류는 저장하지 않고 매번 찾음)
  function resolvePlace(id, name) {
    return new Promise((resolve) => {
      const { Status } = kakao.maps.services;
      let page = 1;
      S.ps.keywordSearch(String(name), (data, status, pg) => {
        if (status === Status.OK) {
          const hit = data.find((d) => String(d.id) === String(id));
          if (hit) return resolve(hit);
          if (pg && pg.hasNextPage && page < 3) { page += 1; return pg.nextPage(); }
          return resolve(null);
        }
        return resolve(status === Status.ZERO_RESULT ? null : 'error');
      }, { location: new kakao.maps.LatLng(C.CENTER.lat, C.CENTER.lng), radius: C.REVIEW_RADIUS });
    });
  }

  // 필터를 적용한 가게 하나의 요약
  function view(g) {
    const rs = S.author ? g.reviews.filter((r) => r.uid === S.author) : g.reviews;
    if (!rs.length) return null;
    const avg = rs.reduce((a, r) => a + (Number(r.rating) || 0), 0) / rs.length;
    const place = g.place && typeof g.place === 'object' ? g.place : null;
    return { g, rs, avg, count: rs.length, place, cat: catOf(place) };
  }
  function visiblePlaces() {
    return [...S.places.values()].map(view).filter((v) => v && v.place && S.cats[v.cat] && tierOk(v));
  }
  function reviewedIds() {
    return new Set([...S.places.values()].filter((g) => g.place && typeof g.place === 'object').map((g) => String(g.placeId)));
  }

  // ---------- 우리 리뷰 핀 ----------
  function drawPins() {
    S.pins.forEach((p) => p.ov.setMap(null));
    S.pins = [];
    if (!S.map) return;
    const label = S.map.getLevel() <= C.LABEL_MAX_LEVEL;
    S.labelMode = label;
    if (S.seg === 'new') return;
    for (const v of visiblePlaces()) {
      const t = tier(v.avg);
      const name = v.g.name;
      const open = (e) => { e.stopPropagation(); openPlaceCard(v); };
      const aria = name + ', 평균 ' + fmt1(v.avg) + '점, 리뷰 ' + v.count + '개';
      const content = label
        ? h('div', { class: 'pinwrap' },
          h('button', { class: 'pin ' + t, type: 'button', 'aria-label': aria, onclick: open },
            h('i', { class: 'swatch ' + t }),
            h('span', { text: short(name, 8) }),
            h('b', { text: '★' + fmt1(v.avg) + (v.count > 1 ? ' (' + v.count + ')' : '') })),
          h('span', { class: 'tip' }))
        : h('button', { class: 'rdot ' + t, type: 'button', 'aria-label': aria, onclick: open });
      const ov = new kakao.maps.CustomOverlay({
        position: pos(v.place), content, clickable: true, yAnchor: label ? 1 : 0.5, zIndex: label ? 5 : 4,
      });
      ov.setMap(S.map);
      S.pins.push({ ov, v });
    }
  }

  // ---------- 주변 가게 (회색 점) ----------
  // 카카오 검색은 한 번에 최대 45곳이라, 45곳 넘게 몰린 칸만 4등분해서 다시 찾는다
  function quarters(b) {
    const sw = b.getSouthWest();
    const ne = b.getNorthEast();
    const mLat = (sw.getLat() + ne.getLat()) / 2;
    const mLng = (sw.getLng() + ne.getLng()) / 2;
    const B = (a, c, d, e) => new kakao.maps.LatLngBounds(new kakao.maps.LatLng(a, c), new kakao.maps.LatLng(d, e));
    return [
      B(sw.getLat(), sw.getLng(), mLat, mLng), B(sw.getLat(), mLng, mLat, ne.getLng()),
      B(mLat, sw.getLng(), ne.getLat(), mLng), B(mLat, mLng, ne.getLat(), ne.getLng()),
    ];
  }
  function refreshGray() {
    if (!S.map) return;
    const gen = ++S.gen;
    if (S.author || S.rating) {
      clearGray();
      const name = S.author ? (authorList().find((a) => a.uid === S.author) || {}).name || '' : '';
      const t = S.rating ? TIER_INFO[S.rating].emoji + ' ' + TIER_INFO[S.rating].label() : '';
      hint(!S.rating ? name + ' 님이 리뷰한 곳만 보는 중' : (S.author ? name + ' 님 · ' : '') + t + ' 가게만 보는 중');
      return;
    }
    if (S.seg === 'ours') { clearGray(); hint(''); return; }
    if (S.map.getLevel() > C.GRAY_MAX_LEVEL) {
      clearGray();
      hint(S.seg === 'new' ? '조금 더 확대하면 안 가본 곳이 회색 점으로 보여요' : '확대하면 안 가본 곳도 회색 점으로 보여요');
      return;
    }
    hint('');
    const codes = Object.keys(S.cats).filter((k) => S.cats[k]);
    const { Status } = kakao.maps.services;
    const found = new Map();
    let pending = 0;
    let capped = false;
    const finish = () => {
      pending -= 1;
      if (pending === 0) {
        applyGray(found);
        if (capped) hint('가게가 아주 많은 곳이라 일부만 보여요. 더 확대해 보세요');
      }
    };
    const search = (code, bounds, depth) => {
      pending += 1;
      let page = 1;
      S.ps.categorySearch(code, (data, status, pg) => {
        if (gen !== S.gen) return; // 그사이 지도를 또 움직였으면 버림
        if (status === Status.OK) {
          data.forEach((d) => found.set(String(d.id), d));
          const total = pg && pg.totalCount != null ? pg.totalCount : data.length;
          if (page === 1 && total > 45 && depth < C.MAX_SPLIT) {
            quarters(bounds).forEach((q) => search(code, q, depth + 1));
            finish();
            return;
          }
          if (pg && pg.hasNextPage && page < 3) { page += 1; pg.nextPage(); return; }
          if (total > 45) capped = true;
        }
        finish();
      }, { bounds });
    };
    const viewB = S.map.getBounds();
    codes.forEach((code) => search(code, viewB, 0));
  }
  function applyGray(found) {
    const done = reviewedIds();
    for (const [id, m] of S.gray) {
      if (!found.has(id) || done.has(id)) { m.ov.setMap(null); S.gray.delete(id); }
    }
    for (const [id, place] of found) {
      if (done.has(id) || S.gray.has(id)) continue; // 리뷰 있는 곳은 색 점이 대신함
      const dot = h('button', {
        class: 'dot' + (catOf(place) === 'CE7' ? ' cafe' : ''), type: 'button', 'aria-label': place.place_name,
        onclick: (e) => { e.stopPropagation(); openGrayCard(place); },
      });
      const ov = new kakao.maps.CustomOverlay({ position: pos(place), content: dot, clickable: true, zIndex: 1 });
      ov.setMap(S.map);
      S.gray.set(id, { ov, place });
    }
  }
  function clearGray() { S.gray.forEach((m) => m.ov.setMap(null)); S.gray.clear(); }

  // ---------- 지도 위 카드 ----------
  function closePopup() { if (S.popup) S.popup.setMap(null); }
  // 카드가 화면 위로 잘리지 않게, 가게 위치를 화면 가운데보다 아래쪽에 오도록 지도를 옮긴다
  function openPopup(place, card, onPin) {
    const wrap = h('div', { class: onPin ? 'pop on-pin' : 'pop' }, card);
    S.popup.setContent(wrap);
    S.popup.setPosition(pos(place));
    S.popup.setMap(S.map);
    const H = $('#map').clientHeight || 600;
    const cardH = wrap.offsetHeight || 330;
    const shift = Math.min(Math.max(0, cardH - H / 2 + 16), H / 2 - 40);
    const b = S.map.getBounds();
    const latPerPx = (b.getNorthEast().getLat() - b.getSouthWest().getLat()) / H;
    S.map.panTo(new kakao.maps.LatLng(Number(place.y) + shift * latPerPx, Number(place.x)));
  }
  const closeBtn = (fn) => h('button', { class: 'x', type: 'button', 'aria-label': '닫기', text: '×', onclick: fn });
  function links(name, place) {
    const k = kakaoUrl(place);
    return [
      h('a', { class: 'btn naver trio', href: naverUrl(name, place), target: '_blank', rel: 'noopener', text: '네이버 지도' }),
      k ? h('a', { class: 'btn trio', href: k, target: '_blank', rel: 'noopener', text: '카카오맵' }) : null,
    ];
  }
  function myReviewAt(placeId) {
    return S.user ? S.reviews.find((r) => r.placeId === String(placeId) && r.uid === S.user.uid) : null;
  }
  function writeBtn(place, cls) {
    const mine = myReviewAt(place.id);
    return h('button', { class: 'btn dark ' + (cls || 'trio'), type: 'button', text: mine ? '내 리뷰 수정' : '리뷰 쓰기', onclick: () => startWrite(place) });
  }
  function summaryBits(rs) {
    const menus = [...new Set(rs.map((r) => r.menu.trim()).filter(Boolean))].slice(0, 3);
    const meals = countBy(rs.flatMap((r) => r.meals)).sort((a, b) => C.MEALS.indexOf(a.name) - C.MEALS.indexOf(b.name));
    const tags = countBy(rs.flatMap((r) => r.tags)).slice(0, 4);
    return { menus, meals, tags };
  }
  function tagChips(tags, withCount) {
    return h('div', { class: 'tags' }, tags.map((t) => h('span', { class: 'tag', text: withCount && t.n > 1 ? t.name + ' ' + t.n : t.name })));
  }
  function openPlaceCard(v) {
    const { menus, meals, tags } = summaryBits(v.rs);
    const t = tier(v.avg);
    const card = h('div', { class: 'card' },
      closeBtn(closePopup),
      h('h3', { text: v.g.name }),
      h('div', { class: 'meta' },
        h('i', { class: 'swatch ' + t }),
        h('span', { class: 'stars', text: '★ ' + fmt1(v.avg) }),
        h('span', { text: '\u00a0· 리뷰 ' + v.count + '개\u00a0· ' + (shortCat(v.place.category_name) || (v.cat === 'CE7' ? '카페' : '음식점')) })),
      menus.length ? h('p', { class: 'line' }, h('b', { text: '추천 메뉴 ' }), menus.join(', ')) : null,
      meals.length ? h('p', { class: 'line' }, h('b', { text: '추천 시간 ' }), meals.map((m) => m.name).join(' · ')) : null,
      tags.length ? tagChips(tags, true) : null,
      h('div', { class: 'actions' },
        h('button', { class: 'btn primary wide', type: 'button', text: '리뷰 보기 (' + v.g.reviews.length + ')', onclick: () => openReviews(v.g) }),
        links(v.g.name, v.place),
        writeBtn(v.place))
    );
    openPopup(v.place, card, S.labelMode);
  }
  function openGrayCard(p) {
    const card = h('div', { class: 'card' },
      closeBtn(closePopup),
      h('h3', { text: String(p.place_name) }),
      h('div', { class: 'meta', text: [shortCat(p.category_name), addrOf(p)].filter(Boolean).join(' · ') }),
      h('p', { class: 'muted', text: '아직 우리 리뷰가 없는 곳이에요.' }),
      h('div', { class: 'actions' }, links(String(p.place_name), p), writeBtn(p))
    );
    openPopup(p, card, false);
  }

  // ---------- 아래에서 올라오는 창 ----------
  function openModal(content, cls) {
    const m = $('#modal');
    m.replaceChildren(h('div', { class: 'sheet-card ' + (cls || ''), role: 'dialog', 'aria-modal': 'true' }, content));
    m.hidden = false;
    document.body.classList.add('locked');
  }
  function closeModal() { $('#modal').hidden = true; document.body.classList.remove('locked'); }
  function sheetHead(title, sub) {
    return h('div', { class: 'sh-head' },
      h('div', null, h('h2', { text: title }), sub ? h('p', { class: 'sh-sub', text: sub }) : null),
      closeBtn(closeModal));
  }

  // 리뷰 보기
  function openReviews(g) {
    closePopup();
    const all = g.reviews.slice().sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
    const avg = all.reduce((a, r) => a + r.rating, 0) / all.length;
    const place = g.place && typeof g.place === 'object' ? g.place : { id: g.placeId, place_name: g.name };
    const items = all.map((r) => reviewItem(r, place, g));
    openModal(h('div', { class: 'sheet' },
      sheetHead(g.name, '★ ' + fmt1(avg) + ' · 리뷰 ' + all.length + '개'),
      h('div', { class: 'sh-body' }, items.map((x) => x.el)),
      h('div', { class: 'sh-foot' }, writeBtn(place, 'wide'))));
    items.forEach((x) => x.loadPhotos());
  }
  function reviewItem(r, place, g) {
    const mine = S.user && r.uid === S.user.uid;
    const canDel = mine || (S.user && S.user.isOwner);
    const photoBox = r.photoCount > 0 ? h('div', { class: 'photos', text: '사진 불러오는 중…' }) : null;
    let armed = false;
    const el = h('article', { class: 'rv' },
      h('div', { class: 'rv-top' },
        h('strong', { text: r.author || '익명' }),
        h('span', { class: 'stars', text: '★ ' + fmt1(r.rating) }),
        h('span', { class: 'date', text: dateLine(r) })),
      r.meals.length ? h('p', { class: 'line' }, h('b', { text: '추천 시간 ' }), r.meals.join(' · ')) : null,
      r.tags.length ? tagChips(r.tags.map((name) => ({ name, n: 1 })), false) : null,
      r.menu ? h('p', { class: 'line' }, h('b', { text: '추천 메뉴 ' }), r.menu) : null,
      r.text ? h('p', { class: 'rv-text', text: r.text }) : null,
      photoBox,
      canDel ? h('div', { class: 'rv-actions' },
        mine ? h('button', { class: 'btn', type: 'button', text: '수정', onclick: () => openForm(place, r) }) : null,
        h('button', {
          class: 'btn danger', type: 'button', text: mine ? '삭제' : '삭제 (관리자)',
          onclick: async (e) => {
            const b = e.currentTarget;
            if (!armed) { armed = true; b.textContent = '한 번 더 누르면 삭제'; return; }
            b.disabled = true;
            try { await S.data.deleteReview(r); toast('리뷰를 지웠어요'); closeModal(); await refreshReviews(); } catch (err) { b.disabled = false; toast('지우지 못했어요: ' + (err.code || err.message)); }
          },
        })) : null
    );
    return {
      el,
      async loadPhotos() {
        if (!photoBox) return;
        try {
          const urls = await S.data.loadPhotos(r);
          photoBox.replaceChildren(...urls.map((u) => h('button', { class: 'ph', type: 'button', 'aria-label': '사진 크게 보기', onclick: () => viewPhoto(u) },
            h('img', { src: u, alt: r.author + '님 리뷰 사진', loading: 'lazy' }))));
          if (!urls.length) photoBox.remove();
        } catch (e) { photoBox.textContent = '사진을 불러오지 못했어요'; }
      },
    };
  }
  function viewPhoto(u) {
    const v = $('#viewer');
    v.replaceChildren(h('img', { src: u, alt: '리뷰 사진' }), h('button', { class: 'x light', type: 'button', 'aria-label': '닫기', text: '×', onclick: () => { v.hidden = true; } }));
    v.hidden = false;
  }

  // ---------- 로그인 · 멤버 ----------
  function inApp() {
    const ua = navigator.userAgent || '';
    if (/KAKAOTALK/i.test(ua)) return 'kakao';
    if (/Instagram|FBAN|FBAV|Line\//i.test(ua)) return 'other';
    return '';
  }
  function login(after) {
    const ia = inApp();
    if (ia) { showInAppHelp(ia); return; }
    S.afterLogin = after || null;
    S.data.signIn().catch((e) => {
      S.afterLogin = null;
      if (e && /popup-closed|cancelled-popup/.test(e.code || '')) return;
      if (e && /popup-blocked/.test(e.code || '')) { toast('팝업이 막혔어요. 브라우저에서 팝업을 허용해 주세요'); return; }
      if (e && /unauthorized-domain/.test(e.code || '')) { toast('Firebase 승인된 도메인에 이 사이트 주소를 추가해야 해요'); return; }
      toast('로그인하지 못했어요: ' + ((e && (e.code || e.message)) || ''));
    });
  }
  function showInAppHelp(kind) {
    const url = location.href.split('#')[0];
    const body = [sheetHead('브라우저에서 열어주세요'),
      h('div', { class: 'sh-body' },
        h('p', { text: kind === 'kakao'
          ? '카카오톡 안에서는 구글이 로그인을 막아요. 크롬이나 사파리에서 열면 바로 돼요.'
          : '앱 안의 브라우저에서는 구글 로그인이 안 될 수 있어요. 크롬이나 사파리에서 열어주세요.' }),
        kind === 'kakao' ? h('a', { class: 'btn primary wide', href: 'kakaotalk://web/openExternal?url=' + encodeURIComponent(url), text: '크롬·사파리로 열기' }) : null,
        h('p', { class: 'muted', text: kind === 'kakao' ? '안 열리면: 화면 아래 오른쪽 ⋯ 메뉴 → "다른 브라우저로 열기"' : '오른쪽 위 ⋯ 메뉴 → "브라우저로 열기"' }),
        h('button', { class: 'btn wide', type: 'button', text: '주소 복사', onclick: () => copy(url, '주소를 복사했어요') }))];
    openModal(h('div', { class: 'sheet' }, body));
  }
  function copy(text, ok) {
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => toast(ok), () => toast(text));
    else toast(text);
  }
  function showNotMember() {
    openModal(h('div', { class: 'sheet' },
      sheetHead('아직 멤버가 아니에요'),
      h('div', { class: 'sh-body' },
        h('p', { text: '리뷰는 ' + C.OWNER_NAME + '이(가) 초대한 친구만 쓸 수 있어요. 아래 이메일을 ' + C.OWNER_NAME + '에게 보내주세요.' }),
        h('p', { class: 'email', text: S.user.email }),
        h('button', { class: 'btn primary wide', type: 'button', text: '이메일 복사', onclick: () => copy(S.user.email, '이메일을 복사했어요') }),
        h('button', { class: 'btn wide', type: 'button', text: '로그아웃', onclick: () => { S.data.signOut(); closeModal(); } }))));
  }
  function startWrite(place) {
    if (!S.data || !S.data.enabled) { toast('리뷰 저장소가 아직 연결 안 됐어요'); return; }
    if (S.user === undefined) { toast('로그인 정보를 확인하는 중이에요. 잠시 뒤 다시 눌러주세요'); return; }
    if (!S.user) { login(() => startWrite(place)); return; }
    if (!S.user.isMember) { showNotMember(); return; }
    openForm(place, myReviewAt(place.id));
  }
  function renderAuth() {
    const b = $('#authBtn');
    if (!S.data || !S.data.enabled || S.user === undefined) { b.hidden = true; return; }
    b.hidden = false;
    b.textContent = S.user ? short(S.user.name, 6) + ' ▾' : '로그인';
  }
  function openAccount() {
    if (!S.user) { login(null); return; }
    const u = S.user;
    openModal(h('div', { class: 'sheet' },
      sheetHead(u.name, u.email),
      h('div', { class: 'sh-body' },
        h('p', { class: 'muted', text: u.isOwner ? '관리자예요. 친구 명단을 관리할 수 있어요.' : u.isMember ? '멤버예요. 리뷰를 쓸 수 있어요.' : '아직 멤버가 아니에요.' }),
        u.isOwner ? h('button', { class: 'btn primary wide', type: 'button', text: '친구 명단 관리', onclick: openMembers }) : null,
        u.isOwner ? h('button', { class: 'btn wide', type: 'button', text: '백업 다운로드', onclick: downloadBackup }) : null,
        u.isOwner ? h('p', { class: 'muted', text: '리뷰·사진·친구 명단이 파일 하나로 저장돼요. 큰 업데이트 전에 한 번씩 받아두세요.' }) : null,
        !u.isMember ? h('button', { class: 'btn primary wide', type: 'button', text: '멤버 신청 방법', onclick: showNotMember }) : null,
        h('button', { class: 'btn wide', type: 'button', text: '로그아웃', onclick: () => { S.data.signOut(); closeModal(); toast('로그아웃했어요'); } }))));
  }
  // 리뷰·사진·친구 명단을 JSON 파일 하나로 내려받는다 (관리자에게만 버튼이 보임)
  async function downloadBackup(e) {
    const b = e.currentTarget;
    b.disabled = true;
    b.textContent = '백업 만드는 중…';
    try {
      const all = await S.data.exportAll();
      const d = new Date();
      const p2 = (n) => String(n).padStart(2, '0');
      const fname = 'yardongari-backup-' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes()) + '.json';
      const url = URL.createObjectURL(new Blob([JSON.stringify(all)], { type: 'application/json' }));
      const a = h('a', { href: url, download: fname, hidden: true });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      toast('백업 파일을 저장했어요 (리뷰 ' + all.reviews.length + '개 · 사진 ' + all.photos.length + '장)');
    } catch (err) {
      toast('백업하지 못했어요: ' + (err.code || err.message));
    } finally {
      b.disabled = false;
      b.textContent = '백업 다운로드';
    }
  }
  async function openMembers() {
    const listEl = h('ul', { class: 'members' }, h('li', { class: 'muted', text: '불러오는 중…' }));
    const input = h('input', { type: 'email', placeholder: '친구 구글 이메일 (예: friend@gmail.com)', autocomplete: 'off', 'aria-label': '친구 이메일' });
    const render = async () => {
      let list = [];
      try { list = await S.data.listMembers(); } catch (e) { listEl.replaceChildren(h('li', { class: 'warn', text: '명단을 불러오지 못했어요 (' + (e.code || e.message) + ')' })); return; }
      if (!list.length) { listEl.replaceChildren(h('li', { class: 'muted', text: '아직 초대한 친구가 없어요.' })); return; }
      listEl.replaceChildren(...list.map((em) => {
        let armed = false;
        return h('li', null, h('span', { text: em }), h('button', {
          class: 'btn danger small', type: 'button', text: '빼기',
          onclick: async (e) => {
            if (!armed) { armed = true; e.currentTarget.textContent = '한 번 더'; return; }
            try { await S.data.removeMember(em); toast(em + ' 뺐어요'); render(); } catch (err) { toast('실패: ' + (err.code || err.message)); }
          },
        }));
      }));
    };
    const add = async (e) => {
      e.preventDefault();
      const em = input.value.trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) { toast('이메일 형식을 확인해 주세요'); return; }
      try { await S.data.addMember(em); input.value = ''; toast(em + ' 추가했어요'); render(); } catch (err) { toast('실패: ' + (err.code || err.message)); }
    };
    openModal(h('div', { class: 'sheet' },
      sheetHead('친구 명단', '여기 있는 사람만 리뷰를 쓸 수 있어요'),
      h('div', { class: 'sh-body' },
        h('form', { class: 'row-form', onsubmit: add }, input, h('button', { class: 'btn primary', type: 'submit', text: '추가' })),
        listEl)));
    render();
  }

  // ---------- 리뷰 쓰기 · 수정 ----------
  function chipGroup(list, selected, label) {
    return h('div', { class: 'chipset', role: 'group', 'aria-label': label }, list.map((name) => h('button', {
      type: 'button', class: 'pick', 'aria-pressed': String(selected.has(name)), text: name,
      onclick: (e) => {
        if (selected.has(name)) selected.delete(name); else selected.add(name);
        e.currentTarget.setAttribute('aria-pressed', String(selected.has(name)));
      },
    })));
  }
  // 별 다섯 개: 왼쪽 반을 누르면 .5점, 오른쪽 반을 누르면 1점. 손가락으로 끌어도 됨
  function starPicker(initial, onChange) {
    let value = initial;
    const stars = [1, 2, 3, 4, 5].map(() => h('span', { class: 'star' }));
    const label = h('span', { class: 'star-val' });
    const box = h('div', {
      class: 'starpick', role: 'slider', tabindex: '0', 'aria-label': '별점',
      'aria-valuemin': '0.5', 'aria-valuemax': '5',
    }, stars);
    const paint = () => {
      stars.forEach((s, i) => { s.className = 'star ' + (value >= i + 1 ? 'full' : value >= i + 0.5 ? 'half' : ''); });
      label.textContent = value ? fmt1(value) + '점' : '별을 눌러 주세요';
      box.setAttribute('aria-valuenow', String(value || 0));
      onChange(value);
    };
    const fromX = (x) => {
      const r = box.getBoundingClientRect();
      const v = Math.ceil(((x - r.left) / Math.max(r.width, 1)) * 10) / 2;
      value = Math.min(5, Math.max(0.5, v));
      paint();
    };
    let down = false;
    box.addEventListener('pointerdown', (e) => { down = true; fromX(e.clientX); if (box.setPointerCapture) box.setPointerCapture(e.pointerId); });
    box.addEventListener('pointermove', (e) => { if (down) fromX(e.clientX); });
    box.addEventListener('pointerup', () => { down = false; });
    box.addEventListener('click', (e) => { if (e.detail === 0) return; fromX(e.clientX); });
    box.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { value = Math.min(5, (value || 0) + 0.5); paint(); e.preventDefault(); }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { value = Math.max(0.5, (value || 1) - 0.5); paint(); e.preventDefault(); }
    });
    paint();
    return h('div', { class: 'starrow' }, box, label);
  }
  // 사진을 휴대폰 화면에서 보기 좋은 크기(긴 변 1280px)로 줄여서 JPEG 글자로 바꾼다
  async function shrink(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('decode')); im.src = url; });
      let max = 1280;
      for (let tries = 0; tries < 3; tries += 1) {
        const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
        const cv = document.createElement('canvas');
        cv.width = Math.max(1, Math.round(img.naturalWidth * k));
        cv.height = Math.max(1, Math.round(img.naturalHeight * k));
        const ctx = cv.getContext('2d');
        ctx.fillStyle = '#ffffff'; // 투명한 부분이 JPEG에서 검게 변하지 않게 흰 바탕
        ctx.fillRect(0, 0, cv.width, cv.height);
        ctx.drawImage(img, 0, 0, cv.width, cv.height);
        for (let q = 0.82; q >= 0.5; q -= 0.08) {
          const out = cv.toDataURL('image/jpeg', q);
          if (out.length < 600000) return out;
        }
        max = Math.round(max * 0.7);
      }
      throw new Error('too-big');
    } finally { URL.revokeObjectURL(url); }
  }
  function openForm(place, existing) {
    closePopup();
    const MAXP = C.MAX_PHOTOS || 2;
    const name = String(place.place_name || (existing && existing.placeName) || '');
    let rating = existing ? existing.rating : 0;
    const meals = new Set(existing ? existing.meals : []);
    const tags = new Set(existing ? existing.tags : []);
    let photos = [];
    let photosChanged = false;
    const menu = h('input', { type: 'text', maxlength: '60', placeholder: '예: 돼지국밥, 수육', 'aria-label': '추천 메뉴' });
    menu.value = existing ? existing.menu : '';
    const text = h('textarea', { rows: '4', maxlength: '1000', placeholder: '자유롭게 써주세요 (안 써도 돼요)', 'aria-label': '리뷰' });
    text.value = existing ? existing.text : '';
    const author = h('input', { type: 'text', maxlength: '20', 'aria-label': '표시할 이름' });
    author.value = (existing && existing.author) || store.get('name') || S.user.name;
    const err = h('p', { class: 'warn', role: 'alert' });

    const photoRow = h('div', { class: 'photo-row' });
    const file = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true });
    const renderPhotos = () => {
      const kids = photos.map((p, i) => h('div', { class: 'thumb' }, h('img', { src: p, alt: '첨부 사진 ' + (i + 1) }),
        h('button', { type: 'button', class: 'x light', 'aria-label': '사진 빼기', text: '×', onclick: () => { photos.splice(i, 1); photosChanged = true; renderPhotos(); } })));
      if (photos.length < MAXP) {
        kids.push(h('button', { type: 'button', class: 'add-photo', onclick: () => file.click() }, h('span', { text: '+' }), '사진 (' + photos.length + '/' + MAXP + ')'));
      }
      photoRow.replaceChildren(...kids); // replaceChildren 에 null 을 넘기면 "null" 글자가 찍히므로 배열로 모아서 넘김
    };
    file.addEventListener('change', async () => {
      const files = [...file.files].slice(0, MAXP - photos.length);
      file.value = '';
      for (const f of files) {
        try { photos.push(await shrink(f)); photosChanged = true; } catch (e) {
          toast(e.message === 'too-big' ? '사진이 너무 커요. 다른 사진을 골라주세요' : '이 사진 형식은 안 돼요. JPG나 PNG로 올려주세요');
        }
      }
      renderPhotos();
    });
    renderPhotos();
    if (existing && existing.photoCount > 0) {
      photoRow.prepend(h('span', { class: 'muted', text: '사진 불러오는 중…' }));
      S.data.loadPhotos(existing).then((urls) => { if (!photosChanged) { photos = urls; renderPhotos(); } }).catch(() => renderPhotos());
    }

    const saveBtn = h('button', { class: 'btn primary wide big', type: 'submit', text: existing ? '수정 완료' : '리뷰 올리기' });
    const form = h('form', {
      class: 'sheet',
      onsubmit: async (e) => {
        e.preventDefault();
        if (!rating) { err.textContent = '별점을 골라주세요'; return; }
        err.textContent = '';
        saveBtn.disabled = true;
        saveBtn.textContent = '올리는 중…';
        const authorName = author.value.trim() || S.user.name;
        store.set('name', authorName);
        try {
          await S.data.saveReview({
            placeId: String(place.id), placeName: name, author: authorName, rating,
            text: text.value.trim(), menu: menu.value.trim(),
            tags: C.TAGS.filter((t) => tags.has(t)), meals: C.MEALS.filter((m) => meals.has(m)),
            photos, photosChanged, prevPhotoCount: existing ? existing.photoCount : 0, existing: !!existing,
          });
          if (place.x && place.y) S.placeCache.set(String(place.id), place);
          closeModal();
          toast(existing ? '수정했어요!' : '리뷰를 올렸어요!');
          await refreshReviews();
          const g = S.places.get(String(place.id));
          const v = g && view(g);
          if (v && v.place) openPlaceCard(v);
        } catch (e2) {
          saveBtn.disabled = false;
          saveBtn.textContent = existing ? '수정 완료' : '리뷰 올리기';
          err.textContent = /permission/i.test(String(e2.code || e2.message)) ? '저장 권한이 없어요. 멤버인지 확인해 주세요.' : '저장하지 못했어요: ' + (e2.code || e2.message);
        }
      },
    },
      sheetHead(existing ? '내 리뷰 수정' : '리뷰 쓰기', name),
      h('div', { class: 'sh-body' },
        h('div', { class: 'field' }, h('span', { class: 'lbl', text: '별점' }), starPicker(rating, (v) => { rating = v; })),
        h('div', { class: 'field' }, h('span', { class: 'lbl', text: '언제 가면 좋아요?' }), chipGroup(C.MEALS, meals, '추천 시간')),
        h('div', { class: 'field' }, h('span', { class: 'lbl', text: '이런 점이 좋아요' }), chipGroup(C.TAGS, tags, '좋은 점')),
        h('label', { class: 'field' }, h('span', { class: 'lbl', text: '추천 메뉴' }), menu),
        h('label', { class: 'field' }, h('span', { class: 'lbl', text: '리뷰' }), text),
        h('div', { class: 'field' }, h('span', { class: 'lbl', text: '사진 (최대 ' + MAXP + '장)' }), photoRow, file),
        h('label', { class: 'field' }, h('span', { class: 'lbl', text: '표시할 이름' }), author),
        err),
      h('div', { class: 'sh-foot' }, saveBtn)
    );
    openModal(form, 'tall');
  }

  // ---------- 필터 · 목록 ----------
  function authorList() {
    const m = new Map();
    S.reviews.slice().sort((a, b) => a.updatedAt - b.updatedAt).forEach((r) => {
      const a = m.get(r.uid) || { uid: r.uid, name: r.author, n: 0 };
      a.name = r.author || a.name;
      a.n += 1;
      m.set(r.uid, a);
    });
    return [...m.values()].sort((a, b) => b.n - a.n);
  }
  function renderAuthors() {
    const sel = $('#authorSel');
    const list = authorList();
    if (S.author && !list.some((a) => a.uid === S.author)) S.author = '';
    sel.replaceChildren(h('option', { value: '', text: '모든 작성자' }),
      ...list.map((a) => h('option', { value: a.uid, text: a.name + ' (' + a.n + ')' })));
    sel.value = S.author;
  }
  function applyFilters() {
    closePopup();
    drawPins();
    refreshGray();
    renderList();
  }
  const lastAt = (v) => Math.max(0, ...v.rs.map((r) => r.updatedAt || r.createdAt || 0));
  // 추억의 가게: 리뷰는 있는데 카카오 지도에서 더 이상 찾을 수 없는 곳 (폐업·이름 변경 의심)
  // 위치를 저장하지 않으니 지도에는 원래 안 나오고, 목록에서도 "추억의 가게" 창 안에서만 보인다
  function goneList() {
    return [...S.places.values()].map(view).filter((v) => v && v.g.place === null && tierOk(v)).sort((a, b) => lastAt(b) - lastAt(a));
  }
  function menuLine(kind, menus) {
    if (!kind && !menus.length) return null;
    return h('span', { class: 'menu-line' },
      kind ? h('b', { class: 'kind', text: kind }) : null,
      menus.length ? h('span', { text: (kind ? ' · ' : '') + '메뉴: ' + menus.join(', ') }) : null);
  }
  function renderList() {
    const live = [...S.places.values()].map(view)
      .filter((v) => v && v.g.place !== null && (!v.place || S.cats[v.cat]) && tierOk(v));
    const gone = goneList();
    $('#count').textContent = String(live.filter((v) => v.place).length);
    const ol = $('#list');
    if (!live.length && !gone.length) {
      ol.replaceChildren(h('li', { class: 'empty', text: S.reviews.length ? '조건에 맞는 리뷰가 없어요.' : '아직 리뷰가 없어요. 지도를 확대해서 가 본 가게를 누르고 "리뷰 쓰기"를 눌러보세요.' }));
      return;
    }
    live.sort((a, b) => (!a.place) - (!b.place) || b.avg - a.avg || b.count - a.count);
    const items = live.map((v) => {
      const { tags, menus } = summaryBits(v.rs);
      return h('li', null, h('button', { type: 'button', onclick: () => focusPlace(v) },
        h('span', { class: 'row' },
          h('strong', null, h('i', { class: 'swatch ' + tier(v.avg) }), v.g.name),
          h('span', { class: 'stars', text: '★ ' + fmt1(v.avg) + ' (' + v.count + ')' })),
        menuLine(v.place ? shortCat(v.place.category_name) : '', menus),
        tags.length ? h('span', { class: 'sub', text: tags.map((t) => t.name).join(' · ') }) : null,
        v.g.place === 'error' ? h('span', { class: 'warn', text: '확인 필요 · 위치 검색 중 오류가 났어요. 새로고침해 보세요.' }) : null));
    });
    if (!live.length) items.push(h('li', { class: 'empty', text: '조건에 맞는 리뷰 가게가 없어요.' }));
    if (live.some((v) => v.place)) {
      items.push(h('li', { class: 'mem-entry' }, h('button', { type: 'button', onclick: openNaverExport },
        h('span', { class: 'row' }, h('strong', { text: '네이버 지도로 옮기기' }), h('span', { class: 'chev', text: '›' })),
        h('span', { class: 'sub', text: '초록·노랑·빨강별로 네이버 저장 폴더에 옮겨 담기' }))));
    }
    if (gone.length) {
      items.push(h('li', { class: 'mem-entry' }, h('button', { type: 'button', onclick: openMemories },
        h('span', { class: 'row' }, h('strong', { text: '추억의 가게 (' + gone.length + ')' }), h('span', { class: 'chev', text: '›' })),
        h('span', { class: 'sub', text: '지도에서 사라진, 우리가 리뷰했던 가게들' }))));
    }
    ol.replaceChildren(...items);
  }
  function openMemories() {
    toggleSheet(false);
    const list = goneList();
    openModal(h('div', { class: 'sheet' },
      sheetHead('추억의 가게 (' + list.length + ')', '지도에서 더 이상 찾을 수 없는 가게예요. 폐업했거나 이름이 바뀌었을 수 있어요. 리뷰와 사진은 그대로 남아 있어요.'),
      h('div', { class: 'sh-body' }, list.length
        ? h('ol', { class: 'mem-list' }, list.map((v) => {
          const { menus } = summaryBits(v.rs);
          const t = lastAt(v);
          return h('li', { class: 'gone' }, h('button', { type: 'button', onclick: () => openReviews(v.g) },
            h('span', { class: 'row' },
              h('strong', null, h('i', { class: 'swatch' }), v.g.name),
              h('span', { class: 'stars', text: '★ ' + fmt1(v.avg) + ' (' + v.count + ')' })),
            menuLine('', menus),
            t ? h('span', { class: 'sub', text: '마지막 리뷰 ' + md(t) }) : null));
        }))
        : h('p', { class: 'muted', text: '아직 사라진 가게가 없어요.' }))));
  }
  // 네이버 지도로 옮기기: 네이버엔 저장 목록에 넣는 공개 기능이 없어서, 가게를 하나씩 열어 직접 저장하게 돕는다
  // 옮긴 표시는 이 기기에만 남는다 (장소 ID만 저장)
  const MOVED_KEY = 'naver.moved';
  function movedSet() { try { return new Set(JSON.parse(store.get(MOVED_KEY) || '[]').map(String)); } catch (e) { return new Set(); } }
  function saveMoved(set) { store.set(MOVED_KEY, JSON.stringify([...set])); }
  function openNaverExport() {
    toggleSheet(false);
    const moved = movedSet();
    const all = [...S.places.values()].map(view).filter((v) => v && v.place && S.cats[v.cat]);
    const progress = h('p', { class: 'nx-progress' });
    const update = () => {
      const n = all.filter((v) => moved.has(String(v.g.placeId))).length;
      progress.textContent = all.length + '곳 중 ' + n + '곳 옮김';
    };
    const section = (t) => {
      const info = TIER_INFO[t];
      const list = all.filter((v) => tier(v.avg) === t).sort((a, b) => b.avg - a.avg || b.count - a.count);
      return h('section', { class: 'nx-sec' },
        h('h3', { class: 'nx-head' }, h('i', { class: 'swatch ' + t }), info.color + ' · ' + info.label() + ' (' + list.length + '곳)'),
        h('p', { class: 'sub', text: '네이버 폴더 이름 예: 야르 ' + info.color }),
        list.length ? h('ul', { class: 'nx-list' }, list.map((v) => {
          const id = String(v.g.placeId);
          const box = h('input', { type: 'checkbox', 'aria-label': v.g.name + ' 옮김 표시' });
          box.checked = moved.has(id);
          const li = h('li', { class: box.checked ? 'done' : null },
            h('label', { class: 'nx-check' }, box,
              h('span', { class: 'nx-name', text: v.g.name }),
              h('span', { class: 'stars', text: '★ ' + fmt1(v.avg) })),
            h('a', { class: 'btn naver small', href: naverUrl(v.g.name, v.place), target: '_blank', rel: 'noopener', text: '네이버에서 열기' }));
          box.addEventListener('change', () => {
            if (box.checked) moved.add(id); else moved.delete(id);
            saveMoved(moved);
            li.classList.toggle('done', box.checked);
            update();
          });
          return li;
        })) : h('p', { class: 'muted', text: '이 구간의 가게는 아직 없어요.' }));
    };
    let armed = false;
    const reset = h('button', {
      class: 'btn wide', type: 'button', text: '옮김 표시 모두 지우기',
      onclick: (e) => {
        if (!armed) { armed = true; e.currentTarget.textContent = '한 번 더 누르면 지워요'; return; }
        saveMoved(new Set());
        openNaverExport();
      },
    });
    const who = S.author ? (authorList().find((a) => a.uid === S.author) || {}).name : '';
    openModal(h('div', { class: 'sheet' },
      sheetHead('네이버 지도로 옮기기', '네이버 지도에 폴더 3개(야르 초록·노랑·빨강)를 먼저 만들고, 가게마다 [네이버에서 열기] → 저장 → 폴더 고르기 → 여기서 체크하세요.'
        + (who ? ' 지금은 ' + who + ' 님 리뷰 기준이에요.' : '')),
      h('div', { class: 'sh-body' }, progress, TIERS.map(section)),
      h('div', { class: 'sh-foot' }, reset)), 'tall');
    update();
  }
  function focusPlace(v) {
    toggleSheet(false);
    if (!v.place || !S.map) { openReviews(v.g); return; }
    if (S.seg === 'new') setSeg('all');
    S.map.setLevel(Math.min(S.map.getLevel(), C.LABEL_MAX_LEVEL));
    drawPins();
    openPlaceCard(v);
  }
  function toggleSheet(open) {
    $('#sheet').hidden = !open;
    $('#listBtn').setAttribute('aria-expanded', String(open));
  }
  function setSeg(f) {
    S.seg = f;
    if (f === 'new' && S.rating) { S.rating = ''; $('#ratingSel').value = ''; } // 안 가본 곳엔 평점이 없음
    document.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.f === f)));
    applyFilters();
  }
  function bindUI() {
    document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => setSeg(b.dataset.f)));
    document.querySelectorAll('.chip[data-cat]').forEach((b) => b.addEventListener('click', () => {
      const k = b.dataset.cat;
      const other = k === 'FD6' ? 'CE7' : 'FD6';
      if (S.cats[k] && !S.cats[other]) { toast('하나는 켜져 있어야 해요'); return; }
      S.cats[k] = !S.cats[k];
      b.setAttribute('aria-pressed', String(S.cats[k]));
      applyFilters();
    }));
    $('#authorSel').addEventListener('change', (e) => { S.author = e.target.value; applyFilters(); });
    const rsel = $('#ratingSel');
    rsel.replaceChildren(h('option', { value: '', text: '모든 평점' }),
      ...TIERS.map((t) => h('option', { value: t, text: TIER_INFO[t].emoji + ' ' + TIER_INFO[t].label() })));
    rsel.addEventListener('change', (e) => {
      S.rating = e.target.value;
      if (S.rating && S.seg === 'new') setSeg('all'); else applyFilters();
    });
    $('#authBtn').addEventListener('click', openAccount);
    $('#listBtn').addEventListener('click', () => toggleSheet($('#sheet').hidden));
    $('#sheetClose').addEventListener('click', () => toggleSheet(false));
    $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
    $('#viewer').addEventListener('click', (e) => { if (e.target.id === 'viewer') $('#viewer').hidden = true; });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!$('#viewer').hidden) { $('#viewer').hidden = true; return; }
      closeModal(); toggleSheet(false); closePopup();
    });
  }

  boot();
})();
