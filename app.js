/* 대연동 맛집 지도 — 1단계 (보기 전용 + 편집 모드)
 *
 * 회색 점: 지도를 움직일 때마다 카카오에서 그때그때 받아오는 주변 음식점 (저장하지 않음)
 * 색깔 핀: reviews.json에 적어 둔 우리 리뷰
 * 둘은 카카오 "장소 ID"로 맞춰 보고, 리뷰가 있는 곳은 회색 점 대신 색깔 핀으로 그린다.
 *
 * 편집 모드: 주소 끝에 #edit 를 붙여서 열면 핀마다 "리뷰 쓰기/수정" 버튼이 생긴다.
 *   저장하면 새 reviews.json 내용이 통째로 복사되고, GitHub 편집 화면에 붙여넣기만 하면 된다.
 *   (#edit 는 버튼을 보여주는 스위치일 뿐, 실제로 저장할 수 있는 건 GitHub 저장소 주인뿐)
 */

// ===== 설정: 보통 여기만 바꾸면 돼요 =====
const CONFIG = {
  KAKAO_JS_KEY: 'e6780ae736877239c9ca8b2b487d616d', // 카카오 "JavaScript 키" (공개돼도 되는 키. REST API 키·어드민 키는 절대 X)
  GITHUB_REPO: 'Jaemin-8P/busan-food-map',           // 편집 모드에서 열 GitHub 저장소
  CENTER: { lat: 35.137569, lng: 129.100545 },       // 처음 보이는 곳: 경성대·부경대역
  START_LEVEL: 4,      // 처음 확대 정도 (1이 가장 확대, 숫자가 클수록 넓게)
  GRAY_MAX_LEVEL: 4,   // 이 숫자 이하로 확대했을 때만 회색 점을 보여줌
  REVIEW_RADIUS: 3000, // 리뷰 가게를 찾을 반경 (m, 기준: CENTER)
  CATEGORIES: ['FD6'], // 회색 점 종류. FD6 = 음식점, CE7 = 카페 → 카페도 보려면 ['FD6', 'CE7']
  MAX_SPLIT: 2,        // 가게가 45곳 넘게 몰린 칸을 최대 몇 번까지 4등분해서 다시 찾을지
};

(function () {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const S = {
    map: null,          // 카카오 지도
    ps: null,           // 카카오 장소 검색
    popup: null,        // 핀 눌렀을 때 뜨는 카드
    filter: 'all',      // 'all' | 'ours' | 'new'
    raw: [],            // reviews.json 원본 (저장할 때 이걸 다시 파일로 만든다)
    rawOk: true,        // reviews.json을 제대로 읽었는지 (깨졌으면 편집 금지: 덮어쓰면 데이터가 날아감)
    reviews: [],        // 화면용: 원본 + 찾은 위치
    reviewedIds: new Set(),
    gray: new Map(),    // 장소 ID -> { ov, place }
    pins: [],           // { ov, r }
    gen: 0,             // 오래된 검색 결과 무시용 번호
    timer: null,
    edit: false,        // 편집 모드
    dirty: false,       // GitHub에 아직 안 올린 변경이 있는지
  };

  // ---------- 작은 도우미 ----------
  // 화면 요소를 만들 때 innerHTML을 쓰지 않는다: 가게 이름·리뷰에 이상한 코드가 섞여 있어도 글자로만 보이게 (XSS 방지)
  function h(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v);
    }
    for (const kid of kids) if (kid != null && kid !== false && kid !== '') n.append(kid);
    return n;
  }
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast.t);
    toast.t = setTimeout(() => { t.hidden = true; }, 2400);
  }
  function notice(title, body) {
    const n = $('#notice');
    n.replaceChildren(
      h('strong', { text: title }),
      h('p', { text: body }),
      h('button', { type: 'button', text: '닫기', onclick: () => { n.hidden = true; } })
    );
    n.hidden = false;
  }
  function hint(msg) {
    const el = $('#hint');
    el.textContent = msg || '';
    el.hidden = !msg;
  }
  const store = {
    get: (k) => { try { return localStorage.getItem('fm.' + k) || ''; } catch (e) { return ''; } },
    set: (k, v) => { try { localStorage.setItem('fm.' + k, v); } catch (e) { /* 저장 못 해도 괜찮음 */ } },
  };
  const pos = (p) => new kakao.maps.LatLng(Number(p.y), Number(p.x));
  const shortCat = (c) => String(c || '').split('>').map((s) => s.trim()).filter(Boolean).pop() || '';
  const addrOf = (p) => (p && (p.road_address_name || p.address_name)) || '';
  // 네이버 검색어: "가게 이름 + 동 이름" (예: 돼지국밥집 대연동).
  // 도로명(용소로 등)보다 동 이름이 네이버에서 더 잘 맞는다. 동을 모르면 "부산 남구".
  function dongOf(p) {
    const parts = String((p && p.address_name) || '').split(' ');
    const dong = parts.find((w, i) => i >= 2 && /[동읍면가리]$/.test(w));
    return dong || '부산 남구';
  }
  const naverUrl = (name, place) => 'https://map.naver.com/p/search/' + encodeURIComponent(name + ' ' + dongOf(place));
  const kakaoUrl = (p) => (p && p.place_url ? String(p.place_url).replace(/^http:/, 'https:') : null);
  const stars = (v) => (Number(v) > 0 ? '★ ' + Number(v).toFixed(1) : '');
  function today() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  // ---------- 시작 ----------
  function boot() {
    bindUI();
    setEditMode(location.hash === '#edit');
    if (!CONFIG.KAKAO_JS_KEY || CONFIG.KAKAO_JS_KEY.startsWith('PASTE_')) {
      notice('카카오 키를 넣어주세요', 'app.js 맨 위 KAKAO_JS_KEY 따옴표 안에 카카오 JavaScript 키를 붙여넣으면 지도가 떠요.');
      return;
    }
    const s = document.createElement('script');
    s.src = 'https://dapi.kakao.com/v2/maps/sdk.js?appkey=' + encodeURIComponent(CONFIG.KAKAO_JS_KEY) +
      '&libraries=services&autoload=false';
    s.onload = () => (window.kakao && kakao.maps ? kakao.maps.load(start) : failLoad());
    s.onerror = failLoad;
    document.head.append(s);
  }
  function failLoad() {
    notice('지도를 불러오지 못했어요',
      '① JavaScript 키가 맞는지 ② 카카오 개발자 사이트의 JavaScript SDK 도메인에 이 사이트 주소(https://아이디.github.io)가 등록됐는지 ③ 카카오맵 사용 설정이 ON인지 확인해 주세요.');
  }

  function start() {
    const center = new kakao.maps.LatLng(CONFIG.CENTER.lat, CONFIG.CENTER.lng);
    S.map = new kakao.maps.Map($('#map'), { center, level: CONFIG.START_LEVEL });
    S.map.addControl(new kakao.maps.ZoomControl(), kakao.maps.ControlPosition.RIGHT);
    S.ps = new kakao.maps.services.Places();
    S.popup = new kakao.maps.CustomOverlay({ position: center, clickable: true, yAnchor: 1, zIndex: 10 });
    kakao.maps.event.addListener(S.map, 'idle', () => {
      clearTimeout(S.timer);
      S.timer = setTimeout(refreshGray, 350);
    });
    kakao.maps.event.addListener(S.map, 'click', closePopup);
    loadReviews();
    refreshGray();
  }

  // ---------- 우리 리뷰 (색깔 핀) ----------
  async function loadReviews() {
    let list = [];
    try {
      const res = await fetch('reviews.json', { cache: 'no-store' });
      if (!res.ok) throw new Error('파일을 찾을 수 없어요 (' + res.status + ')');
      const text = await res.text();
      try { list = JSON.parse(text); } catch (e) {
        throw new Error('형식이 깨졌어요. 쉼표·따옴표·괄호를 확인해 주세요. (' + e.message + ')');
      }
      if (!Array.isArray(list)) throw new Error('맨 바깥이 [ ] 대괄호여야 해요.');
    } catch (e) {
      notice('reviews.json을 읽지 못했어요', e.message);
      list = [];
      S.rawOk = false;
    }
    S.raw = list;
    const valid = list.filter((r) => r && typeof r === 'object' && r.name);
    S.reviews = await Promise.all(valid.map(resolveReview));
    afterReviewsChanged();
  }

  // 리뷰에 적힌 가게를 카카오에서 찾아 위치를 얻는다 (좌표는 저장하지 않고 매번 찾음).
  // id가 있으면 그 id와 같은 곳만 인정, 없으면 이름으로 찾은 첫 번째 결과를 씀.
  function resolveReview(r) {
    return new Promise((resolve) => {
      const { Status } = kakao.maps.services;
      const want = r.id != null && String(r.id).trim() !== '' ? String(r.id).trim() : null;
      const base = { ...r, raw: r };
      let page = 1;
      S.ps.keywordSearch(String(r.name), (data, status, pg) => {
        if (status === Status.OK) {
          if (!want) return resolve({ ...base, place: data[0], status: 'auto' });
          const hit = data.find((d) => String(d.id) === want);
          if (hit) return resolve({ ...base, place: hit, status: 'ok' });
          if (pg && pg.hasNextPage && page < 3) { page += 1; return pg.nextPage(); }
          return resolve({ ...base, place: null, status: 'missing' });
        }
        if (status === Status.ZERO_RESULT) return resolve({ ...base, place: null, status: 'missing' });
        return resolve({ ...base, place: null, status: 'error' });
      }, {
        location: new kakao.maps.LatLng(CONFIG.CENTER.lat, CONFIG.CENTER.lng),
        radius: CONFIG.REVIEW_RADIUS,
      });
    });
  }

  function afterReviewsChanged() {
    S.reviewedIds = new Set(S.reviews.filter((r) => r.place).map((r) => String(r.place.id)));
    drawPins();
    renderList();
    refreshGray();
  }

  function drawPins() {
    S.pins.forEach((p) => p.ov.setMap(null));
    S.pins = [];
    for (const r of S.reviews) {
      if (!r.place) continue;
      const name = String(r.name);
      const label = name.length > 8 ? name.slice(0, 8) + '…' : name;
      const content = h('div', { class: 'pinwrap' },
        h('button', {
          class: 'pin', type: 'button', 'aria-label': name + ' 리뷰 보기',
          onclick: (e) => { e.stopPropagation(); openReview(r); },
        }, h('span', { text: label }), stars(r.rating) ? h('b', { text: stars(r.rating) }) : null),
        h('span', { class: 'tip' })
      );
      const ov = new kakao.maps.CustomOverlay({ position: pos(r.place), content, clickable: true, yAnchor: 1, zIndex: 5 });
      S.pins.push({ ov, r });
    }
    showPins();
  }
  function showPins() {
    const on = S.filter !== 'new';
    S.pins.forEach((p) => p.ov.setMap(on && S.map ? S.map : null));
  }

  // ---------- 주변 음식점 (회색 점) ----------
  // 카카오 검색은 한 번에 최대 45곳까지만 준다.
  // 그래서 45곳이 넘게 몰린 칸만 4등분해서 다시 찾는다 (한산한 곳은 한 번이면 끝 → 호출 수 절약).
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
    if (S.filter === 'ours') { clearGray(); hint(''); return; }
    if (S.map.getLevel() > CONFIG.GRAY_MAX_LEVEL) {
      clearGray();
      hint('조금 더 확대하면 주변 음식점이 회색 점으로 보여요');
      return;
    }
    hint('');
    const { Status } = kakao.maps.services;
    const found = new Map();
    let pending = 0;
    let capped = false;
    const finish = () => {
      pending -= 1;
      if (pending === 0) {
        applyGray(found);
        if (capped) hint('음식점이 아주 많은 곳이라 일부만 보여요. 더 확대해 보세요');
      }
    };
    const search = (code, bounds, depth) => {
      pending += 1;
      let page = 1;
      S.ps.categorySearch(code, (data, status, pg) => {
        if (gen !== S.gen) return; // 그사이 지도를 또 움직였으면 이 결과는 버림
        if (status === Status.OK) {
          data.forEach((d) => found.set(String(d.id), d));
          const total = pg && pg.totalCount != null ? pg.totalCount : data.length;
          if (page === 1 && total > 45 && depth < CONFIG.MAX_SPLIT) {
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
    const view = S.map.getBounds();
    CONFIG.CATEGORIES.forEach((code) => search(code, view, 0));
  }
  function applyGray(found) {
    for (const [id, m] of S.gray) {
      if (!found.has(id) || S.reviewedIds.has(id)) { m.ov.setMap(null); S.gray.delete(id); }
    }
    for (const [id, place] of found) {
      if (S.reviewedIds.has(id) || S.gray.has(id)) continue; // 리뷰 있는 곳은 색깔 핀이 대신함
      const dot = h('button', {
        class: 'dot', type: 'button', 'aria-label': place.place_name,
        onclick: (e) => { e.stopPropagation(); openPlace(place); },
      });
      const ov = new kakao.maps.CustomOverlay({ position: pos(place), content: dot, clickable: true, zIndex: 1 });
      ov.setMap(S.map);
      S.gray.set(id, { ov, place });
    }
  }
  function clearGray() {
    S.gray.forEach((m) => m.ov.setMap(null));
    S.gray.clear();
  }

  // ---------- 카드 (핀 눌렀을 때) ----------
  function closePopup() { if (S.popup) S.popup.setMap(null); }
  function openPopup(place, card, onPin) {
    S.popup.setContent(h('div', { class: onPin ? 'pop on-pin' : 'pop' }, card));
    S.popup.setPosition(pos(place));
    S.popup.setMap(S.map);
    S.map.panTo(pos(place));
  }
  function closeBtn() {
    return h('button', { class: 'x', type: 'button', 'aria-label': '닫기', text: '×', onclick: closePopup });
  }
  function actions(name, place, extra) {
    const kurl = kakaoUrl(place);
    return h('div', { class: 'actions' },
      h('a', { class: 'naver', href: naverUrl(name, place), target: '_blank', rel: 'noopener', text: '네이버 지도' }),
      kurl ? h('a', { href: kurl, target: '_blank', rel: 'noopener', text: '카카오맵' }) : null,
      extra || null
    );
  }
  function editBtn(label, fn) {
    return h('button', { type: 'button', class: 'write', text: label, onclick: fn });
  }
  function openReview(r) {
    const p = r.place;
    const card = h('div', { class: 'card' },
      closeBtn(),
      h('h3', { text: String(r.name) }),
      h('div', { class: 'meta' },
        stars(r.rating) ? h('span', { class: 'stars', text: stars(r.rating) }) : null,
        r.by ? (stars(r.rating) ? ' · ' : '') + String(r.by) + ' 추천' : null),
      r.review ? h('p', { text: String(r.review) }) : null,
      r.menu ? h('p', null, h('b', { text: '추천 메뉴 ' }), String(r.menu)) : null,
      S.edit && r.status === 'auto'
        ? h('p', { class: 'note', text: '이름으로 찾은 위치예요. 다른 가게라면 이 리뷰를 지우고, 맞는 회색 점에서 다시 써주세요.' })
        : null,
      actions(String(r.name), p, S.edit ? editBtn('리뷰 수정', () => openForm(p, r)) : null)
    );
    openPopup(p, card, true);
  }
  function openPlace(p) {
    const card = h('div', { class: 'card' },
      closeBtn(),
      h('h3', { text: String(p.place_name) }),
      h('div', { class: 'meta', text: [shortCat(p.category_name), addrOf(p)].filter(Boolean).join(' · ') }),
      h('p', { class: 'muted', text: '아직 우리 리뷰가 없는 곳이에요.' }),
      actions(String(p.place_name), p, S.edit ? editBtn('리뷰 쓰기', () => openForm(p, null)) : null)
    );
    openPopup(p, card, false);
  }

  // ---------- 편집 모드: 리뷰 쓰기·수정·삭제 ----------
  function setEditMode(on) {
    S.edit = on;
    $('#editBadge').hidden = !on;
    closePopup();
    renderPending();
  }
  function openModal(content) {
    const m = $('#modal');
    m.replaceChildren(h('div', { class: 'modal-card', role: 'dialog', 'aria-modal': 'true' }, content));
    m.hidden = false;
    const first = m.querySelector('input, textarea, button');
    if (first) first.focus();
  }
  function closeModal() { $('#modal').hidden = true; }

  function field(label, input) {
    return h('label', { class: 'field' }, h('span', { text: label }), input);
  }
  function openForm(place, existing) {
    if (!S.rawOk) {
      toast('reviews.json이 깨져 있어서 편집할 수 없어요. GitHub에서 먼저 고쳐주세요');
      return;
    }
    closePopup();
    const name = existing ? String(existing.name) : String(place.place_name);
    let rating = existing && Number(existing.rating) > 0 ? Number(existing.rating) : 4;
    const out = h('output', { class: 'stars big', text: stars(rating) });
    const range = h('input', {
      type: 'range', min: '0.5', max: '5', step: '0.5', value: String(rating), 'aria-label': '별점',
      oninput: (e) => { rating = Number(e.target.value); out.textContent = stars(rating); },
    });
    const review = h('textarea', { rows: '3', maxlength: '120', placeholder: '예: 국물이 진하고 양 많음' });
    review.value = existing && existing.review ? String(existing.review) : '';
    const menu = h('input', { type: 'text', maxlength: '40', placeholder: '예: 돼지국밥' });
    menu.value = existing && existing.menu ? String(existing.menu) : '';
    const by = h('input', { type: 'text', maxlength: '20', placeholder: '예: 재민' });
    by.value = existing && existing.by ? String(existing.by) : store.get('by');

    let armed = false; // 삭제는 두 번 눌러야 됨
    const del = existing ? h('button', {
      type: 'button', class: 'danger', text: '삭제',
      onclick: (e) => {
        if (!armed) { armed = true; e.currentTarget.textContent = '한 번 더 누르면 삭제'; return; }
        removeReview(existing);
      },
    }) : null;

    const form = h('form', {
      class: 'form',
      onsubmit: (e) => {
        e.preventDefault();
        saveReview(place, existing, {
          rating,
          review: review.value.trim(),
          menu: menu.value.trim(),
          by: by.value.trim(),
        });
      },
    },
      h('h2', { text: (existing ? '리뷰 수정' : '리뷰 쓰기') }),
      h('p', { class: 'form-place', text: name }),
      h('div', { class: 'field' }, h('span', null, '별점 ', out), range),
      field('한 줄 평', review),
      field('추천 메뉴', menu),
      field('추천한 사람', by),
      h('div', { class: 'form-actions' },
        del,
        h('button', { type: 'button', text: '취소', onclick: closeModal }),
        h('button', { type: 'submit', class: 'primary', text: '저장' }))
    );
    openModal(form);
  }

  function saveReview(place, existing, data) {
    if (data.by) store.set('by', data.by);
    if (existing) {
      const raw = existing.raw;
      Object.assign(raw, data, { date: today() });
      if (!raw.id && existing.place) raw.id = String(existing.place.id); // 이름으로 찾았던 곳은 이번에 id를 박아둠
      Object.assign(existing, raw, { status: existing.place ? 'ok' : existing.status });
    } else {
      const raw = { id: String(place.id), name: String(place.place_name), ...data, date: today() };
      S.raw.push(raw);
      S.reviews.push({ ...raw, raw, place, status: 'ok' });
    }
    S.dirty = true;
    afterReviewsChanged();
    closeModal();
    showSavePanel();
  }
  function removeReview(existing) {
    S.raw = S.raw.filter((x) => x !== existing.raw);
    S.reviews = S.reviews.filter((x) => x !== existing);
    S.dirty = true;
    afterReviewsChanged();
    closeModal();
    showSavePanel();
  }

  // reviews.json 전체를 한 가게당 한 줄로 보기 좋게 만든다
  function toJsonText() {
    const order = ['id', 'name', 'rating', 'review', 'menu', 'by', 'date'];
    const line = (o) => {
      if (!o || typeof o !== 'object') return '  ' + JSON.stringify(o);
      const keys = [...order.filter((k) => k in o), ...Object.keys(o).filter((k) => !order.includes(k))];
      return '  { ' + keys.map((k) => JSON.stringify(k) + ': ' + JSON.stringify(o[k])).join(', ') + ' }';
    };
    return S.raw.length ? '[\n' + S.raw.map(line).join(',\n') + '\n]\n' : '[]\n';
  }
  function editUrl() {
    return 'https://github.com/' + CONFIG.GITHUB_REPO + '/edit/main/reviews.json';
  }
  function showSavePanel() {
    const text = toJsonText();
    const ta = h('textarea', { class: 'copy', readonly: '', rows: '6', 'aria-label': '새 reviews.json 내용' });
    ta.value = text;
    const status = h('li', { text: '새 reviews.json 내용을 복사하는 중…' });
    const panel = h('div', { class: 'form' },
      h('h2', { text: '마지막 단계: GitHub에 저장' }),
      h('ol', { class: 'steps' },
        status,
        h('li', null, h('a', { class: 'primary-link', href: editUrl(), target: '_blank', rel: 'noopener', text: 'GitHub 편집 화면 열기' })),
        h('li', null, '거기서 ', h('kbd', { text: 'Ctrl+A' }), ' → ', h('kbd', { text: 'Ctrl+V' }), ' → ', h('b', { text: 'Commit changes' }))),
      h('details', null, h('summary', { text: '복사된 내용 보기' }), ta),
      h('p', { class: 'muted', text: '커밋하기 전에 이 페이지를 새로고침하면 방금 바꾼 내용은 사라져요. 커밋하고 잠시 뒤 새로고침하면 친구들에게도 보여요.' }),
      h('div', { class: 'form-actions' },
        h('button', { type: 'button', text: '다시 복사', onclick: () => copyText(text, status) }),
        h('button', { type: 'button', class: 'primary', text: '커밋했어요', onclick: () => { S.dirty = false; renderPending(); closeModal(); toast('좋아요! 잠시 뒤 새로고침하면 반영돼요'); } }))
    );
    openModal(panel);
    copyText(text, status);
    renderPending();
  }
  function copyText(text, statusEl) {
    // 저장 버튼을 누른 그 순간에 바로 호출된다 (브라우저가 클릭 직후에만 복사를 허락함)
    if (!navigator.clipboard || !navigator.clipboard.writeText) {
      statusEl.textContent = '자동 복사가 안 돼요. 아래 "복사된 내용 보기"를 펼쳐서 직접 전부 복사해 주세요.';
      return;
    }
    navigator.clipboard.writeText(text).then(
      () => { statusEl.textContent = '새 reviews.json 내용을 복사했어요. ✓'; },
      () => { statusEl.textContent = '자동 복사가 안 돼요. 아래 "복사된 내용 보기"를 펼쳐서 직접 전부 복사해 주세요.'; }
    );
  }
  function renderPending() {
    const bar = $('#pending');
    bar.hidden = !(S.edit && S.dirty);
  }

  // ---------- 필터 · 목록 ----------
  function setFilter(f) {
    S.filter = f;
    document.querySelectorAll('.filters button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.f === f)));
    closePopup();
    showPins();
    refreshGray();
  }
  function renderList() {
    $('#count').textContent = String(S.reviews.length);
    const ol = $('#list');
    if (!S.reviews.length) {
      ol.replaceChildren(h('li', { class: 'empty', text: '아직 리뷰가 없어요. 지도를 확대해서 가 본 가게의 회색 점을 눌러보세요.' }));
      return;
    }
    const sorted = [...S.reviews].sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0));
    ol.replaceChildren(...sorted.map((r) => h('li', null,
      h('button', { type: 'button', onclick: () => focusReview(r) },
        h('span', { class: 'row' },
          h('strong', { text: String(r.name) }),
          stars(r.rating) ? h('span', { class: 'stars', text: stars(r.rating) }) : null),
        r.review ? h('span', { class: 'sub', text: String(r.review) }) : null,
        r.status === 'missing' ? h('span', { class: 'warn', text: '확인 필요 · 카카오에서 찾을 수 없어요. 폐업했거나 이름이 바뀌었을 수 있어요.' }) : null,
        r.status === 'error' ? h('span', { class: 'warn', text: '확인 필요 · 검색 중 오류가 났어요. 새로고침해 보세요.' }) : null,
        S.edit && r.status === 'auto' ? h('span', { class: 'tag', text: '이름으로 찾은 위치' }) : null
      ),
      S.edit && !r.place ? h('button', { type: 'button', class: 'mini danger', text: '이 리뷰 삭제', onclick: () => openDeleteOnly(r) }) : null
    )));
  }
  function openDeleteOnly(r) {
    toggleSheet(false);
    openModal(h('div', { class: 'form' },
      h('h2', { text: '리뷰 삭제' }),
      h('p', { class: 'form-place', text: String(r.name) }),
      h('p', { class: 'muted', text: '지도에서 찾을 수 없는 가게예요. 리뷰를 지울까요?' }),
      h('div', { class: 'form-actions' },
        h('button', { type: 'button', class: 'danger', text: '삭제', onclick: () => removeReview(r) }),
        h('button', { type: 'button', text: '취소', onclick: closeModal }))));
  }
  function focusReview(r) {
    if (!r.place || !S.map) { toast('지도에 표시할 위치가 없어요'); return; }
    toggleSheet(false);
    if (S.filter === 'new') setFilter('all');
    S.map.setLevel(3);
    openReview(r);
  }
  function toggleSheet(open) {
    $('#sheet').hidden = !open;
    $('#listBtn').setAttribute('aria-expanded', String(open));
  }
  function bindUI() {
    document.querySelectorAll('.filters button').forEach((b) => b.addEventListener('click', () => setFilter(b.dataset.f)));
    $('#listBtn').addEventListener('click', () => toggleSheet($('#sheet').hidden));
    $('#sheetClose').addEventListener('click', () => toggleSheet(false));
    $('#pendingBtn').addEventListener('click', showSavePanel);
    $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { closeModal(); toggleSheet(false); closePopup(); }
    });
    window.addEventListener('hashchange', () => { setEditMode(location.hash === '#edit'); renderList(); });
    window.addEventListener('beforeunload', (e) => {
      if (S.dirty) { e.preventDefault(); e.returnValue = ''; }
    });
  }

  boot();
})();
