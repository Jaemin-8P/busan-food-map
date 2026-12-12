/* 대연동 맛집 지도 — 1단계 (보기 전용)
 *
 * 회색 점: 지도를 움직일 때마다 카카오에서 그때그때 받아오는 주변 음식점 (저장하지 않음)
 * 색깔 핀: reviews.json에 적어 둔 우리 리뷰
 * 둘은 카카오 "장소 ID"로 맞춰 보고, 리뷰가 있는 곳은 회색 점 대신 색깔 핀으로 그린다.
 */

// ===== 설정: 보통 여기만 바꾸면 돼요 =====
const CONFIG = {
  KAKAO_JS_KEY: 'e6780ae736877239c9ca8b2b487d616d', // 카카오 "JavaScript 키" (공개돼도 되는 키. REST API 키·어드민 키는 절대 X)
  CENTER: { lat: 35.137569, lng: 129.100545 },     // 처음 보이는 곳: 경성대·부경대역
  START_LEVEL: 4,      // 처음 확대 정도 (1이 가장 확대, 숫자가 클수록 넓게)
  GRAY_MAX_LEVEL: 4,   // 이 숫자 이하로 확대했을 때만 회색 점을 보여줌
  REVIEW_RADIUS: 3000, // 리뷰 가게를 찾을 반경 (m, 기준: CENTER)
  GRID: 2,             // 화면을 GRID×GRID 칸으로 나눠 검색 (카카오 검색은 한 번에 최대 45곳이라서)
};

(function () {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const S = {
    map: null,          // 카카오 지도
    ps: null,           // 카카오 장소 검색
    popup: null,        // 핀 눌렀을 때 뜨는 카드
    filter: 'all',      // 'all' | 'ours' | 'new'
    reviews: [],        // reviews.json + 찾은 위치
    reviewedIds: new Set(),
    gray: new Map(),    // 장소 ID -> { ov, place }
    pins: [],           // { ov, r }
    gen: 0,             // 오래된 검색 결과 무시용 번호
    timer: null,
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
  const pos = (p) => new kakao.maps.LatLng(Number(p.y), Number(p.x));
  const shortCat = (c) => String(c || '').split('>').map((s) => s.trim()).filter(Boolean).pop() || '';
  const area = (addr) => String(addr || '').split(' ').slice(0, 3).join(' ');
  const addrOf = (p) => (p && (p.road_address_name || p.address_name)) || '';
  const naverUrl = (name, addr) =>
    'https://map.naver.com/p/search/' + encodeURIComponent((name + ' ' + (area(addr) || '부산 남구')).trim());
  const kakaoUrl = (p) => (p && p.place_url ? String(p.place_url).replace(/^http:/, 'https:') : null);
  const stars = (v) => (Number(v) > 0 ? '★ ' + Number(v).toFixed(1) : '');

  // ---------- 시작 ----------
  function boot() {
    bindUI();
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
    }
    const valid = list.filter((r) => r && typeof r === 'object' && r.name);
    S.reviews = await Promise.all(valid.map(resolveReview));
    S.reviewedIds = new Set(S.reviews.filter((r) => r.place).map((r) => String(r.place.id)));
    drawPins();
    renderList();
    refreshGray();
  }

  // 리뷰에 적힌 가게를 카카오에서 찾아 위치를 얻는다 (좌표는 저장하지 않고 매번 찾음).
  // id가 있으면 그 id와 같은 곳만 인정, 없으면 이름으로 찾은 첫 번째 결과를 씀.
  function resolveReview(r) {
    return new Promise((resolve) => {
      const { Status } = kakao.maps.services;
      const want = r.id != null && String(r.id).trim() !== '' ? String(r.id).trim() : null;
      let page = 1;
      S.ps.keywordSearch(String(r.name), (data, status, pg) => {
        if (status === Status.OK) {
          if (!want) return resolve({ ...r, place: data[0], status: 'auto' });
          const hit = data.find((d) => String(d.id) === want);
          if (hit) return resolve({ ...r, place: hit, status: 'ok' });
          if (pg && pg.hasNextPage && page < 3) { page += 1; return pg.nextPage(); }
          return resolve({ ...r, place: null, status: 'missing' });
        }
        if (status === Status.ZERO_RESULT) return resolve({ ...r, place: null, status: 'missing' });
        return resolve({ ...r, place: null, status: 'error' });
      }, {
        location: new kakao.maps.LatLng(CONFIG.CENTER.lat, CONFIG.CENTER.lng),
        radius: CONFIG.REVIEW_RADIUS,
      });
    });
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
    const b = S.map.getBounds();
    const sw = b.getSouthWest();
    const ne = b.getNorthEast();
    const n = Math.max(1, CONFIG.GRID | 0);
    const dLat = (ne.getLat() - sw.getLat()) / n;
    const dLng = (ne.getLng() - sw.getLng()) / n;
    const found = new Map();
    let left = n * n;
    let capped = false;

    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j < n; j += 1) {
        const cell = new kakao.maps.LatLngBounds(
          new kakao.maps.LatLng(sw.getLat() + dLat * i, sw.getLng() + dLng * j),
          new kakao.maps.LatLng(sw.getLat() + dLat * (i + 1), sw.getLng() + dLng * (j + 1))
        );
        let page = 1;
        S.ps.categorySearch('FD6', (data, status, pg) => {
          if (gen !== S.gen) return; // 그사이 지도를 또 움직였으면 이 결과는 버림
          if (status === Status.OK) {
            data.forEach((d) => found.set(String(d.id), d));
            if (pg && pg.hasNextPage && page < 3) { page += 1; pg.nextPage(); return; }
            if (pg && pg.totalCount > 45) capped = true;
          }
          left -= 1;
          if (left === 0) {
            applyGray(found);
            if (capped) hint('음식점이 많은 곳이라 일부만 보여요. 더 확대해 보세요');
          }
        }, { bounds: cell });
      }
    }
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
      h('a', { class: 'naver', href: naverUrl(name, addrOf(place)), target: '_blank', rel: 'noopener', text: '네이버 지도' }),
      kurl ? h('a', { href: kurl, target: '_blank', rel: 'noopener', text: '카카오맵' }) : null,
      extra || null
    );
  }
  function snippet(p) {
    return '{ "id": ' + JSON.stringify(String(p.id)) + ', "name": ' + JSON.stringify(String(p.place_name)) +
      ', "rating": 0, "review": "", "menu": "", "by": "" }';
  }
  function copyBtn(p) {
    return h('button', {
      type: 'button', text: '리뷰 코드 복사',
      onclick: async (e) => {
        const btn = e.currentTarget;
        const text = snippet(p);
        try {
          await navigator.clipboard.writeText(text);
          toast('복사했어요! reviews.json에 붙여넣으세요');
        } catch (err) {
          const ta = h('textarea', { class: 'copy', readonly: '', rows: '3', 'aria-label': '리뷰 코드' });
          ta.value = text;
          btn.replaceWith(ta);
          ta.select();
          toast('자동 복사가 안 돼서, 직접 복사해 주세요');
        }
      },
    });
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
      r.status === 'auto'
        ? h('p', { class: 'note', text: '이름으로 찾은 위치예요. 다른 가게라면 "리뷰 코드 복사"로 정확한 id를 넣어주세요.' })
        : null,
      actions(String(r.name), p, r.status === 'auto' ? copyBtn(p) : null)
    );
    openPopup(p, card, true);
  }
  function openPlace(p) {
    const card = h('div', { class: 'card' },
      closeBtn(),
      h('h3', { text: String(p.place_name) }),
      h('div', { class: 'meta', text: [shortCat(p.category_name), addrOf(p)].filter(Boolean).join(' · ') }),
      h('p', { class: 'muted', text: '아직 우리 리뷰가 없는 곳이에요.' }),
      actions(String(p.place_name), p, copyBtn(p))
    );
    openPopup(p, card, false);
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
      ol.replaceChildren(h('li', { class: 'empty', text: '아직 리뷰가 없어요. 지도를 확대해서 회색 점을 누르고 "리뷰 코드 복사"로 첫 리뷰를 추가해 보세요.' }));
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
        r.status === 'auto' ? h('span', { class: 'tag', text: '이름으로 찾은 위치' }) : null
      )
    )));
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
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { toggleSheet(false); closePopup(); }
    });
  }

  boot();
})();
