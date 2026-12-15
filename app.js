'use strict';
/* 快車：香港巴士港鐵到站及直達路線推薦。數據：DATA.GOV.HK */
const API = {
  kmb: 'https://data.etabus.gov.hk/v1/transport/kmb',
  ctb: 'https://rt.data.gov.hk/v2/transport/citybus',
  gmb: 'https://data.etagmb.gov.hk',
  nlb: 'https://rt.data.gov.hk/v2/transport/nlb',
  mtr: 'https://rt.data.gov.hk/v1/transport/mtr/getSchedule.php',
  geo: 'https://geodata.gov.hk/gs/api/v1.0.0/locationSearch',
  geo2: 'https://www.map.gov.hk/gs/api/v1.0.0/locationSearch',
};
const CO = { KMB: ['九巴', '#F0997B'], CTB: ['城巴', '#FAC775'], GMB: ['小巴', '#97C459'], NLB: ['嶼巴', '#5DCAA5'], MTR: ['港鐵', '#85B7EB'] };
const REFRESH_MS = 15000, STALE_MS = 120000;
const WALK = 75, WALK_FACTOR = 1.25;           // 每分鐘行 75 米；街道比直線長 25%
const NEAR_R = 350, ORIG_R = 600, DEST_R = 650, MTR_R = 900;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let D = null, stopPats = null, grid = new Map();
let here = null, origin = null, dest = null;
let nearRows = [], cands = [], lastOk = 0, lastRefresh = 0, busy = false;

/* ---------- 距離同空間索引 ---------- */
function dist(a, b, c, d) {
  const p = Math.PI / 180, x = Math.sin((c - a) * p / 2) ** 2 + Math.cos(a * p) * Math.cos(c * p) * Math.sin((d - b) * p / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(x));
}
const cell = (la, lo) => `${Math.floor(la * 200)}:${Math.floor(lo * 200)}`;
function stopsNear(la, lo, r, mtrR = MTR_R) {
  const out = [], n = Math.ceil(Math.max(r, mtrR) / 500) + 1, ci = Math.floor(la * 200), cj = Math.floor(lo * 200);
  for (let i = ci - n; i <= ci + n; i++) for (let j = cj - n; j <= cj + n; j++) {
    for (const s of grid.get(`${i}:${j}`) || []) {
      const st = D.stops[s], m = dist(la, lo, st[0], st[1]);
      if (m <= (st[3] === 'MTR' ? Math.max(r, mtrR) : r)) out.push([s, m]);
    }
  }
  return out.sort((a, b) => a[1] - b[1]);
}
const walkMin = (m) => (m * WALK_FACTOR) / WALK;

/* ---------- 網絡請求：限制同時數量，遇到 429 重試 ---------- */
let active = 0; const queue = [];
function fetchJSON(url, timeout = 8000) {
  return new Promise((res) => { queue.push({ url, timeout, res, tries: 0 }); pump(); });
}
function pump() {
  while (active < 6 && queue.length) {
    const job = queue.shift(); active++;
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), job.timeout);
    fetch(job.url, { signal: ctl.signal, cache: 'no-store' })
      .then((r) => { if (r.status === 429) throw new Error('429'); if (!r.ok) throw new Error(r.status); return r.json(); })
      .then((j) => { lastOk = Date.now(); job.res(j); })
      .catch(() => { if (++job.tries < 2) setTimeout(() => { queue.push(job); pump(); }, 1200); else job.res(null); })
      .finally(() => { clearTimeout(t); active--; pump(); });
  }
}
const cache = new Map();
function cached(key, url) {
  const c = cache.get(key);
  if (c && Date.now() - c.t < 10000) return c.p;
  const p = fetchJSON(url); cache.set(key, { t: Date.now(), p }); return p;
}
const hkt = (s) => s ? Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + '+08:00') : NaN;

/* ---------- 到站時間：回傳 [{t, live, dest}] ---------- */
async function etas(pi, pos, allDest = false) {
  const p = D.pats[pi], sid = D.stops[p.s[pos]][4];
  if (p.co === 'KMB') {
    const j = await cached('kmb:' + sid, `${API.kmb}/stop-eta/${sid}`);
    return (j?.data || []).filter((x) => x.route === p.r && x.dir === p.k[0] && String(x.service_type) === String(p.k[1]) && x.eta)
      .map((x) => ({ t: hkt(x.eta), live: !/原定/.test(x.rmk_tc || '') }));
  }
  if (p.co === 'CTB') {
    const j = await cached(`ctb:${sid}:${p.r}`, `${API.ctb}/eta/CTB/${sid}/${p.r}`);
    return (j?.data || []).filter((x) => x.dir === p.k[0] && x.eta).map((x) => ({ t: hkt(x.eta), live: !/預定|原定/.test(x.rmk_tc || '') }));
  }
  if (p.co === 'GMB') {
    const j = await cached('gmb:' + sid, `${API.gmb}/eta/stop/${sid}`);
    const seq = p.k[2][pos];
    const row = (j?.data || []).find((x) => x.route_id === p.k[0] && x.route_seq === p.k[1] && x.stop_seq === seq && x.enabled);
    return (row?.eta || []).map((x) => ({ t: hkt(x.timestamp), live: !/未開出|預定|Scheduled/i.test((x.remarks_tc || '') + (x.remarks_en || '')) }));
  }
  if (p.co === 'NLB') {
    const j = await cached(`nlb:${p.k[0]}:${sid}`, `${API.nlb}/stop.php?action=estimatedArrivals&routeId=${p.k[0]}&stopId=${sid}&language=zh`);
    return (j?.estimatedArrivals || []).map((x) => ({ t: hkt(x.estimatedArrivalTime), live: x.departed == 1 && x.noGPS != 1 }));
  }
  if (p.co === 'MTR') {
    const j = await cached(`mtr:${p.k[0]}:${sid}`, `${API.mtr}?line=${p.k[0]}&sta=${sid}`);
    const tr = j?.data?.[`${p.k[0]}-${sid}`]?.[p.k[1]] || [];
    const ahead = p.s.slice(pos + 1).map((i) => D.stops[i][4]);
    return tr.filter((x) => x.valid !== 'N' && (allDest || ahead.includes(x.dest)))
      .map((x) => ({ t: hkt(x.time), live: true, dest: x.dest, pos: ahead.indexOf(x.dest) + pos + 1 }));
  }
  return [];
}
const mtrName = (code) => { const i = D.stops.findIndex((s) => s[3] === 'MTR' && s[4] === code); return i >= 0 ? D.stops[i][2].replace(/站$/, '') : code; };

/* ---------- 搭車時間估算 ---------- */
// 每段：停站 0.4 分鐘 + 路程；短段（市區）慢，長段（公路）快
function rideMin(pi, a, b) {
  const p = D.pats[pi]; let t = 0;
  for (let i = a; i < b; i++) {
    const s = D.stops[p.s[i]], u = D.stops[p.s[i + 1]], d = dist(s[0], s[1], u[0], u[1]);
    if (p.co === 'MTR') { t += d / 600 + 0.5; continue; }
    const v = (d < 600 ? 300 : d < 1500 ? 450 : 650) * (p.co === 'GMB' ? 1.15 : 1);
    t += 0.4 + (d * 1.25) / v;
  }
  return t;
}

/* ---------- 直達路線搜尋 ---------- */
function findCandidates(o, d) {
  const os = stopsNear(o.lat, o.lng, ORIG_R), ds = new Map(stopsNear(d.lat, d.lng, DEST_R).map(([s, m]) => [s, m]));
  const best = new Map();
  for (const [s, mo] of os) {
    for (const [pi, pos] of stopPats[s]) {
      const p = D.pats[pi];
      for (let j = pos + 1; j < p.s.length; j++) {
        const md = ds.get(p.s[j]); if (md === undefined) continue;
        const ride = rideMin(pi, pos, j);
        const wO = walkMin(mo) + (p.co === 'MTR' ? 2 : 0), wD = walkMin(md) + (p.co === 'MTR' ? 2 : 0);
        const est = wO + ride + wD + (p.co === 'MTR' ? 2.5 : 6);
        const key = `${p.co}|${p.r}|${p.d}`;
        if (!best.has(key) || best.get(key).est > est) best.set(key, { pi, a: pos, b: j, wO, wD, ride, est });
      }
    }
  }
  return [...best.values()].sort((x, y) => x.est - y.est).slice(0, 12);
}

async function refreshRoutes() {
  if (!dest || !origin) return;
  const list = findCandidates(origin, dest);
  await Promise.all(list.map(async (c) => { c.etas = await etas(c.pi, c.a); }));
  cands = list;
}

/* ---------- 附近到站 ---------- */
async function refreshNear() {
  if (!origin) return;
  let ss = stopsNear(origin.lat, origin.lng, NEAR_R, 600);
  if (ss.filter((x) => D.stops[x[0]][3] !== 'MTR').length < 3) ss = stopsNear(origin.lat, origin.lng, NEAR_R * 2, 900);
  const pick = new Map();
  for (const [s, m] of ss.slice(0, 40)) for (const [pi, pos] of stopPats[s]) {
    const p = D.pats[pi]; if (pos >= p.s.length - 1) continue;
    const key = `${p.co}|${p.r}|${p.k.slice(0, 2).join()}`;
    if (!pick.has(key)) pick.set(key, { pi, pos, m });
  }
  const items = [...pick.values()].slice(0, 45);
  await Promise.all(items.map(async (it) => { it.etas = await etas(it.pi, it.pos, true); }));
  const rows = [];
  for (const it of items) {
    const p = D.pats[it.pi], st = D.stops[p.s[it.pos]];
    if (p.co === 'MTR') {
      const byDest = new Map();
      for (const e of it.etas) if (!byDest.has(e.dest)) byDest.set(e.dest, e);
      for (const e of byDest.values()) rows.push({ p, st, si: p.s[it.pos], m: it.m, e, dest: mtrName(e.dest), all: it.etas.filter((x) => x.dest === e.dest) });
    } else rows.push({ p, st, si: p.s[it.pos], m: it.m, dest: p.d, all: it.etas });
  }
  nearRows = rows;
}

/* ---------- 顯示 ---------- */
// 港鐵站用站名，等 Google Maps 自己搵入口；巴士小巴站用政府提供嘅位置
const walkUrl = (st) => `https://www.google.com/maps/dir/?api=1&destination=${st[3] === 'MTR' ? encodeURIComponent('港鐵' + st[2]) : `${st[0]},${st[1]}`}&travelmode=walking`;
let picked = null, autoTarget = null;
function setHTML(el, html) { if (el._h !== html) { el._h = html; el.innerHTML = html; } }
const upcoming = (arr, from) => (arr || []).filter((e) => e.t >= from - 20000).sort((a, b) => a.t - b.t);
const mins = (ms) => Math.max(0, Math.floor(ms / 60000));
function etaCell(e, now) {
  if (!e) return `<div class="eta"><b class="sched" style="font-size:16px">暫無</b><span class="sched">班次</span></div>`;
  const ms = e.t - now, cls = e.live ? 'live' : 'sched';
  if (ms < 60000) return `<div class="eta"><b class="${cls}" style="font-size:20px">即將</b><span class="${cls}">${e.live ? '實時' : '時間表'}</span></div>`;
  return `<div class="eta"><b class="${cls}">${mins(ms)}</b><span class="${cls}">${e.live ? '實時' : '時間表'}</span></div>`;
}
function routeCell(p) {
  const [n, c] = CO[p.co];
  return `<div class="rt"><b>${esc(p.r)}</b><span style="color:${c}">${n}</span></div>`;
}
function renderNear(now) {
  const box = $('near');
  if (!origin) return;
  const rows = nearRows.map((r) => ({ ...r, nx: upcoming(r.all, now)[0] }))
    .filter((r) => r.nx).sort((a, b) => a.nx.t - b.nx.t).slice(0, 15);
  if (!rows.length) { setHTML(box, `<div class="empty">${busy ? '載入中…' : '附近搵唔到車站或者暫時冇班次'}</div>`); return; }
  if (!picked && !dest) autoTarget = { s: rows[0].si, label: `${CO[rows[0].p.co][0]} ${rows[0].p.r}` };
  setHTML(box, rows.map((r) => `<button type="button" class="card${picked && picked.s === r.si && picked.label === CO[r.p.co][0] + ' ' + r.p.r ? ' sel' : ''}" data-s="${r.si}" data-l="${esc(CO[r.p.co][0] + ' ' + r.p.r)}">${routeCell(r.p)}
    <div class="mid"><div class="a">往 ${esc(r.dest)}</div><div class="b">${esc(r.st[2])} · ${Math.round(r.m)} 米</div></div>
    ${etaCell(r.nx, now)}</button>`).join(''));
}
function evalCand(c, now) {
  const arrive = now + c.wO * 60000;
  const e = upcoming((c.etas || []).filter((x) => x.pos === undefined || x.pos >= c.b), arrive)[0];
  if (!e) return { c, total: Infinity };
  const wait = Math.max(0, (e.t - arrive) / 60000);
  return { c, e, wait, ride: c.ride, total: c.wO + wait + c.ride + c.wD };
}
function renderRoutes(now) {
  const clearGo = () => { autoTarget = null; };
  if (!dest) { $('routeSec').hidden = true; return; }
  $('routeSec').hidden = false; $('saveRow').hidden = false;
  const best = $('best'), alts = $('alts');
  if (!origin) { setHTML(best, `<div class="empty">等緊定位，定位之後會計路線</div>`); setHTML(alts, ''); clearGo(); return; }
  const directWalk = walkMin(dist(origin.lat, origin.lng, dest.lat, dest.lng));
  if (directWalk < 6) { setHTML(best, `<div class="empty">${esc(dest.name)} 好近，直接行路大約 ${Math.ceil(directWalk)} 分鐘</div>`); setHTML(alts, ''); clearGo(); $('altTitle').hidden = true; return; }
  if (!cands.length) { setHTML(best, `<div class="empty">${busy ? '計緊路線…' : `搵唔到直達 ${esc(dest.name)} 嘅路線（第一版只計直達，未計轉車）`}</div>`); setHTML(alts, ''); clearGo(); $('altTitle').hidden = true; return; }
  const ev = cands.map((c) => evalCand(c, now)).sort((a, b) => a.total - b.total);
  const ok = ev.filter((x) => x.total < Infinity);
  if (!ok.length) { setHTML(best, `<div class="empty">直達路線暫時冇班次資料，請稍後再試</div>`); setHTML(alts, ''); clearGo(); return; }
  const b = ok[0], p = D.pats[b.c.pi], from = D.stops[p.s[b.c.a]], to = D.stops[p.s[b.c.b]];
  const arr = new Date(now + b.total * 60000);
  const hhmm = arr.toLocaleTimeString('zh-HK', { hour: '2-digit', minute: '2-digit', hour12: false });
  const legs = [['行路', b.c.wO, '去' + from[2].slice(0, 6), '#D3D1C7'], ['等車', b.wait, b.e.live ? '實時' : '時間表', b.e.live ? '#FAC775' : '#888780'],
    ['搭車', b.ride, '估算', '#85B7EB'], ['行路', b.c.wD, '去目的地', '#D3D1C7']];
  const walkNote = directWalk < b.total ? `<div class="muted small">提提你：直接行路大約 ${Math.ceil(directWalk)} 分鐘，可能仲快</div>` : '';
  setHTML(best, `<div class="best">
    <div class="tag">最快 · 推薦</div>
    <div><h1>${Math.ceil(b.total)}<small> 分鐘</small><span class="arr">約 ${hhmm} 到達</span></h1></div>
    <div><div class="line"><span style="color:${CO[p.co][1]}">${CO[p.co][0]}</span> ${esc(p.r)} 往${esc(p.co === 'MTR' && b.e.dest ? mtrName(b.e.dest) : p.d)}</div>
    <div class="muted small" style="margin-top:4px">${esc(from[2])} 上車 → ${esc(to[2])} 落車 · ${b.c.b - b.c.a} 個站</div></div>
    <div class="bar">${legs.map((l) => `<div style="flex:${Math.max(l[1], 0.3)};background:${l[0] === '等車' ? l[3] : l[0] === '搭車' ? '#85B7EB' : '#5F5E5A'}"></div>`).join('')}</div>
    <div class="legs">${legs.map((l) => `<div><span class="l">${l[0]}</span><span class="n" style="color:${l[3]}">${Math.round(l[1])}<small> 分</small></span><span class="x" style="color:${l[3]}">${esc(l[2])}</span></div>`).join('')}</div>
    ${walkNote}</div>`);
  autoTarget = { s: p.s[b.c.a], label: `${CO[p.co][0]} ${p.r}` };
  const rest = ok.slice(1, 4);
  $('altTitle').hidden = !rest.length;
  setHTML(alts, rest.map((x) => { const q = D.pats[x.c.pi], f = D.stops[q.s[x.c.a]];
    return `<button type="button" class="card${picked && picked.s === q.s[x.c.a] ? ' sel' : ''}" data-s="${q.s[x.c.a]}" data-l="${esc(CO[q.co][0] + ' ' + q.r)}">${routeCell(q)}<div class="mid"><div class="a">${esc(f[2])} 上車</div>
    <div class="b"><span class="${x.e.live ? 'live' : 'sched'}">等 ${Math.round(x.wait)} 分 · ${x.e.live ? '實時' : '時間表'}</span> · 行 ${Math.round(x.c.wO + x.c.wD)} 分</div></div>
    <div class="eta"><b>${Math.ceil(x.total)}<small> 分</small></b></div></button>`; }).join(''));
}
function renderStatus(now) {
  if (!origin) return;
  const ago = lastRefresh ? Math.round((now - lastRefresh) / 1000) : null;
  const ns = stopsNear(origin.lat, origin.lng, 400)[0];
  const where = ns ? `由 ${D.stops[ns[0]][2]} 附近出發` : '已定位';
  $('status').textContent = `${where}${dest ? ' · 直達路線' : ''}${ago !== null ? ` · ${ago} 秒前更新` : ''}`;
  $('stale').hidden = !(lastOk && now - lastOk > STALE_MS);
}
/* ---------- 車站位置地圖 ---------- */
let map = null, mapKey = '', layers = [];
function initMap() {
  if (map || !window.L) return;
  map = L.map('map', { zoomControl: false, tap: false });
  const lands = 'https://mapapi.hkmapservice.gov.hk/gs/api/v1.0.0/xyz';
  let ok = 0, bad = 0, switched = false;
  const base = L.tileLayer(`${lands}/basemap/WGS84/{z}/{x}/{y}.png`, { maxZoom: 20, minZoom: 10,
    attribution: '<a href="https://api.portal.hkmapservice.gov.hk/disclaimer" target="_blank" rel="noopener">© 地圖由地政總署提供</a> <img src="https://api.hkmapservice.gov.hk/mapapi/landsdlogo.jpg" alt="地政總署" style="height:18px;width:18px;vertical-align:middle" onerror="this.remove()">' }).addTo(map);
  const label = L.tileLayer(`${lands}/label/hk/tc/WGS84/{z}/{x}/{y}.png`, { maxZoom: 20, minZoom: 10 }).addTo(map);
  base.on('tileload', () => ok++);
  base.on('tileerror', () => {
    if (++bad > 4 && !ok && !switched) {  // 政府地圖連唔到就改用 OpenStreetMap
      switched = true; map.removeLayer(base); map.removeLayer(label);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
    }
  });
}
function renderMap() {
  const t = picked || autoTarget, sec = $('mapSec');
  if (!t || !origin || !D.stops[t.s]) { sec.hidden = true; return; }
  sec.hidden = false;
  const st = D.stops[t.s], m = dist(origin.lat, origin.lng, st[0], st[1]);
  $('mapTitle').textContent = `${t.label} 上車站：${st[2]} · ${Math.round(m)} 米 · 行大約 ${Math.max(1, Math.round(walkMin(m)))} 分鐘`;
  setHTML($('goWrap'), `<a class="go" href="${walkUrl(st)}" target="_blank" rel="noopener">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2l7 19-7-4-7 4z"/></svg>
    用 Google Maps 帶我去<span>${esc(st[2])}</span></a>`);
  initMap(); if (!map) return;
  const key = `${t.s}|${origin.lat.toFixed(4)}|${origin.lng.toFixed(4)}`;
  if (key === mapKey) return;
  mapKey = key; layers.forEach((l) => map.removeLayer(l));
  const me = [origin.lat, origin.lng], to = [st[0], st[1]];
  layers = [
    L.polyline([me, to], { color: '#FAC775', weight: 3, dashArray: '6 8' }).addTo(map),
    L.circleMarker(me, { radius: 9, color: '#FFFFFF', weight: 3, fillColor: '#378ADD', fillOpacity: 1 }).addTo(map).bindTooltip('你', { permanent: true, direction: 'left', className: 'tip' }),
    L.marker(to, { icon: L.divIcon({ className: '', html: '<div class="pin">上車</div>', iconSize: [44, 28], iconAnchor: [22, 28] }) }).addTo(map),
  ];
  map.invalidateSize();
  map.fitBounds(L.latLngBounds([me, to]), { padding: [40, 40], maxZoom: 18 });
}
function pickFrom(ev) {
  const b = ev.target.closest('[data-s]'); if (!b) return;
  picked = { s: +b.dataset.s, label: b.dataset.l };
  render(); $('mapSec').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
$('near').addEventListener('click', pickFrom);
$('alts').addEventListener('click', pickFrom);
function render() { const now = Date.now(); renderStatus(now); renderRoutes(now); renderNear(now); renderMap(); }

/* ---------- 更新循環 ---------- */
async function refresh() {
  if (!D || !origin || busy) return;
  busy = true; render();
  try { await Promise.all([refreshNear(), refreshRoutes()]); lastRefresh = Date.now(); }
  finally { busy = false; render(); }
}
setInterval(() => { if (document.visibilityState === 'visible') render(); }, 1000);
setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, REFRESH_MS);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { cache.clear(); refresh(); } });

/* ---------- 定位 ---------- */
function setOrigin(pos) {
  here = { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy };
  if (!origin || dist(origin.lat, origin.lng, here.lat, here.lng) > 60) { origin = { ...here }; cache.clear(); refresh(); }
}
function geoErr(e) {
  $('status').textContent = e.code === 1 ? '冇定位權限：iPhone 請去「設定 > 私隱與安全性 > 定位服務 > Safari 網站」揀「使用 App 期間」，再撳右上角定位掣' : '暫時攞唔到位置，請撳定位掣再試';
  setHTML($('near'), `<div class="empty">需要位置先可以搵附近車站</div>`);
}
function locate(force) {
  if (!navigator.geolocation) return geoErr({ code: 0 });
  if (force) { origin = null; navigator.geolocation.getCurrentPosition(setOrigin, geoErr, { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }); }
}
$('locBtn').onclick = () => { $('status').textContent = '定位中…'; locate(true); };

/* ---------- 地點搜尋 ---------- */
function hk80(N, E) {
  const a = 6378388, e2 = 6.722670022e-3, e4 = e2 * e2, N0 = 819069.8, E0 = 836694.05, r = Math.PI / 180;
  const lat0 = (22 + 18 / 60 + 43.68 / 3600) * r, lng0 = (114 + 10 / 60 + 42.8 / 3600) * r;
  const A0 = 1 - e2 / 4 - 3 * e4 / 64, A2 = 3 / 8 * (e2 + e4 / 4), A4 = 15 / 256 * e4;
  const M = (p) => a * (A0 * p - A2 * Math.sin(2 * p) + A4 * Math.sin(4 * p));
  const Mt = M(lat0) + (N - N0); let p = lat0;
  for (let i = 0; i < 10; i++) p += (Mt - M(p)) / (a * (1 - e2));
  const s = Math.sin(p), t = Math.tan(p), nu = a / Math.sqrt(1 - e2 * s * s), rho = a * (1 - e2) / Math.pow(1 - e2 * s * s, 1.5), psi = nu / rho, dE = E - E0;
  const lat = p - (t / rho) * (dE * dE / (2 * nu));
  const lng = lng0 + dE / (Math.cos(p) * nu) - (dE ** 3 / (6 * nu ** 3)) * (psi + 2 * t * t) / Math.cos(p);
  return { lat: lat / r - 5.5 / 3600, lng: lng / r + 8.8 / 3600 };
}
// 「天水圍地鐵站」、「MTR 天水圍」、「天水圍 站」都要搵到「天水圍站」
function localSearch(q) {
  const norm = (t) => t.replace(/\s+/g, '').toLowerCase().replace(/[（(]/g, '(').replace(/[）)]/g, ')');
  let k = norm(q).replace(/地鐵|港鐵|鐵路|mtr|輕鐵/g, '');
  if (!k) return [];
  const keys = [k]; if (k.endsWith('站') && k.length > 1) keys.push(k.slice(0, -1));
  q.trim().split(/\s+/).map(norm).filter((t) => t.length > 1).sort((a, b) => b.length - a.length).forEach((t) => keys.push(t));
  const g = new Map();
  for (const kk of keys) {
    D.stops.forEach((s) => {
      const n = norm(s[2]);
      if (!n.includes(kk)) return;
      const key = s[3] === 'MTR' ? 'M' + s[2] : s[2];
      if (!g.has(key)) g.set(key, { name: s[2], la: 0, lo: 0, n: 0, mtr: s[3] === 'MTR', exact: n === kk || n === kk + '站' });
      const x = g.get(key); x.la += s[0]; x.lo += s[1]; x.n++;
    });
    if (g.size) break;
  }
  return [...g.values()].sort((a, b) => (b.exact - a.exact) || (b.mtr - a.mtr) || (a.name.length - b.name.length)).slice(0, 8)
    .map((x) => ({ name: x.name, sub: x.mtr ? '港鐵站' : '車站', lat: x.la / x.n, lng: x.lo / x.n }));
}
let geoOk = null;
async function geoSearch(q) {
  let j = await fetchJSON(`${API.geo}?q=${encodeURIComponent(q)}`, 8000);
  if (!Array.isArray(j)) j = await fetchJSON(`${API.geo2}?q=${encodeURIComponent(q)}`, 8000);
  geoOk = Array.isArray(j);
  if (!geoOk) return [];
  const noCode = (t) => (t || '').replace(/\s*[（(](?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{5,}[)）]\s*$/, '').trim();
  return j.slice(0, 6).map((x) => ({ name: noCode(x.nameZH) || x.addressZH, sub: x.addressZH || x.districtZH || '', ...hk80(x.y, x.x) }))
    .filter((x) => x.name && x.lat > 22 && x.lat < 22.7);
}
let found = [];
$('searchForm').onsubmit = async (ev) => {
  ev.preventDefault();
  const q = $('dest').value.trim(); if (!q || !D) return;
  const box = $('results'); box.hidden = false; box.innerHTML = `<button type="button" disabled>搜尋中…</button>`;
  const [g, l] = await Promise.all([geoSearch(q), Promise.resolve(localSearch(q))]);
  found = [...l.filter((x) => x.sub === '港鐵站'), ...g, ...l.filter((x) => x.sub !== '港鐵站')].slice(0, 10);
  const note = geoOk ? '' : `<button type="button" disabled><span class="sub">地址搜尋服務暫時連唔到，只搜尋咗車站名</span></button>`;
  box.innerHTML = (found.length ? found.map((x, i) => `<button type="button" data-i="${i}">${esc(x.name)}<span class="sub">${esc(x.sub)}</span></button>`).join('')
    : `<button type="button" disabled>搵唔到「${esc(q)}」，試下輸入地區或者車站名</button>`) + note;
};
$('results').onclick = (ev) => {
  const b = ev.target.closest('button[data-i]'); if (!b) return;
  setDest(found[+b.dataset.i]);
};
function setDest(x) {
  dest = x; picked = null; $('dest').value = x.name; $('results').hidden = true; $('clearDest').hidden = false;
  cands = []; markChips(); render(); refresh();
}
$('clearDest').onclick = () => { dest = null; picked = null; autoTarget = null; cands = []; $('dest').value = ''; $('clearDest').hidden = true; markChips(); render(); };

/* ---------- 常去地點（只存喺呢部手機） ---------- */
const places = () => { try { return JSON.parse(localStorage.getItem('places') || '{}'); } catch { return {}; } };
function markChips() {
  const pl = places();
  document.querySelectorAll('[data-place]').forEach((b) => {
    const k = b.dataset.place, x = pl[k];
    b.classList.toggle('on', !!(x && dest && x.lat === dest.lat && x.lng === dest.lng));
    b.title = x ? x.name : '未設定';
  });
}
$('chips').onclick = (ev) => {
  const b = ev.target.closest('[data-place]'); if (!b) return;
  const x = places()[b.dataset.place];
  if (x) setDest(x);
  else $('status').textContent = `未設定「${b.textContent}」：先搜尋一個地點，揀咗之後撳「設為 ${b.textContent}」`;
};
$('saveRow').onclick = (ev) => {
  const b = ev.target.closest('[data-save]'); if (!b || !dest) return;
  try { const pl = places(); pl[b.dataset.save] = dest; localStorage.setItem('places', JSON.stringify(pl)); } catch {}
  $('status').textContent = `已將「${dest.name}」設為${b.textContent}`; markChips();
};

/* ---------- 啟動 ---------- */
async function boot() {
  try {
    D = await (await fetch('data.json')).json();
  } catch { $('status').textContent = '車站資料載入失敗，請重新整理'; return; }
  stopPats = D.stops.map(() => []);
  D.pats.forEach((p, pi) => p.s.forEach((s, pos) => stopPats[s].push([pi, pos])));
  D.stops.forEach((s, i) => { const k = cell(s[0], s[1]); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i); });
  markChips();
  if (!navigator.geolocation) return geoErr({ code: 0 });
  navigator.geolocation.watchPosition(setOrigin, geoErr, { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 });
}
boot();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
