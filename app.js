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
const NEAR_R = 350, ORIG_R = 900, DEST_R = 900, MTR_R = 900;   // 上車同落車都計行 15 分鐘內

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let D = null, stopPats = null, grid = new Map();
let here = null, origin = null, dest = null, manualOrigin = null;   // manualOrigin：用戶自己揀嘅起點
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
    if (!j) return null;   // null = 網絡問題攞唔到；[] = 真係冇班次
    return (j.data || []).filter((x) => x.route === p.r && x.dir === p.k[0] && String(x.service_type) === String(p.k[1]) && x.eta)
      .map((x) => ({ t: hkt(x.eta), live: !/原定/.test(x.rmk_tc || '') }));
  }
  if (p.co === 'CTB') {
    const j = await cached(`ctb:${sid}:${p.r}`, `${API.ctb}/eta/CTB/${sid}/${p.r}`);
    if (!j) return null;
    return (j.data || []).filter((x) => x.dir === p.k[0] && x.eta).map((x) => ({ t: hkt(x.eta), live: !/預定|原定/.test(x.rmk_tc || '') }));
  }
  if (p.co === 'GMB') {
    const j = await cached('gmb:' + sid, `${API.gmb}/eta/stop/${sid}`);
    if (!j) return null;
    const seq = p.k[2][pos];
    const row = (j?.data || []).find((x) => x.route_id === p.k[0] && x.route_seq === p.k[1] && x.stop_seq === seq && x.enabled);
    return (row?.eta || []).map((x) => ({ t: hkt(x.timestamp), live: !/未開出|預定|Scheduled/i.test((x.remarks_tc || '') + (x.remarks_en || '')) }));
  }
  if (p.co === 'NLB') {
    const j = await cached(`nlb:${p.k[0]}:${sid}`, `${API.nlb}/stop.php?action=estimatedArrivals&routeId=${p.k[0]}&stopId=${sid}&language=zh`);
    if (!j) return null;
    return (j?.estimatedArrivals || []).map((x) => ({ t: hkt(x.estimatedArrivalTime), live: x.departed == 1 && x.noGPS != 1 }));
  }
  if (p.co === 'MTR') {
    const j = await cached(`mtr:${p.k[0]}:${sid}`, `${API.mtr}?line=${p.k[0]}&sta=${sid}`);
    if (!j || !j.data) return null;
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
    if (p.co === 'MTR') { t += 0.6 + d / (d > 2500 ? 1100 : d > 1200 ? 800 : 600); continue; }  // 長路段（例如屯馬綫新界段）快好多
    const v = (d < 600 ? 300 : d < 1500 ? 450 : 650) * (p.co === 'GMB' ? 1.15 : 1);
    t += 0.4 + (d * 1.25) / v;
  }
  return t;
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
  await Promise.all(items.map(async (it) => { it.etas = (await etas(it.pi, it.pos, true)) || []; }));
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
const walkUrl = (st, from) => `https://www.google.com/maps/dir/?api=1${from ? `&origin=${from.lat},${from.lng}` : ''}&destination=${st[3] === 'MTR' ? encodeURIComponent('港鐵' + st[2]) : `${st[0]},${st[1]}`}&travelmode=walking`;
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
    .filter((r) => r.nx).sort((a, b) => a.nx.t - b.nx.t).slice(0, 20);
  const shown = showAllNear ? rows : rows.slice(0, 8);
  if (!rows.length) { setHTML(box, `<div class="empty">${busy ? '載入中…' : '附近搵唔到車站或者暫時冇班次'}</div>`); return; }
  if (!picked && !dest) autoTarget = { s: rows[0].si, label: `${CO[rows[0].p.co][0]} ${rows[0].p.r}` };
  setHTML(box, shown.map((r) => `<button type="button" class="card${picked && picked.s === r.si && picked.label === CO[r.p.co][0] + ' ' + r.p.r ? ' sel' : ''}" data-s="${r.si}" data-l="${esc(CO[r.p.co][0] + ' ' + r.p.r)}">${routeCell(r.p)}
    <div class="mid"><div class="a">往 ${esc(r.dest)}</div><div class="b">${esc(r.st[2])} · ${Math.round(r.m)} 米</div></div>
    ${etaCell(r.nx, now)}</button>`).join('') + (rows.length > 8 ? `<button type="button" class="more" data-more="1">${showAllNear ? '顯示少啲' : `顯示更多（仲有 ${rows.length - 8} 班）`}</button>` : ''));
}
let showAllNear = false;
/* ---------- 路線搜尋：直達 + 一次轉車 ---------- */
const AVG_WAIT = { MTR: 2.5, GMB: 6, KMB: 6, CTB: 6, NLB: 10 };
const XFER_R = 300, XFER_BUF = 2;
const cumCache = new Map();
function cumT(pi) {             // 每條路線由起點計嘅累積搭車分鐘，避免重複計
  let c = cumCache.get(pi); if (c) return c;
  const p = D.pats[pi]; c = [0];
  for (let i = 0; i < p.s.length - 1; i++) c.push(c[i] + rideMin(pi, i, i + 1));
  cumCache.set(pi, c); return c;
}
const ride = (pi, a, b) => { const c = cumT(pi); return c[b] - c[a]; };
const rkey = (p) => `${p.co}|${p.r}|${p.d}|${p.k.slice(0, 2).join()}`;   // 同一條線嘅正常同特別班次分開計，冇開嗰個唔會蓋過有開嗰個
const rname = (p) => `${p.co}|${p.r}|${p.d}`;
const stationWalk = (p) => (p.co === 'MTR' ? 2 : 0);   // 入閘、落月台
const nearCache = new Map();
function nearStops(s) {
  let r = nearCache.get(s); if (r) return r;
  const st = D.stops[s]; r = stopsNear(st[0], st[1], XFER_R, XFER_R); nearCache.set(s, r); return r;
}
function findCandidates(o, d) {
  const os = stopsNear(o.lat, o.lng, ORIG_R), dsList = stopsNear(d.lat, d.lng, DEST_R), ds = new Map(dsList);
  // 每條路線只保留最近嘅上車站
  const board = new Map(), boardRoutes = new Set();
  for (const [s, mo] of os) for (const [pi, pos] of stopPats[s]) {
    const p = D.pats[pi]; if (pos >= p.s.length - 1) continue;
    const wO = walkMin(mo) + stationWalk(p), k = rkey(p);
    if (!board.has(k) || board.get(k).wO > wO) board.set(k, { pi, a: pos, wO });
    boardRoutes.add(rname(p));
  }
  const out = new Map();
  // 直達
  for (const { pi, a, wO } of board.values()) {
    const p = D.pats[pi];
    for (let j = a + 1; j < p.s.length; j++) {
      const md = ds.get(p.s[j]); if (md === undefined) continue;
      const wD = walkMin(md) + stationWalk(p), r = ride(pi, a, j), est = wO + AVG_WAIT[p.co] + r + wD;
      const k = 'd|' + rkey(p);
      if (!out.has(k) || out.get(k).est > est) out.set(k, { x: false, pi, a, b: j, wO, wD, ride: r, est });
    }
  }
  // 終點一邊：每個可能嘅轉車上車站，記低去到終點最快嘅幾條路線
  const toDest = new Map();
  for (const [s, md] of dsList) for (const [pi, pos] of stopPats[s]) {
    const p = D.pats[pi], wD = walkMin(md) + stationWalk(p);
    for (let k = 0; k < pos; k++) {
      const t = p.s[k], cost = ride(pi, k, pos) + wD + AVG_WAIT[p.co];
      let arr = toDest.get(t); if (!arr) toDest.set(t, (arr = []));   // k = 版本；n = 線名
      const ex = arr.find((e) => e.k === rkey(p));
      if (ex) { if (ex.cost > cost) Object.assign(ex, { pi, a: k, b: pos, wD, cost }); }
      else arr.push({ k: rkey(p), n: rname(p), pi, a: k, b: pos, wD, cost });
    }
  }
  for (const arr of toDest.values()) { arr.sort((x, y) => x.cost - y.cost); arr.length = Math.min(arr.length, 5); }
  // 起點一邊：沿第一程每個站，搵 300 米內可以轉嘅第二程
  for (const { pi, a, wO } of board.values()) {
    const p = D.pats[pi], kA = rkey(p);
    for (let j = a + 1; j < p.s.length; j++) {
      const t = p.s[j], rA = ride(pi, a, j);
      const base = wO + AVG_WAIT[p.co] + rA;
      const ts = D.stops[t];
      if (walkMin(dist(o.lat, o.lng, ts[0], ts[1])) <= base) continue;   // 直接行去呢個站仲快，搭第一程冇意思
      for (const [t2, mt] of nearStops(t)) {
        const cand = toDest.get(t2); if (!cand) continue;
        for (const e of cand) {
          if (e.n === rname(p) || boardRoutes.has(e.n)) continue;   // 同一條線，或者第二程喺起點附近已經搭得到，就唔使轉
          const q = D.pats[e.pi];
          const same = p.co === 'MTR' && q.co === 'MTR' && t === t2;
          const wT = same ? 3 : walkMin(mt) + stationWalk(p) + stationWalk(q);
          const est = base + wT + XFER_BUF + e.cost;
          const k = `x|${kA}|${e.k}`;
          if (!out.has(k) || out.get(k).est > est)
            out.set(k, { x: true, pi, a, b: j, wO, rideA: rA, wT, same, pi2: e.pi, a2: e.a, b2: e.b, wD: e.wD, ride2: ride(e.pi, e.a, e.b), est });
        }
      }
    }
  }
  const all = [...out.values()].sort((x, y) => x.est - y.est);
  const direct = all.filter((c) => !c.x).slice(0, 14), xfer = all.filter((c) => c.x);
  const bestDirect = direct.length ? direct[0].est : Infinity;
  // 轉車只保留同直達差唔多或者更快嘅幾條
  return [...direct, ...xfer.filter((c) => c.est < bestDirect + 10).slice(0, 8)];  // 最後由實時班次決定邊條最快
}
async function refreshRoutes() {
  if (!dest || !origin) return;
  const list = findCandidates(origin, dest);
  await Promise.all(list.map(async (c) => {
    [c.etas, c.etas2] = await Promise.all([etas(c.pi, c.a), c.x ? etas(c.pi2, c.a2) : null]);
  }));
  cands = list;
}
function evalCand(c, now) {
  const arrive = now + c.wO * 60000;
  const e = upcoming((c.etas || []).filter((x) => x.pos === undefined || x.pos >= c.b), arrive)[0];
  if (!e) return { c, total: Infinity };
  const wait = Math.max(0, (e.t - arrive) / 60000);
  if (!c.x) return { c, e, wait, total: c.wO + wait + c.ride + c.wD };
  // 第二程：預計去到轉車站嘅時間，再搵嗰時之後嘅班次
  const atT2 = Math.max(e.t, arrive) + (c.rideA + c.wT + XFER_BUF) * 60000;
  const list2 = (c.etas2 || []).filter((x) => x.pos === undefined || x.pos >= c.b2);
  if (c.etas2 && !list2.length) return { c, total: Infinity };   // 第二程而家冇班次，唔推薦
  const e2 = upcoming(list2, atT2)[0];
  const q = D.pats[c.pi2];
  const wait2 = e2 ? Math.max(0, (e2.t - atT2) / 60000) : AVG_WAIT[q.co];
  const total = (atT2 - now) / 60000 + wait2 + c.ride2 + c.wD;
  return { c, e, wait, e2, wait2, guess2: !e2, total };
}
const hhmm = (t) => new Date(t).toLocaleTimeString('zh-HK', { hour: '2-digit', minute: '2-digit', hour12: false });
const coSpan = (p) => `<span style="color:${CO[p.co][1]}">${CO[p.co][0]}</span> ${esc(p.r)}`;
const stateTxt = (e) => e ? (e.live ? '實時' : '時間表') : '估算';
let xferTarget = null;
function leaveHTML(b, now) {   // 車到站時間減行路時間 = 最遲出門時間
  const leave = b.e.t - b.c.wO * 60000, left = (leave - now) / 60000;
  if (left < 1) return `<div class="leave now">${manualOrigin ? '而家就要由起點出發' : '而家就要出門'}</div>`;
  return `<div class="leave">${hhmm(leave)} 前出門<span>仲有 ${Math.floor(left)} 分鐘</span></div>`;
}
function bestDirectHTML(b, now, walkNote, tag) {
  const p = D.pats[b.c.pi], from = D.stops[p.s[b.c.a]], to = D.stops[p.s[b.c.b]];
  const legs = [['行路', b.c.wO, '去' + from[2].slice(0, 6), '#D3D1C7'], ['等車', b.wait, stateTxt(b.e), b.e.live ? '#FAC775' : '#888780'],
    ['搭車', b.c.ride, '估算', '#85B7EB'], ['行路', b.c.wD, '去目的地', '#D3D1C7']];
  return `<div class="best">
    ${tag || '<div class="tag">最快 · 推薦 · 直達</div>'}
    <div><h1>${Math.ceil(b.total)}<small> 分鐘</small><span class="arr">約 ${hhmm(now + b.total * 60000)} 到達</span></h1></div>
    ${leaveHTML(b, now)}
    <div><div class="line">${coSpan(p)} <span class="dir">（${esc(p.co === 'MTR' && b.e.dest ? mtrName(b.e.dest) : p.d)}方向）</span></div>
    <div class="alight">喺 ${esc(from[2])} 上車 → 喺 <b>${esc(to[2])}</b> 落車</div>
    <div class="muted small">坐 ${b.c.b - b.c.a} 個站</div></div>
    <div class="bar">${legs.map((l) => `<div style="flex:${Math.max(l[1], 0.3)};background:${l[0] === '等車' ? l[3] : l[0] === '搭車' ? '#85B7EB' : '#5F5E5A'}"></div>`).join('')}</div>
    <div class="legs">${legs.map((l) => `<div><span class="l">${l[0]}</span><span class="n" style="color:${l[3]}">${Math.round(l[1])}<small> 分</small></span><span class="x" style="color:${l[3]}">${esc(l[2])}</span></div>`).join('')}</div>
    ${walkNote}</div>`;
}
function bestXferHTML(b, now, walkNote, tag) {
  const c = b.c, p = D.pats[c.pi], q = D.pats[c.pi2];
  const s0 = D.stops[p.s[c.a]], s1 = D.stops[p.s[c.b]], s2 = D.stops[q.s[c.a2]], s3 = D.stops[q.s[c.b2]];
  const m12 = Math.round(dist(s1[0], s1[1], s2[0], s2[1]));
  const xferTxt = c.same ? `喺${esc(s1[2])}轉綫，跟指示牌去${esc(q.r)}月台` : `落車後行 ${m12} 米去 ${esc(s2[2])}`;
  const segs = [[c.wO, '#5F5E5A'], [b.wait, b.e.live ? '#FAC775' : '#888780'], [c.rideA, '#85B7EB'], [c.wT + XFER_BUF + b.wait2, '#5F5E5A'], [c.ride2, '#85B7EB'], [c.wD, '#5F5E5A']];
  const step = (n, title, sub, cls = '') => `<li><b class="${cls}">${n}</b><div><div>${title}</div><div class="muted small">${sub}</div></div></li>`;
  return `<div class="best">
    ${tag || '<div class="tag">最快 · 推薦 · 轉車 1 次</div>'}
    <div><h1>${Math.ceil(b.total)}<small> 分鐘</small><span class="arr">約 ${hhmm(now + b.total * 60000)} 到達</span></h1></div>
    ${leaveHTML(b, now)}
    <div class="line">${coSpan(p)} <span class="muted">→</span> ${coSpan(q)}</div>
    <div class="bar">${segs.map((s) => `<div style="flex:${Math.max(s[0], 0.3)};background:${s[1]}"></div>`).join('')}</div>
    <ol class="steps">
      ${step(1, `行 ${Math.round(c.wO)} 分鐘去 ${esc(s0[2])}`, `等 ${Math.round(b.wait)} 分 · <span class="${b.e.live ? 'live' : 'sched'}">${stateTxt(b.e)}</span>`)}
      ${step(2, `搭 ${coSpan(p)} <span class="dir">（${esc(p.co === 'MTR' && b.e.dest ? mtrName(b.e.dest) : p.d)}方向）</span>，喺 <b>${esc(s1[2])}</b> 落車`, `坐 ${c.b - c.a} 個站 · 約 ${Math.round(c.rideA)} 分鐘`)}
      ${step('轉', xferTxt, `等 ${Math.round(b.wait2)} 分 · <span class="${b.e2 && b.e2.live ? 'live' : 'sched'}">${b.guess2 ? '估算' : '預計班次'}</span>`, 'x')}
      ${step(3, `搭 ${coSpan(q)} <span class="dir">（${esc(q.d)}方向）</span>，喺 <b>${esc(s3[2])}</b> 落車`, `坐 ${c.b2 - c.a2} 個站 · 約 ${Math.round(c.ride2)} 分鐘`)}
      ${step(4, `行 ${Math.round(c.wD)} 分鐘去目的地`, esc(dest.name))}
    </ol>
    ${walkNote}</div>`;
}
function renderRoutes(now) {
  const clearGo = () => { autoTarget = null; xferTarget = null; curRoute = null; };
  if (!dest) { $('routeSec').hidden = true; $('altSec').hidden = true; xferTarget = null; curRoute = null; return; }
  $('routeSec').hidden = false; $('altSec').hidden = false;
  const best = $('best'), alts = $('alts');
  if (!origin) { setHTML(best, `<div class="empty">等緊定位，定位之後會計路線</div>`); setHTML(alts, ''); clearGo(); return; }
  const directWalk = walkMin(dist(origin.lat, origin.lng, dest.lat, dest.lng));
  if (directWalk < 6) { setHTML(best, `<div class="empty">${esc(dest.name)} 好近，直接行路大約 ${Math.ceil(directWalk)} 分鐘</div>`); setHTML(alts, ''); clearGo(); $('altTitle').hidden = true; return; }
  if (!cands.length) { setHTML(best, `<div class="empty">${busy ? '計緊路線…' : `搵唔到去 ${esc(dest.name)} 嘅路線（直達或者轉車一次）`}</div>`); setHTML(alts, ''); clearGo(); $('altTitle').hidden = true; return; }
  const seen = new Set();   // 同一組合（例如港鐵分支）只顯示一次
  // 排序時轉車加 5 分鐘：轉車要明顯快過直達先推薦（顯示嘅時間仍然係真實估計）
  const XFER_PENALTY = 5, score = (x) => x.total + (x.c.x ? XFER_PENALTY : 0);
  const ok = cands.map((c) => evalCand(c, now)).filter((x) => x.total < Infinity).sort((a, b) => score(a) - score(b))
    .filter((x) => { const p = D.pats[x.c.pi], k = x.c.x ? `${p.co}${p.r}>${D.pats[x.c.pi2].co}${D.pats[x.c.pi2].r}` : `${p.co}${p.r}`; if (seen.has(k)) return false; seen.add(k); return true; });
  if (!ok.length) { curRoute = null; setHTML(best, `<div class="empty">相關路線暫時冇班次資料，請稍後再試</div>`); setHTML(alts, ''); clearGo(); return; }
  // A：用戶揀咗其他選擇，就顯示嗰條；揀咗嗰條消失咗就返去推薦
  let b = chosenKey && ok.find((x) => ckey(x.c) === chosenKey);
  const isChosen = !!b && b !== ok[0];
  if (!b) { chosenKey = null; b = ok[0]; }
  curRoute = b;
  const p = D.pats[b.c.pi];
  const walkNote = directWalk < b.total ? `<div class="muted small">提提你：直接行路大約 ${Math.ceil(directWalk)} 分鐘，可能仲快</div>` : '';
  const tag = isChosen ? `<div class="tagrow"><span class="tag">你揀咗嘅路線${b.c.x ? ' · 轉車 1 次' : ' · 直達'}</span><button type="button" class="back" data-back="1">← 返去推薦（${Math.ceil(ok[0].total)} 分）</button></div>` : '';
  setHTML(best, b.c.x ? bestXferHTML(b, now, walkNote, tag) : bestDirectHTML(b, now, walkNote, tag));
  autoTarget = { s: p.s[b.c.a], label: `${CO[p.co][0]} ${p.r}` };
  xferTarget = b.c.x ? { s: D.pats[b.c.pi2].s[b.c.a2], label: `${CO[D.pats[b.c.pi2].co][0]} ${D.pats[b.c.pi2].r}` } : null;
  const rest = ok.filter((x) => x !== b).slice(0, 4);
  $('altTitle').hidden = !rest.length;
  $('altTitle').textContent = isChosen ? '其他選擇（包括推薦路線）' : '其他選擇 · 撳一條睇詳細';
  setHTML(alts, rest.map((x) => {
    const q = D.pats[x.c.pi], f = D.stops[q.s[x.c.a]], isBest = x === ok[0];
    const last = x.c.x ? D.stops[D.pats[x.c.pi2].s[x.c.b2]] : D.stops[q.s[x.c.b]];
    const rc = x.c.x ? `<div class="rt"><b style="font-size:16px">${esc(q.r)}<br>→${esc(D.pats[x.c.pi2].r)}</b><span style="color:#FAC775">轉車</span></div>` : routeCell(q);
    const route = x.c.x ? `喺 ${esc(D.stops[q.s[x.c.b]][2])} 轉車，喺 <b>${esc(last[2])}</b> 落車` : `喺 <b>${esc(last[2])}</b> 落車`;
    return `<button type="button" class="card" data-key="${ckey(x.c)}">${rc}<div class="mid"><div class="a">${isBest ? '<span class="tag">推薦</span> ' : ''}${esc(f[2])} 上車</div>
    <div class="a2">${route}</div>
    <div class="b"><span class="${x.e.live ? 'live' : 'sched'}">等 ${Math.round(x.wait)} 分 · ${stateTxt(x.e)}</span> · 行 ${Math.round(x.c.wO + x.c.wD)} 分</div></div>
    <div class="eta"><b>${Math.ceil(x.total)}<small> 分</small></b></div></button>`;
  }).join(''));
}
const ckey = (c) => c.x ? `x|${c.pi}|${c.a}|${c.b}|${c.pi2}|${c.a2}|${c.b2}` : `d|${c.pi}|${c.a}|${c.b}`;
let chosenKey = null, curRoute = null;
$('alts').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-key]'); if (!b) return;
  chosenKey = b.dataset.key; picked = null; render();
  $('routeSec').scrollIntoView({ behavior: 'smooth', block: 'start' });
});
$('best').addEventListener('click', (ev) => { if (ev.target.closest('[data-back]')) { chosenKey = null; picked = null; render(); } });

function renderStatus(now) {
  if (!origin) return;
  const ago = lastRefresh ? Math.round((now - lastRefresh) / 1000) : null;
  const ns = stopsNear(origin.lat, origin.lng, 400)[0];
  const where = manualOrigin ? `由 ${manualOrigin.name} 出發` : ns ? `由 ${D.stops[ns[0]][2]} 附近出發` : '已定位';
  const acc = !manualOrigin && here && here.acc > 150 ? ` · 定位誤差約 ${Math.round(here.acc / 10) * 10} 米，建議撳定位掣再試` : '';
  $('status').textContent = `${where}${dest ? ' · 直達 + 轉車' : ''}${ago !== null ? ` · ${ago} 秒前更新` : ''}${acc}`;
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
const NAV_ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2l7 19-7-4-7 4z"/></svg>';
// Google Maps 步行導航：to 可以係車站（港鐵用站名）或者 {lat,lng}；from 冇就用手機位置
function navUrl(to, from) {
  const d = Array.isArray(to) ? (to[3] === 'MTR' ? encodeURIComponent('港鐵' + to[2]) : `${to[0]},${to[1]}`) : `${to.lat},${to.lng}`;
  const o = from ? (Array.isArray(from) ? `${from[0]},${from[1]}` : `${from.lat},${from.lng}`) : '';
  return `https://www.google.com/maps/dir/?api=1${o ? `&origin=${o}` : ''}&destination=${d}&travelmode=walking`;
}
const pinIcon = (txt, cls = '') => L.divIcon({ className: '', html: `<div class="pin ${cls}">${txt}</div>`, iconSize: [52, 28], iconAnchor: [26, 28] });
function renderMap() {
  const sec = $('mapSec');
  if (!origin) { sec.hidden = true; return; }
  if (!picked && curRoute && dest) return renderRouteMap(curRoute);
  const t = picked || autoTarget;
  if (!t || !D.stops[t.s]) { sec.hidden = true; return; }
  sec.hidden = false;
  const st = D.stops[t.s], m = dist(origin.lat, origin.lng, st[0], st[1]);
  $('mapTitle').textContent = `${t.label} 上車站：${st[2]} · ${Math.round(m)} 米 · 行大約 ${Math.max(1, Math.round(walkMin(m)))} 分鐘`;
  setHTML($('goWrap'), `<a class="go" href="${navUrl(st, manualOrigin)}" target="_blank" rel="noopener">${NAV_ICON} 用 Google Maps 帶我去<span>${esc(st[2])}</span></a>`);
  initMap(); if (!map) return;
  const key = `s|${t.s}|${origin.lat.toFixed(4)}|${origin.lng.toFixed(4)}`;
  if (key === mapKey) return;
  mapKey = key; layers.forEach((l) => map.removeLayer(l));
  const me = [origin.lat, origin.lng], to = [st[0], st[1]];
  layers = [
    L.polyline([me, to], { color: '#FAC775', weight: 3, dashArray: '6 8' }).addTo(map),
    L.circleMarker(me, { radius: 9, color: '#FFFFFF', weight: 3, fillColor: '#378ADD', fillOpacity: 1 }).addTo(map).bindTooltip(manualOrigin ? '起點' : '你', { permanent: true, direction: 'left', className: 'tip' }),
    L.marker(to, { icon: pinIcon('上車') }).addTo(map),
  ];
  map.invalidateSize();
  map.fitBounds(L.latLngBounds([me, to]), { padding: [40, 40], maxZoom: 18 });
}
// B：成程路：行路（虛線）→ 第一程（實線）→ 轉車 → 第二程 → 行路去目的地
function renderRouteMap(r) {
  $('mapSec').hidden = false;
  const c = r.c, p = D.pats[c.pi], q = c.x ? D.pats[c.pi2] : null;
  const board = D.stops[p.s[c.a]], off1 = D.stops[p.s[c.b]];
  const board2 = q && D.stops[q.s[c.a2]], last = q ? D.stops[q.s[c.b2]] : off1;
  $('mapTitle').innerHTML = `成程路：<b>${esc(board[2])}</b> 上車${q ? ` → <b>${esc(off1[2])}</b> 轉車` : ''} → <b>${esc(last[2])}</b> 落車 → 行去目的地`;
  setHTML($('goWrap'), `<a class="go" href="${navUrl(board, manualOrigin)}" target="_blank" rel="noopener">${NAV_ICON} 帶我去上車站<span>${esc(board[2])}</span></a>
    ${q ? `<a class="go go2" href="${navUrl(board2, off1)}" target="_blank" rel="noopener">搭完第一程，帶我去轉車站<span>${esc(board2[2])}</span></a>` : ''}
    <a class="go go2" href="${navUrl(dest, last)}" target="_blank" rel="noopener">落車後，帶我去目的地<span>${esc(dest.name)}</span></a>
    <button type="button" class="go go3" data-ride="1">🚌 我上咗車，提我幾時落車</button>`);
  initMap(); if (!map) return;
  const key = `r|${ckey(c)}|${origin.lat.toFixed(4)}|${origin.lng.toFixed(4)}|${dest.lat}|${dest.lng}`;
  if (key === mapKey) return;
  mapKey = key; layers.forEach((l) => map.removeLayer(l));
  const ll = (st) => [st[0], st[1]], me = [origin.lat, origin.lng], end = [dest.lat, dest.lng];
  const leg1 = p.s.slice(c.a, c.b + 1).map((i) => ll(D.stops[i])), leg2 = q ? q.s.slice(c.a2, c.b2 + 1).map((i) => ll(D.stops[i])) : [];
  const walk = (a, b) => L.polyline([a, b], { color: '#D3D1C7', weight: 3, dashArray: '4 7' }).addTo(map);
  const line = (pts, col) => L.polyline(pts, { color: col, weight: 6, opacity: 0.9 }).addTo(map);
  const dots = (pts, col) => pts.slice(1, -1).map((x) => L.circleMarker(x, { radius: 3, color: col, weight: 2, fillColor: '#FFFFFF', fillOpacity: 1 }).addTo(map));
  layers = [walk(me, leg1[0]), line(leg1, CO[p.co][1]), ...dots(leg1, CO[p.co][1])];
  if (q) layers.push(walk(leg1[leg1.length - 1], leg2[0]), line(leg2, CO[q.co][1]), ...dots(leg2, CO[q.co][1]));
  const fin = q ? leg2[leg2.length - 1] : leg1[leg1.length - 1];
  layers.push(walk(fin, end),
    L.circleMarker(me, { radius: 9, color: '#FFFFFF', weight: 3, fillColor: '#378ADD', fillOpacity: 1 }).addTo(map).bindTooltip(manualOrigin ? '起點' : '你', { permanent: true, direction: 'left', className: 'tip' }),
    L.marker(leg1[0], { icon: pinIcon('上車') }).addTo(map),
    ...(q ? [L.marker(leg2[0], { icon: pinIcon('轉車', 'xf') }).addTo(map)] : []),
    L.marker(fin, { icon: pinIcon('落車', 'off') }).addTo(map),
    L.marker(end, { icon: pinIcon('目的地', 'dst') }).addTo(map));
  map.invalidateSize();
  map.fitBounds(L.latLngBounds([me, ...leg1, ...leg2, end]), { padding: [30, 30], maxZoom: 17 });
}
function pickFrom(ev) {
  if (ev.target.closest('[data-more]')) { showAllNear = !showAllNear; render(); return; }
  const b = ev.target.closest('[data-s]'); if (!b) return;
  picked = { s: +b.dataset.s, label: b.dataset.l };
  render(); $('mapSec').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
$('near').addEventListener('click', pickFrom);
$('alts').addEventListener('click', pickFrom);
/* ---------- E：搭車時提示幾時落車（用手機定位計去到邊個站） ---------- */
let rideMode = null, wake = null;
async function keepAwake(on) {   // 搭車時唔好熄螢幕（iPhone 要 iOS 16.4 或以上）
  try {
    if (on && 'wakeLock' in navigator && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); }
    if (!on && wake) { await wake.release(); wake = null; }
  } catch {}
}
function startRide() {
  if (!curRoute) return;
  if (!here) { $('status').textContent = '落車提示要用手機定位，請先允許「位置」'; return; }
  const c = curRoute.c;
  rideMode = { c: { ...c }, leg: 1, pos: c.a, buzzed: {} };
  keepAwake(true); render(); window.scrollTo({ top: 0, behavior: 'smooth' });
}
function endRide() { rideMode = null; keepAwake(false); render(); }
function buzz(k) { if (!rideMode.buzzed[k]) { rideMode.buzzed[k] = true; try { navigator.vibrate && navigator.vibrate([300, 150, 300]); } catch {} } }
function renderRide() {
  const bar = $('rideBar');
  if (!rideMode) { bar.hidden = true; setHTML(bar, ''); return; }
  bar.hidden = false;
  const c = rideMode.c, two = !!c.pi2 && c.pi2 !== undefined && c.x;
  const pat = rideMode.leg === 1 ? D.pats[c.pi] : D.pats[c.pi2];
  const a = rideMode.leg === 1 ? c.a : c.a2, b = rideMode.leg === 1 ? c.b : c.b2;
  // 搵最近嘅沿途車站，只會向前行，唔會倒退
  if (here) {
    let bestI = -1, bestM = Infinity;
    for (let i = rideMode.pos; i <= b; i++) { const st = D.stops[pat.s[i]], m = dist(here.lat, here.lng, st[0], st[1]); if (m < bestM) { bestM = m; bestI = i; } }
    if (bestI >= 0 && bestM < 350) rideMode.pos = Math.max(rideMode.pos, bestI);
  }
  const off = D.stops[pat.s[b]], left = b - rideMode.pos;
  const nearOff = here && dist(here.lat, here.lng, off[0], off[1]) < 150;
  const nextSt = rideMode.pos < b ? D.stops[pat.s[rideMode.pos + 1]][2] : off[2];
  let big, cls = '';
  if (left <= 0 || nearOff) { big = '到站！而家落車'; cls = 'now'; buzz('arrive' + rideMode.leg); }
  else if (left === 1) { big = '下一站落車！'; cls = 'soon'; buzz('next' + rideMode.leg); }
  else big = `仲有 ${left} 個站`;
  const legTxt = two ? `第 ${rideMode.leg} 程：` : '';
  const acc = here && here.acc > 120 ? `<div class="small">定位誤差約 ${Math.round(here.acc)} 米，站數可能有少少偏差</div>` : '';
  let actions = '';
  if (two && rideMode.leg === 1 && (left <= 0 || nearOff)) {
    const q = D.pats[c.pi2], b2 = D.stops[q.s[c.a2]];
    const guide = c.same ? `<div class="rb-guide">喺站內轉綫：跟指示牌去 <b>${esc(q.r)}</b> 月台</div>` : `<a class="rb-btn" href="${navUrl(b2, off)}" target="_blank" rel="noopener">帶我去轉車站 ${esc(b2[2])}</a>`;
    actions = `${guide}<button type="button" class="rb-btn" data-leg2="1">我上咗 ${esc(q.r)}</button>`;
  } else if (left <= 0 || nearOff) {
    actions = `<a class="rb-btn" href="${navUrl(dest, off)}" target="_blank" rel="noopener">帶我去目的地</a>`;
  }
  setHTML(bar, `<div class="rb ${cls}">
    <div class="rb-top"><span>${legTxt}${coSpan(pat)}（${esc(pat.d)}方向）</span><button type="button" class="rb-end" data-ride-end="1">結束</button></div>
    <div class="rb-big">${big}</div>
    <div>喺 <b>${esc(off[2])}</b> 落車${left > 1 ? ` · 下一站：${esc(nextSt)}` : ''}</div>${acc}
    ${actions ? `<div class="rb-act">${actions}</div>` : ''}</div>`);
}
document.addEventListener('click', (ev) => {
  if (ev.target.closest('[data-ride]')) startRide();
  else if (ev.target.closest('[data-ride-end]')) endRide();
  else if (ev.target.closest('[data-leg2]') && rideMode) { rideMode.leg = 2; rideMode.pos = rideMode.c.a2; render(); }
});
document.addEventListener('visibilitychange', () => { if (rideMode && document.visibilityState === 'visible') keepAwake(true); });
function render() { const now = Date.now(); renderStatus(now); renderRoutes(now); renderNear(now); renderMap(); renderRide(); }

/* ---------- 更新循環 ---------- */
let again = false;   // 計緊嗰陣改咗起點或者終點，計完即刻再計一次
async function refresh() {
  if (!D || !origin) return;
  if (busy) { again = true; return; }
  busy = true; render();
  try { await Promise.all([refreshNear(), refreshRoutes()]); lastRefresh = Date.now(); }
  finally { busy = false; render(); if (again) { again = false; refresh(); } }
}
setInterval(() => { if (document.visibilityState === 'visible') render(); }, 1000);
setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, REFRESH_MS);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { cache.clear(); refresh(); } });

/* ---------- 定位 ---------- */
function setOrigin(pos) {
  here = { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy };
  if (manualOrigin || rideMode) { if (rideMode) renderRide(); return; }   // 搭緊車時唔好重新計起點
  if (!origin || dist(origin.lat, origin.lng, here.lat, here.lng) > 60) { origin = { ...here }; cache.clear(); refresh(); }
}
function geoErr(e) {
  $('status').textContent = e.code === 1 ? '冇定位權限：iPhone 請去「設定 > 私隱與安全性 > 定位服務 > Safari 網站」揀「使用 App 期間」，再撳右上角定位掣' : '暫時攞唔到位置，請撳定位掣再試';
  setHTML($('near'), `<div class="empty">需要位置先可以搵附近車站</div>`);
}
function locate(force) {
  if (!navigator.geolocation) return geoErr({ code: 0 });
  if (force) { manualOrigin = null; $('from').value = ''; $('useMe').hidden = true; origin = null; navigator.geolocation.getCurrentPosition(setOrigin, geoErr, { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }); }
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
/* 兩個搜尋欄共用：「由邊度？」(from) 同「去邊度？」(dest) */
const recent = () => { try { return JSON.parse(localStorage.getItem('recent') || '[]'); } catch { return []; } };
function addRecent(x) {
  try { const r = recent().filter((y) => y.name !== x.name); r.unshift({ name: x.name, sub: x.sub || '', lat: x.lat, lng: x.lng }); localStorage.setItem('recent', JSON.stringify(r.slice(0, 5))); } catch {}
}
const FIELDS = {
  from: { input: 'from', box: 'fromResults', form: 'fromForm', pick: (x) => setFrom(x) },
  dest: { input: 'dest', box: 'results', form: 'searchForm', pick: (x) => setDest(x) },
};
const listHTML = (items, head = '') => (head ? `<button type="button" disabled><span class="sub">${head}</span></button>` : '') +
  items.map((x, i) => `<button type="button" data-i="${i}">${esc(x.name)}<span class="sub">${esc(x.sub || '')}</span></button>`).join('');
function closeLists() { for (const f of Object.values(FIELDS)) $(f.box).hidden = true; }
function showQuick(key) {   // 空白時顯示：屋企、公司、最近搜尋
  const f = FIELDS[key]; if ($(f.input).value.trim()) return;
  const pl = places(), quick = [];
  if (pl.home) quick.push({ ...pl.home, sub: '屋企' });
  if (pl.work) quick.push({ ...pl.work, sub: '公司' });
  const items = [...quick, ...recent().filter((r) => !quick.some((q) => q.name === r.name))];
  if (!items.length) return;
  closeLists(); const box = $(f.box); box._found = items; box._quick = true; box.hidden = false;
  box.innerHTML = listHTML(items, '常去同最近搜尋');
}
for (const [key, f] of Object.entries(FIELDS)) {
  $(f.form).onsubmit = async (ev) => {
    ev.preventDefault();
    const q = $(f.input).value.trim(); if (!q || !D) return;
    closeLists(); const box = $(f.box); box._quick = false; box.hidden = false; box.innerHTML = `<button type="button" disabled>搜尋中…</button>`;
    const [g, l] = await Promise.all([geoSearch(q), Promise.resolve(localSearch(q))]);
    const found = [...l.filter((x) => x.sub === '港鐵站'), ...g, ...l.filter((x) => x.sub !== '港鐵站')].slice(0, 10);
    box._found = found;
    const note = geoOk ? '' : `<button type="button" disabled><span class="sub">地址搜尋服務暫時連唔到，只搜尋咗車站名</span></button>`;
    box.innerHTML = (found.length ? listHTML(found) : `<button type="button" disabled>搵唔到「${esc(q)}」，試下輸入地區或者車站名</button>`) + note;
  };
  $(f.box).onclick = (ev) => {
    const b = ev.target.closest('button[data-i]'); if (!b) return;
    f.pick($(f.box)._found[+b.dataset.i]);
  };
  $(f.input).addEventListener('focus', () => showQuick(key));
  $(f.input).addEventListener('input', () => { if (!$(f.input).value.trim()) showQuick(key); else if ($(f.box)._quick) $(f.box).hidden = true; });
}
document.addEventListener('click', (ev) => { if (!ev.target.closest('.top')) closeLists(); });
function setDest(x) {
  if (!x.me) addRecent(x);
  dest = x; picked = null; $('dest').value = x.name; closeLists(); $('clearDest').hidden = false;
  cands = []; markChips(); render(); refresh();
}
$('clearDest').onclick = () => { dest = null; picked = null; autoTarget = null; cands = []; $('dest').value = ''; $('clearDest').hidden = true; markChips(); render(); };
// 自訂起點：手機定位唔會蓋過佢
function setFrom(x) {
  addRecent(x);
  manualOrigin = { name: x.name, sub: x.sub || '', lat: x.lat, lng: x.lng };
  origin = { lat: x.lat, lng: x.lng };
  $('from').value = x.name; closeLists(); $('useMe').hidden = false;
  picked = null; cands = []; nearRows = []; cache.clear(); render(); refresh();
}
function useMyLocation() {
  manualOrigin = null; $('from').value = ''; $('useMe').hidden = true; closeLists();
  picked = null; cands = []; nearRows = [];
  if (here) { origin = { lat: here.lat, lng: here.lng }; cache.clear(); render(); refresh(); }
  else { origin = null; $('status').textContent = '定位中…'; locate(true); }
}
$('useMe').onclick = useMyLocation;
$('swapBtn').onclick = () => {
  if (!dest) { $('status').textContent = '先揀「去邊度？」，先可以對調起點同終點'; return; }
  const oldFrom = manualOrigin || (here ? { name: '我嘅位置', sub: '', lat: here.lat, lng: here.lng, me: true } : null);
  const oldDest = dest;
  if (!oldFrom) { $('status').textContent = '未有起點：等定位完成，或者喺「由邊度？」揀一個地點'; return; }
  if (oldDest.me) useMyLocation(); else setFrom(oldDest);
  setDest(oldFrom);
};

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
  try {
    const pl = places(); pl[b.dataset.save] = dest; localStorage.setItem('places', JSON.stringify(pl));
    if (!places()[b.dataset.save]) throw new Error('not saved');
    $('status').textContent = `已將「${dest.name}」設為${b.textContent}`;
  } catch { $('status').textContent = '記唔住呢個地點：私密瀏覽模式唔可以儲存，請用一般模式開網站'; }
  markChips();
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
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((r) => r.update()).catch(() => {});
  // 有新版本裝好就自動換（第一次安裝唔使）
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && !window._reloaded) { window._reloaded = true; location.reload(); } });
}
