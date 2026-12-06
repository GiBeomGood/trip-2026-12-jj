/* Trip route map — Kakao Maps + plain JS, no build step. */
'use strict';

// Colors come from css/latte.css (single source of truth); Kakao shapes need concrete values.
// Cached: the palette never changes, and reading it forces a style recalc.
const latteCache = {};
const latte = (name) => (latteCache[name] ??= getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim());
const DAY_ACCENTS = ['blue', 'peach', 'green', 'mauve', 'teal', 'red', 'yellow', 'pink']; // cycled per day
const WEEKDAYS = '일월화수목금토';
const MODE_LABEL = { walk: '도보', car: '차량' };
const MODE_ICON = { walk: '🚶', car: '🚗' };

const $ = (sel) => document.querySelector(sel);

const state = {
  days: [],          // built day models
  legsByKey: {},     // route data keyed by routeKey()
  day: 1,
  map: null,
  pins: {},          // stopId -> { overlay, el, day }
  lines: {},         // legKey -> { line, hit, entry, day }
  selectedLeg: null,
  meOverlay: null,
  lastShapeTap: 0,
};

/* ------------------------------------------------------------------ utils */

// Drawn rather than a text glyph so it centres exactly in its box.
function chevron() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'chev');
  svg.setAttribute('viewBox', '0 0 7 11');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M1.5 1.5L5.5 5.5L1.5 9.5');
  svg.append(path);
  return svg;
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'style') node.style.cssText = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const toMin = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};
const fmt = (min) => `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const fmtMin = (m) => {
  const t = Math.round(m);
  if (t < 60) return `${t}분`;
  return t % 60 ? `${Math.floor(t / 60)}시간 ${t % 60}분` : `${t / 60}시간`;
};
const fmtRange = (start, end) => (end != null ? `${fmt(start)}–${fmt(end)}` : fmt(start));
const fmtDist = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)}km` : `${m}m`);
const parseDate = (iso) => new Date(`${iso}T00:00`);
const weekday = (iso) => WEEKDAYS[parseDate(iso).getDay()];
const fmtDate = (iso) => { const d = parseDate(iso); return `${d.getMonth() + 1}/${d.getDate()}(${weekday(iso)})`; };

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
}

async function copyText(text) {
  let ok = true;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = el('textarea', { style: 'position:fixed;opacity:0' }, text);
    document.body.append(ta);
    ta.select();
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
  }
  toast(ok ? '주소를 복사했어요' : '복사하지 못했어요. 주소를 길게 눌러 복사해 주세요');
}

const kakaoPlaceUrl = (s) => (s.kakaoId
  ? `https://place.map.kakao.com/${s.kakaoId}`
  : `https://map.kakao.com/link/map/${encodeURIComponent(s.name)},${s.lat},${s.lng}`);
const kakaoToUrl = (s) => `https://map.kakao.com/link/to/${encodeURIComponent(s.name)},${s.lat},${s.lng}`;
const kakaoLegUrl = (a, b) => `https://map.kakao.com/link/from/${encodeURIComponent(a.name)},${a.lat},${a.lng}/to/${encodeURIComponent(b.name)},${b.lat},${b.lng}`;
// TMAP app scheme (X = longitude, Y = latitude); TMAP starts from the current location itself.
const tmapToUrl = (s) => `tmap://route?rGoName=${encodeURIComponent(s.name)}&rGoX=${s.lng}&rGoY=${s.lat}`;
// KakaoMap app schemes. Without `sp` the app starts from the current location itself.
const kakaoAppPlaceUrl = (s) => (s.kakaoId
  ? `kakaomap://place?id=${s.kakaoId}`
  : `kakaomap://look?p=${s.lat},${s.lng}`);
const kakaoAppRouteUrl = (to, mode, from) =>
  `kakaomap://route?${from ? `sp=${from.lat},${from.lng}&` : ''}ep=${to.lat},${to.lng}&by=${mode === 'car' ? 'CAR' : 'FOOT'}`;
// The apps only exist on phones; desktops use the Kakao Map website.
const IS_PHONE = /iPhone|iPod|Android/i.test(navigator.userAgent);

/**
 * Map link attributes: on phones the app scheme in the same tab (the OS asks
 * "open in app?" and the page stays put either way); on desktops the website in a new tab.
 */
const mapLink = (appUrl, webUrl) => (IS_PHONE
  ? { href: appUrl }
  : { href: webUrl, target: '_blank', rel: 'noopener' });

/**
 * Key of a routed leg in routes.json (matches Leg.key in build_routes.py).
 * Day-qualified so a stop pair repeated on two days stays distinct; extra legs get their own key.
 */
const routeKey = (day, from, to, extra) => `${day}:${from}>${to}${extra ? ':extra' : ''}`;
const dayOf = (n) => state.days.find((d) => d.day === n);

/* ------------------------------------------------------------------ model */

/**
 * Build a renderable timeline for one day.
 * Mirrors the spreadsheet: each item's start = previous end; moves consume time too.
 * Legs are formed between consecutive located items (stops and the lodging).
 */
function buildDay(day) {
  const entries = [];
  const stops = {};
  let clock = toMin(day.start);
  let n = 0;
  let prev = null;          // previous located item: { stop } or { lodging: true }
  let moves = [];           // move items since prev
  let moveStart = null;

  const flushLeg = (dest) => {
    if (!prev) return;
    const hidden = prev.lodging || dest.lodging;
    const route = !hidden ? state.legsByKey[routeKey(day.day, prev.stop.id, dest.stop.id)] : null;
    if (!moves.length && !route) return;
    const minutes = moves.some((m) => m.minutes != null)
      ? moves.reduce((s, m) => s + (m.minutes || 0), 0) : null;
    entries.push({
      kind: 'leg',
      mode: moves[0]?.mode || route?.mode || 'walk',
      minutes,
      start: moveStart,
      end: moveStart != null && minutes != null ? moveStart + minutes : null,
      note: moves.map((m) => m.note).filter(Boolean).join(' '),
      from: prev.stop || null,
      to: dest.stop || null,
      route,
      hidden,
    });
  };

  for (const item of day.items) {
    if (!['move', 'stop', 'lodging'].includes(item.type)) {
      console.warn(`Day ${day.day}: skipping item with unknown type "${item.type}"`, item);
      continue;
    }
    if (item.type === 'move') {
      if (!moves.length) moveStart = clock;
      moves.push(item);
      clock += item.minutes || 0;
      continue;
    }

    const dest = item.type === 'stop' ? { stop: item } : { lodging: true };
    flushLeg(dest);
    if (dest.stop) {
      // How we get here decides the navigation app. The day's first stop has
      // no incoming move; this template assumes trips start by car.
      item.arriveBy = moves[0]?.mode ?? (prev ? 'walk' : 'car');
      n += 1;
      item.label = `${day.day}-${n}`;
      item.day = day.day;
      stops[item.id] = item;
    }
    const dur = item.duration;
    entries.push({
      kind: item.type,
      item,
      start: clock,
      end: dur ? clock + dur : null,
    });
    clock += dur || 0;
    prev = dest;
    moves = [];
    moveStart = null;
  }

  for (const extra of day.extraLegs || []) {
    const route = state.legsByKey[routeKey(day.day, extra.from, extra.to, true)];
    const at = entries.findIndex((e) => e.kind === 'stop' && e.item.id === extra.to);
    if (at < 0 || !stops[extra.from]) {
      console.warn(`Day ${day.day}: skipping extra leg with unknown stop`, extra);
      continue;
    }
    entries.splice(at, 0, {
      kind: 'leg',
      alt: true,
      mode: extra.mode,
      minutes: extra.minutes,
      label: extra.label,
      from: stops[extra.from],
      to: stops[extra.to],
      route,
      hidden: false,
    });
  }

  return {
    ...day,
    entries,
    stops,
    label: `${day.day}일차`,
    dateLabel: fmtDate(day.date),
    color: latte(DAY_ACCENTS[(day.day - 1) % DAY_ACCENTS.length]),
  };
}

function legKey(entry) {
  const r = entry.route;
  return r ? routeKey(r.day, r.from, r.to, entry.alt) : null;
}

/** Compare the plan's minutes with the routed estimate. */
function verdict(entry) {
  const r = entry.route;
  if (!r || entry.minutes == null) return null;
  const est = r.kakaoMinutes ?? r.osmMinutes;
  const diff = est - entry.minutes;
  if (diff <= 0) return { cls: 'ok', text: '✓ 계획 시간 안' };
  if (diff <= 5) return { cls: 'warn', text: `△ ${Math.ceil(diff)}분 빠듯` };
  return { cls: 'bad', text: `✕ ${Math.ceil(diff)}분 초과 예상` };
}

function compareLines(entry) {
  const r = entry.route;
  if (!r) return [];
  const lines = [];
  if (r.mode === 'car') {
    const wd = weekday(dayOf(r.day).date);
    lines.push(`카카오 길찾기 예상 ${fmtMin(r.kakaoMinutes)} (${wd} ${r.kakaoDepart} 출발 기준)`);
    lines.push(`막힘 없을 때 ${fmtMin(r.osmMinutes)} (오픈스트리트맵)`);
  } else {
    // Kakao has no public walking-directions API, so walks use OpenStreetMap.
    lines.push(`오픈스트리트맵 도보 경로 ${fmtMin(r.osmMinutes)}`);
  }
  return lines;
}

/* --------------------------------------------------------------- list UI */

function renderTabs() {
  const tabs = $('#tabs');
  tabs.replaceChildren(...state.days.map((d) => el('button', {
    class: 'tab',
    role: 'tab',
    id: `tab-${d.day}`,
    style: `--tab-c:${d.color}`,
    'aria-selected': String(d.day === state.day),
    onclick: () => selectDay(d.day),
  }, el('span', { class: 'tab-day' }, d.label), el('span', { class: 'tab-date' }, d.dateLabel))));
  document.getElementById(`tab-${state.day}`)?.scrollIntoView({ block: 'nearest', inline: 'center' });
}

function renderList() {
  const day = dayOf(state.day);
  document.documentElement.style.setProperty('--day', day.color);
  const list = $('#list');
  list.replaceChildren(...day.entries.map(renderEntry), renderFootnote());
  list.scrollTop = 0;
}

function renderEntry(e) {
  if (e.kind === 'stop') return renderStop(e);
  if (e.kind === 'leg') return renderLeg(e);
  if (e.kind === 'lodging') {
    return el('div', { class: 'row lodging' },
      el('span', {}, '🏨'),
      el('span', { class: 'grow' }, e.item.name),
      el('span', { class: 'time' }, fmtRange(e.start, e.end)),
      el('span', { class: 'more' }));
  }
  return null;
}

function renderStop(e) {
  const s = e.item;
  // A zero-duration stop with a note (e.g. covered by the previous stop) shows no time.
  const time = !s.duration && s.durationNote ? '' : fmtRange(e.start, e.end);

  return el('div', { class: 'card', id: `stop-${s.id}` },
    el('div', { class: 'card-head', onclick: () => selectStop(s.id, { pan: true }) },
      el('span', { class: `badge${s.optional ? ' optional' : ''}` }, s.label),
      el('span', { class: 'card-title' }, s.name, s.optional ? el('span', { class: 'chip' }, '선택') : null),
      el('span', { class: 'time' }, time),
      el('span', { class: 'more' })),
    s.desc || s.durationNote || s.cost != null ? el('div', { class: 'desc' }, s.desc,
      s.durationNote ? el('span', { class: 'chip' }, s.durationNote) : null,
      s.cost != null ? el('span', { class: 'chip' }, s.cost ? `2인 ${s.cost.toLocaleString()}원` : '무료') : null) : null,
    el('div', { class: 'addr' }, s.address),
    s.note ? el('div', { class: 'note' }, s.note) : null,
    el('div', { class: 'actions' },
      el('button', { class: 'btn primary', onclick: () => copyText(s.address) }, '📋 주소 복사'),
      el('a', { class: 'btn', ...mapLink(kakaoAppPlaceUrl(s), kakaoPlaceUrl(s)) }, '📍 카카오맵'),
      navButton(s)));
}

function renderLeg(e) {
  const key = legKey(e);
  const r = e.route;
  const v = verdict(e);

  let main;
  if (e.alt) main = e.label;
  else if (e.minutes == null) main = `${MODE_LABEL[e.mode]} 이동`; // the move note says which stop's time covers it
  else main = `${MODE_LABEL[e.mode]} ${fmtMin(e.minutes)}`;
  if (r) main += ` · ${fmtDist(r.distanceM)}`;

  const timeText = e.start != null && e.end != null ? fmtRange(e.start, e.end) : '';

  // Grid: [icon | main | time | chevron] on the first row; the detail lines
  // below span main+time+chevron, so they get the full width to the right edge.
  const sub = [
    e.hidden ? el('div', { class: 'cmp muted' }, '숙소 구간 · 지도 비공개') : null,
    r ? el('div', { class: 'cmp' },
      compareLines(e).join(' · '),
      v ? [' ', el('span', { class: `verdict ${v.cls}` }, v.text)] : null) : null,
    e.note ? el('div', { class: 'cmp muted' }, e.note) : null,
  ].filter(Boolean);

  return el('div', {
    class: `leg${key ? ' routed' : ''}${e.alt ? ' alt' : ''}`,
    id: key ? `leg-${key}` : null,
    onclick: key ? () => selectLeg(key, { pan: true }) : null,
  },
  el('span', { class: 'icon' }, MODE_ICON[e.mode]),
  el('div', { class: 'main' }, main, e.alt && e.minutes ? ` · 계획 ${fmtMin(e.minutes)}` : null),
  el('span', { class: 'time' }, timeText),
  el('span', { class: 'more' }, key ? chevron() : null),
  sub.length ? el('div', { class: 'sub' }, sub) : null);
}

function renderFootnote() {
  return el('div', { class: 'footnote' },
    el('div', {}, '이동 시간: 도보는 OpenStreetMap 도보 경로, 차량은 카카오모빌리티 미래 길찾기(해당 날짜·시각 출발 예측) 결과를 10분 단위로 올림한 값이에요.'),
    el('div', {}, '구간(선)이나 리스트의 이동 줄을 누르면 경로가 강조돼요. 🧭 길찾기는 현재 위치에서 출발해요. 휴대폰에서는 앱으로 바로 열려요(차로 가는 장소는 티맵, 나머지는 카카오맵).'),
    el('div', {}, '숙소와 숙소를 오가는 구간은 공개하지 않아요.'));
}

/* ---------------------------------------------------------------- map UI */

function initMap() {
  const container = $('#map');
  state.map = new kakao.maps.Map(container, {
    center: new kakao.maps.LatLng(35.8145, 127.151),
    level: 5,
    disableDoubleClickZoom: true, // double-tap zoom felt accidental on phones; pinch still works
  });
  kakao.maps.event.addListener(state.map, 'click', () => {
    // A tap on a polyline also bubbles to the map; ignore that echo.
    if (Date.now() - state.lastShapeTap < 400) return;
    clearSelection();
  });

  for (const day of state.days) {
    for (const e of day.entries) {
      if (e.kind === 'stop') addPin(e.item, day);
      if (e.kind === 'leg' && e.route) addLine(e, day);
    }
  }
  showDayOnMap();

  // Kakao caches the container size at creation and never re-reads it, so the
  // map stays blank or clipped after layout changes (desktop grid, expand,
  // rotation). Relayout and refit whenever the container is resized.
  let lastSize = '';
  new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect;
    const size = `${Math.round(width)}x${Math.round(height)}`;
    if (size === lastSize || !width || !height) return;
    lastSize = size;
    state.map.relayout();
    if (!state.selectedLeg) fitDay();
  }).observe(container);
}

function addPin(stop, day) {
  const pinEl = el('button', {
    class: `pin${stop.optional ? ' optional' : ''}`,
    style: `--c:${day.color}`,
    'aria-label': `${stop.label} ${stop.name}`,
  }, stop.label);
  const wrap = el('div', { class: 'pin-wrap' }, pinEl, el('span', { class: 'pin-name' }, stop.name.split(' + ')[0]));
  pinEl.addEventListener('click', (ev) => {
    ev.stopPropagation();
    selectStop(stop.id, { scroll: true });
  });
  const overlay = new kakao.maps.CustomOverlay({
    position: new kakao.maps.LatLng(stop.lat, stop.lng),
    content: wrap,
    yAnchor: 0.5,
    zIndex: 3,
    clickable: true,
  });
  state.pins[stop.id] = { overlay, el: pinEl, day: day.day };
}

function lineStyle(e, day, selected, dimmed) {
  const color = e.alt ? latte('overlay1') : day.color;
  let style = e.mode === 'walk' ? 'shortdot' : 'solid';
  if (e.alt || e.route.optional) style = 'shortdash';
  return {
    strokeColor: color,
    strokeWeight: selected ? 7 : (e.mode === 'walk' ? 4 : 5),
    strokeOpacity: selected ? 0.95 : (dimmed ? 0.25 : 0.6),
    strokeStyle: style,
  };
}

function addLine(e, day) {
  const key = legKey(e);
  const path = e.route.path.map(([lat, lng]) => new kakao.maps.LatLng(lat, lng));
  const line = new kakao.maps.Polyline({ path, ...lineStyle(e, day, false, false), zIndex: 1 });
  // Wide transparent twin so thin lines are easy to tap on a phone.
  const hit = new kakao.maps.Polyline({
    path, strokeColor: latte('text'), strokeOpacity: 0.01, strokeWeight: 26, zIndex: 2,
  });
  const onTap = () => {
    state.lastShapeTap = Date.now();
    selectLeg(key, { scroll: true });
  };
  kakao.maps.event.addListener(hit, 'click', onTap);
  kakao.maps.event.addListener(line, 'click', onTap);
  state.lines[key] = { line, hit, entry: e, day };
}

function showDayOnMap() {
  if (!state.map) return;
  for (const p of Object.values(state.pins)) p.overlay.setMap(p.day === state.day ? state.map : null);
  for (const l of Object.values(state.lines)) {
    const on = l.day.day === state.day ? state.map : null;
    l.line.setMap(on);
    l.hit.setMap(on);
  }
  fitDay();
}

function fitDay() {
  if (!state.map) return;
  const stops = Object.values(dayOf(state.day).stops);
  if (!stops.length) return; // nothing to frame; keep the current view
  if (stops.length === 1) {
    // Zero-size bounds would zoom all the way in.
    state.map.setLevel(4);
    state.map.setCenter(new kakao.maps.LatLng(stops[0].lat, stops[0].lng));
    return;
  }
  const bounds = new kakao.maps.LatLngBounds();
  for (const s of stops) bounds.extend(new kakao.maps.LatLng(s.lat, s.lng));
  state.map.setBounds(bounds, 48, 40, 48, 40);
}

function restyleLines() {
  for (const [key, l] of Object.entries(state.lines)) {
    const sel = key === state.selectedLeg;
    const dim = state.selectedLeg != null && !sel;
    l.line.setOptions(lineStyle(l.entry, l.day, sel, dim));
    l.line.setZIndex(sel ? 4 : 1);
  }
}

/* ------------------------------------------------------------- selection */

function clearSelection() {
  state.selectedLeg = null;
  document.querySelectorAll('.card.active, .leg.active').forEach((n) => n.classList.remove('active'));
  Object.values(state.pins).forEach((p) => p.el.classList.remove('active'));
  $('#legCard').hidden = true;
  if (state.map) restyleLines();
}

function selectDay(dayNum) {
  state.day = dayNum;
  clearSelection();
  renderTabs();
  renderList();
  showDayOnMap();
}

function selectStop(id, { pan = false, scroll = false } = {}) {
  clearSelection();
  const card = document.getElementById(`stop-${id}`);
  card?.classList.add('active');
  if (scroll) card?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const pin = state.pins[id];
  if (pin) {
    pin.el.classList.add('active');
    if (pan && state.map) state.map.panTo(pin.overlay.getPosition());
  }
}

function selectLeg(key, { pan = false, scroll = false } = {}) {
  clearSelection();
  state.selectedLeg = key;
  const row = document.getElementById(`leg-${key}`);
  row?.classList.add('active');
  if (scroll) row?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  const l = state.lines[key];
  if (!l) return;
  restyleLines();
  showLegCard(l.entry);
  if (pan && state.map) {
    const b = new kakao.maps.LatLngBounds();
    l.line.getPath().forEach((p) => b.extend(p));
    state.map.setBounds(b, 60, 60, 150, 60);
  }
}

function showLegCard(e) {
  const card = $('#legCard');
  const v = verdict(e);
  const title = `${e.from.label} ${e.from.name} → ${e.to.label} ${e.to.name}`;
  card.replaceChildren(...[
    el('button', { class: 'close', 'aria-label': '닫기', onclick: clearSelection }, '×'),
    el('h3', {}, title),
    el('div', { class: 'cmp' },
      `${MODE_ICON[e.mode]} ${MODE_LABEL[e.mode]} · ${fmtDist(e.route.distanceM)}`,
      e.minutes != null ? ` · 계획 ${fmtMin(e.minutes)}` : ` · ${e.note || '일정 시간에 포함'}`),
    el('div', { class: 'cmp muted' }, compareLines(e).join(' · ')),
    v ? el('div', { class: `verdict ${v.cls}` }, v.text) : null,
    el('div', { class: 'actions' },
      el('a', { class: 'btn primary', ...mapLink(kakaoAppRouteUrl(e.to, e.mode, e.from), kakaoLegUrl(e.from, e.to)) }, '🧭 카카오맵 길찾기')),
  ].filter(Boolean)); // replaceChildren would print a null as the text "null"

  card.hidden = false;
}

// The visible label stays short so the three card buttons can share one width;
// which app opens is in aria-label/title (and the footnote).
const NAV_LABEL = '🧭 길찾기';

/**
 * Directions button. Phones: plain app-scheme links (TMAP for car arrivals,
 * KakaoMap otherwise), both starting from the current location; no fallback, so
 * cancelling the OS "open in app?" prompt just leaves the user on this page.
 * Desktops: the Kakao Map website in a new tab, from the current position.
 */
function navButton(s) {
  const tmap = IS_PHONE && s.arriveBy === 'car';
  const label = tmap ? '티맵 길찾기' : '카카오맵 길찾기';
  const appUrl = tmap ? tmapToUrl(s) : kakaoAppRouteUrl(s, s.arriveBy);
  return el('a', {
    class: 'btn',
    ...mapLink(appUrl, kakaoToUrl(s)),
    title: label,
    'aria-label': label,
    onclick: IS_PHONE ? null : (ev) => navigateFromHere(ev, s),
  }, NAV_LABEL);
}

/**
 * Open Kakao Map directions from the current location to `stop`.
 * The tab is opened synchronously (popup blockers) and pointed at the URL once
 * the position is known; without a position it falls back to destination-only.
 */
function navigateFromHere(ev, stop) {
  if (!navigator.geolocation) return; // let the plain link handle it
  ev.preventDefault();
  const win = window.open('', '_blank');
  if (win) win.opener = null; // window.open drops the link's rel="noopener"
  let done = false;
  const go = (url) => {
    if (done) return;
    done = true;
    clearTimeout(giveUp);
    if (win && !win.closed) win.location.href = url;
    else window.location.href = url;
  };
  const destinationOnly = () => {
    toast('위치를 못 가져와서 도착지만 설정했어요');
    go(kakaoToUrl(stop));
  };
  // The geolocation timeout only starts once permission is granted, so an
  // ignored or dismissed prompt would leave the new tab blank forever.
  const giveUp = setTimeout(destinationOnly, 10000);
  toast('현재 위치 확인 중…');
  navigator.geolocation.getCurrentPosition(
    (pos) => go(kakaoLegUrl(
      { name: '내 위치', lat: pos.coords.latitude, lng: pos.coords.longitude },
      stop,
    )),
    destinationOnly,
    { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 },
  );
}

/* --------------------------------------------------------------- tools */

function locateMe() {
  if (!navigator.geolocation) return toast('위치 기능을 쓸 수 없어요');
  navigator.geolocation.getCurrentPosition((pos) => {
    const p = new kakao.maps.LatLng(pos.coords.latitude, pos.coords.longitude);
    if (!state.meOverlay) {
      state.meOverlay = new kakao.maps.CustomOverlay({ content: el('div', { class: 'me-dot' }), zIndex: 5 });
    }
    state.meOverlay.setPosition(p);
    state.meOverlay.setMap(state.map);
    state.map.panTo(p);
  }, () => toast('위치를 가져오지 못했어요'), { enableHighAccuracy: true, timeout: 10000 });
}

function toggleExpand() {
  const on = $('#mapWrap').classList.toggle('expanded');
  document.body.classList.toggle('map-expanded', on); // CSS hides the list on phones
  // The ResizeObserver in initMap relayouts and refits the map.
}

/* ------------------------------------------------------------------ boot */

/**
 * Backstop for iOS Safari, where touch-action and gesture events don't always
 * stop page zoom: cancel any multi-finger touch (pinch, two-finger drag) and
 * the second tap of a double tap. A cancelled tap loses its click, so the
 * click is replayed and quick successive taps on buttons still work.
 */
function guardZoom(zone) {
  let start = null;   // { t, x, y } of the current single-finger touch
  let lastTap = 0;
  const multi = (ev) => { if (ev.touches.length > 1) ev.preventDefault(); };
  zone.addEventListener('touchstart', (ev) => {
    multi(ev);
    const p = ev.touches[0];
    start = ev.touches.length === 1 ? { t: Date.now(), x: p.clientX, y: p.clientY } : null;
  }, { passive: false });
  zone.addEventListener('touchmove', multi, { passive: false });
  zone.addEventListener('touchend', (ev) => {
    if (!start || ev.touches.length) return;
    const p = ev.changedTouches[0];
    const now = Date.now();
    const isTap = now - start.t < 300 && Math.hypot(p.clientX - start.x, p.clientY - start.y) < 10;
    start = null;
    if (!isTap) return;
    if (now - lastTap < 350) {
      ev.preventDefault();
      const ctl = ev.target.closest('a, button');
      if (ctl) ctl.click();
      else ev.target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      lastTap = 0;
    } else {
      lastTap = now;
    }
  }, { passive: false });
}

function defaultDay() {
  const today = new Date();
  const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const days = state.days;
  const hit = days.find((d) => d.date === iso);
  if (hit) return hit.day;
  // After the trip, show the last day; before it, the first.
  return iso > days[days.length - 1].date ? days[days.length - 1].day : days[0].day;
}

function showMapError(msg) {
  const box = $('#mapError');
  box.textContent = msg;
  box.hidden = false;
}

async function main() {
  const [trip, routes] = await Promise.all([
    fetch('data/trip.json', { cache: 'no-cache' }).then((r) => r.json()),
    fetch('data/routes.json', { cache: 'no-cache' }).then((r) => r.json()),
  ]);
  for (const leg of routes.legs) state.legsByKey[routeKey(leg.day, leg.from, leg.to, leg.extra)] = leg;
  state.days = trip.days.map(buildDay);
  state.day = defaultDay();

  $('#title').textContent = trip.title;
  const first = state.days[0];
  const last = state.days[state.days.length - 1];
  const range = state.days.length > 1 ? `${fmtDate(first.date)} ~ ${fmtDate(last.date)}` : fmtDate(first.date);
  $('#subtitle').textContent = [range, trip.subtitle].filter(Boolean).join(' · ');
  document.title = trip.title;

  renderTabs();
  renderList();

  // Kakao listens for touchmove on the whole document, so a drag that starts
  // in the list and slides over the map pans it. Keep touches that begin
  // outside the map from reaching document-level listeners (scrolling is
  // unaffected: stopPropagation doesn't cancel the default action).
  // iOS Safari ignores touch-action for pinch on some versions; its proprietary
  // gesture events are the reliable way to stop page zoom outside the map.
  for (const type of ['gesturestart', 'gesturechange']) {
    document.addEventListener(type, (ev) => {
      if (!ev.target.closest?.('#map')) ev.preventDefault();
    }, { passive: false });
  }

  for (const zone of ['.topbar', '#tabs', '#list']) {
    for (const type of ['touchstart', 'touchmove', 'touchend']) {
      $(zone).addEventListener(type, (ev) => ev.stopPropagation(), { passive: true });
    }
  }
  for (const zone of ['.topbar', '#tabs', '#list', '.map-tools', '#legCard']) guardZoom($(zone));

  $('#btnLocate').addEventListener('click', locateMe);
  $('#btnFit').addEventListener('click', () => { clearSelection(); fitDay(); });
  $('#btnExpand').addEventListener('click', toggleExpand);

  if (window.kakao?.maps) {
    // kakao.maps.load fetches the main map script asynchronously; if it never
    // arrives (blocked or offline) nothing errors, so surface it on screen.
    const loadTimer = setTimeout(() => {
      showMapError('지도 스크립트를 불러오지 못했어요. 새로고침하거나 콘텐츠 차단 설정을 확인해 주세요. 일정 리스트는 그대로 쓸 수 있어요.');
    }, 10000);
    kakao.maps.load(() => {
      clearTimeout(loadTimer);
      try {
        initMap();
      } catch (err) {
        console.error(err);
        showMapError(`지도를 그리는 중 오류가 났어요: ${err.message}`);
      }
    });
  } else {
    showMapError('지도를 불러오지 못했어요. 네트워크 상태 또는 카카오 지도 도메인 등록을 확인해 주세요. 일정 리스트는 그대로 쓸 수 있어요.');
  }
}

main().catch((err) => {
  console.error(err);
  showMapError('데이터를 불러오지 못했어요.');
});
