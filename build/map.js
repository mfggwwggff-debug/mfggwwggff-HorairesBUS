// ---------- Plan du réseau (canvas) ----------
const cv = $("#map"), ctx = cv.getContext("2d");
// Projection de Mercator (celle des fonds de carte), mise à l'échelle pour qu'une unité vaille
// un degré de latitude autour de Reims : 111 320 m par unité, comme avant.
const KX = Math.cos(49.25 * Math.PI / 180), DEG = 180 / Math.PI;
const PX = (lon) => lon * KX, PY = (lat) => Math.log(Math.tan(Math.PI / 4 + lat / 2 / DEG)) * DEG * KX;
const IX = (x) => x / KX, IY = (y) => (2 * Math.atan(Math.exp(y / KX / DEG)) - Math.PI / 2) * DEG;
const view = { cx: PX(4.03), cy: PY(49.255), s: 9000 };
const ZMIN = 1500, ZMAX = 120000;
let W = 0, H = 0, DPR = 1;
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const toS = (x, y) => [(x - view.cx) * view.s + W / 2, H / 2 - (y - view.cy) * view.s];
const fromS = (sx, sy) => [(sx - W / 2) / view.s + view.cx, view.cy - (sy - H / 2) / view.s];
const geoS = (lon, lat) => toS(PX(lon), PY(lat));
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const topInset = () => isMobile() ? (document.documentElement.classList.contains("standalone") ? 0 : (parseFloat(css("--sat")) || 0)) + 8 : 0; // #26 : appli iPhone, le plan commence déjà sous la barre d'état

// tracés : un par motif distinct
const shapeOfPat = net.pats.map((p) => p.sh >= 0 ? net.shapes[p.sh] : p.stops.map((q) => [net.Q[q][2], net.Q[q][1]]));
const routeShapes = net.R.map(() => new Set());
const shapeKey = (i) => net.pats[i].sh >= 0 ? "s" + net.pats[i].sh : "p" + i;
net.pats.forEach((p, i) => routeShapes[p.r].add(shapeKey(i)));
const keyToPts = new Map(); net.pats.forEach((p, i) => keyToPts.set(shapeKey(i), shapeOfPat[i]));
const hubs = new Set(net.P.map((p, i) => i).filter((i) => net.pRoutes[i].length >= 3));
// terminus : premier et dernier arrêt des parcours principaux (au moins 4 % des courses de la ligne)
const termini = (() => {
  const tot = net.R.map(() => 0); net.pats.forEach((p) => { tot[p.r] += p.nT; });
  const t = new Set();
  net.pats.forEach((p) => { if (p.nT >= 0.04 * tot[p.r]) { t.add(net.Q[p.stops[0]][0]); t.add(net.Q[p.stops[p.nS - 1]][0]); } });
  return t;
})();
// épaisseur selon l'importance : tram, puis BHNS et lignes fortes U1/U2, puis les autres bus
const STRONG = new Set(["O1", "O2", "U1", "U2"]);
const lineK = (ri) => net.R[ri].m === 1 ? 1.4 : STRONG.has(net.R[ri].s) ? 1 : 0.72;
// express et C : pointillés clairs dans le trait
const dotted = (ri) => /^E\d|^C$/.test(net.R[ri].s);
// pôles en capsule : autour de Gare Centre et d'Opéra, le plan resserre les lignes vers le pôle (sur ~260 m),
// les quais se regroupent et une capsule les réunit. Le tram garde son vrai tracé. Affichage seulement :
// les calculs (itinéraires, marche) gardent les vraies positions.
// encore en essai : seulement sur la page de test
const CAPS_ON = /\/test\//.test(location.pathname);
const POLES = ([]).map((nm) => net.P.findIndex((p) => p[0] === nm)).filter((i) => i >= 0).map((i) => {
  const qs = net.P[i][3].filter((q) => net.pats.some((p) => net.R[p.r].m !== 1 && p.stops.includes(q)));
  const cx = qs.reduce((a, q) => a + PX(net.Q[q][2]), 0) / qs.length, cy = qs.reduce((a, q) => a + PY(net.Q[q][1]), 0) / qs.length;
  return { P: i, qs, cx, cy, R: 260 / 111320 };
});
const WARP_A = 0.3;
function warp(x, y) {
  for (const o of POLES) {
    const dx = x - o.cx, dy = y - o.cy, d = Math.hypot(dx, dy);
    if (d >= o.R || d < 1e-12) continue;
    const u = d / o.R, h = u + (WARP_A - 1) * u * (1 - u) * (1 - u), k = h / u;
    return [o.cx + dx * k, o.cy + dy * k];
  }
  return [x, y];
}
const isTram = (ri) => net.R[ri].m === 1;
const WP = net.P.map((p) => warp(PX(p[2]), PY(p[1])));
const stopS = (i) => toS(WP[i][0], WP[i][1]);

// géométrie des motifs : tracé projeté, distances cumulées, position de chaque arrêt sur le tracé
const geoCache = new Map();
function patGeo(pi) {
  if (geoCache.has(pi)) return geoCache.get(pi);
  const p = net.pats[pi], tw = isTram(p.r), pts = shapeOfPat[pi].map(([lo, la]) => tw ? [PX(lo), PY(la)] : warp(PX(lo), PY(la)));
  const cum = [0]; for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const sOff = []; let from = 0;
  for (const q of p.stops) {
    const [x, y] = tw ? [PX(net.Q[q][2]), PY(net.Q[q][1])] : warp(PX(net.Q[q][2]), PY(net.Q[q][1]));
    let best = Infinity, bd = cum[from] || 0, bseg = from;
    const lim = Math.min(pts.length - 1, from + 400);
    for (let i = from; i < lim; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[i + 1], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1e-18;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2));
      const d = (ax + t * dx - x) ** 2 + (ay + t * dy - y) ** 2;
      if (d < best - 1e-14) { best = d; bd = cum[i] + t * Math.sqrt(L2); bseg = i; }
    }
    if (pts.length < 2) bd = 0;
    sOff.push(Math.max(bd, sOff.length ? sOff[sOff.length - 1] : 0)); from = bseg;
  }
  const g = { pts, cum, sOff };
  geoCache.set(pi, g); return g;
}
function pointAt(g, d) {
  const { pts, cum } = g;
  if (pts.length < 2) return [pts[0][0], pts[0][1], 0];
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= d) lo = m; else hi = m; }
  const L = cum[hi] - cum[lo] || 1e-12, t = Math.max(0, Math.min(1, (d - cum[lo]) / L));
  return [pts[lo][0] + t * (pts[hi][0] - pts[lo][0]), pts[lo][1] + t * (pts[hi][1] - pts[lo][1]), Math.atan2(pts[hi][1] - pts[lo][1], pts[hi][0] - pts[lo][0])];
}

// arrêts desservis dans un seul sens : sens de passage (angle à l'écran), calculé au premier besoin
let oneWayStops = null;
function getOneWay() {
  if (oneWayStops) return oneWayStops;
  const tot = net.R.map(() => 0); net.pats.forEach((p) => { tot[p.r] += p.nT; });
  const seen = new Map(); // P -> Map(route -> {dirs:Set, best:[nT, pi, k]})
  net.pats.forEach((p, pi) => {
    if (p.nT < 0.04 * tot[p.r]) return;
    p.stops.forEach((q, k) => {
      const P = net.Q[q][0];
      let m = seen.get(P); if (!m) seen.set(P, m = new Map());
      let e = m.get(p.r); if (!e) m.set(p.r, e = { dirs: new Set(), best: null });
      e.dirs.add(p.dir);
      if (k > 0 && k < p.nS - 1 && (!e.best || p.nT > e.best[0])) e.best = [p.nT, pi, k];
    });
  });
  oneWayStops = new Map();
  seen.forEach((m, P) => {
    if (termini.has(P)) return;
    let ang = null, ok = true;
    m.forEach((e) => {
      if (!ok) return;
      if (e.dirs.size > 1 || !e.best) { ok = false; return; }
      const g = patGeo(e.best[1]), a = pointAt(g, g.sOff[e.best[2]])[2];
      if (ang === null) ang = a;
      else if (Math.abs(Math.atan2(Math.sin(a - ang), Math.cos(a - ang))) > 1) ok = false;
    });
    if (ok && ang !== null) oneWayStops.set(P, -ang);
  });
  return oneWayStops;
}

// quais : lignes qui s'y arrêtent (parcours fréquents) et quais de terminus, calculés au premier besoin
let quayInfo = null;
// #62 (essai, page de test seulement) : plan des arrêts et des vélos, sans tracés ni bus en circulation.
// Toucher un arrêt ouvre ses horaires ; de près, chaque quai porte ses lignes et leurs directions ;
// stations Zébullo (GBFS, temps réel) avec les vélos et les places libres.
let PA = CAPS_ON && store.get("planArrets") !== false;
const quayDirs = new Map(); // quai → [[ligne, direction]]
function qDirs(q) {
  let L = quayDirs.get(q); if (L) return L;
  const tot = net.R.map(() => 0); net.pats.forEach((p) => { tot[p.r] += p.nT; });
  const m = new Map(), l = net.qp[q];
  for (let j = 0; j < l.length; j += 2) {
    const p = net.pats[l[j]], i = l[j + 1];
    if (i === p.nS - 1 || p.nT < 0.04 * tot[p.r] || net.hidden?.has(p.r)) continue;
    const k = p.r + "|" + p.h; m.set(k, [p.r, p.h, (m.get(k)?.[2] || 0) + p.nT]);
  }
  L = [...m.values()].sort((a, b) => (net.R[a[0]].m === 1 ? 0 : 1) - (net.R[b[0]].m === 1 ? 0 : 1) || a[0] - b[0] || b[2] - a[2]);
  quayDirs.set(q, L); return L;
}
const VLS = { st: [], at: 0, err: "", busy: false, urls: null };
const GBFS_URL = "https://api.gbfs.ecovelo.mobi/zebullo/gbfs.json";
async function vlsLoad() {
  if (VLS.busy || !PA) return; VLS.busy = true;
  try {
    if (!VLS.urls) {
      const j = await (await fetch(GBFS_URL, { cache: "no-store" })).json(), d = j.data || {};
      const feeds = d.feeds || (d.fr || d.en || Object.values(d)[0] || {}).feeds || [];
      VLS.urls = Object.fromEntries(feeds.map((f) => [f.name, f.url]));
    }
    const txt = (n) => Array.isArray(n) ? (n.find((x) => /^fr/.test(x.language)) || n[0] || {}).text || "" : n || "";
    if (!VLS.st.length && VLS.urls.station_information) {
      const j = await (await fetch(VLS.urls.station_information, { cache: "no-store" })).json();
      VLS.st = (j.data?.stations || []).map((x) => ({ id: String(x.station_id), name: txt(x.name).replace(/^\s*\d+\s*[-–]\s*/, ""), lat: +x.lat, lon: +x.lon, cap: x.capacity ?? null, bikes: null, docks: null, ok: true }));
    }
    if (VLS.urls.station_status) {
      const j = await (await fetch(VLS.urls.station_status, { cache: "no-store" })).json(), by = new Map(VLS.st.map((x) => [x.id, x]));
      for (const x of j.data?.stations || []) { const s2 = by.get(String(x.station_id)); if (!s2) continue; s2.bikes = x.num_bikes_available ?? x.num_vehicles_available ?? null; s2.docks = x.num_docks_available ?? null; s2.ok = x.is_renting !== false && x.is_renting !== 0; }
    }
    VLS.at = Date.now(); VLS.err = "";
  } catch (e) { VLS.err = "Stations Zébullo indisponibles"; }
  VLS.busy = false; drawMap();
}
setInterval(() => { if (PA && !document.hidden) vlsLoad(); }, 60000);
if (PA) vlsLoad();
function getQuays() {
  if (quayInfo) return quayInfo;
  const tot = net.R.map(() => 0); net.pats.forEach((p) => { tot[p.r] += p.nT; });
  const routes = new Map(), mid = new Set(), end = new Set(), byP = net.P.map(() => []);
  net.pats.forEach((p) => {
    if (p.nT < 0.04 * tot[p.r] || net.hidden?.has(p.r)) return;
    p.stops.forEach((q, k) => {
      let s = routes.get(q); if (!s) { routes.set(q, s = new Set()); byP[net.Q[q][0]].push(q); }
      s.add(p.r);
      (k === 0 || k === p.nS - 1 ? end : mid).add(q);
    });
  });
  const term = new Set([...end].filter((q) => !mid.has(q)));
  return (quayInfo = { routes, term, byP });
}
function nearOn(O, x, y) {
  let best = null;
  for (let i = 0; i < O.length - 1; i++) {
    const [ax, ay] = O[i], [bx, by] = O[i + 1], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2)) : 0;
    const px = ax + t * dx, py = ay + t * dy, d = Math.hypot(px - x, py - y);
    if (!best || d < best.d) { const L = Math.sqrt(L2) || 1; best = { d, x: px, y: py, tx: dx / L, ty: dy / L }; }
  }
  return best;
}

// ---------- véhicules : position estimée ----------
// Entre deux arrêts, le bus avance le long du tracé au prorata du temps écoulé entre le départ du
// précédent et l'arrivée au suivant. Horaires temps réel si la course est suivie, théoriques sinon.
let showBuses = store.get("buses") !== false;
const VMEM = new Map(); // dernière position affichée de chaque course (#34)
// #39 : horaires « pour placer le véhicule » (plan et Mon bus) :
// - temps réel à la seconde près (au lieu de la minute) ;
// - arrêts annoncés à la même minute étalés selon la distance (le GTFS est à la minute : 8,6 % des tronçons durent « 0 min ») ;
// - temps d'arrêt à chaque arrêt : le tram s'arrête au moins 15 s, le bus 1,5 s (arrivée à l'heure, départ ensuite).
const DWELL = { tram: 0.25, bus: 0.025 };
const RTC = new Map();
function runTimes(pi, k, dk) {
  const p = net.pats[pi], live = isLive(net, p, k, dk), key = pi + ":" + k + ":" + dk + ":" + (live ? net.rtVer : 0);
  if (RTC.has(key)) return RTC.get(key);
  const n = p.nS, o = k * n, [A0, D0] = live && p.LAf ? [p.LAf, p.LDf] : [p.A, p.D];
  const a = Float64Array.from(A0.subarray(o, o + n)), d = Float64Array.from(D0.subarray(o, o + n));
  const g = typeof patGeo === "function" ? patGeo(pi) : null, so = (i) => g ? g.sOff[i] : i;
  // arrêts « à la même minute » : étalés jusqu'au suivant (sans dépasser une minute), selon la distance
  for (let s = 0; s < n - 1;) {
    let e = s; while (e + 1 < n && a[e + 1] === d[s] && d[e + 1] === a[e + 1]) e++;
    if (e > s) {
      const v = d[s], w = e + 1 < n ? a[e + 1] : v + 0.5, span = Math.min(1, w - v), L = so(e + 1 < n ? e + 1 : e) - so(s);
      for (let m = s + 1; m <= e; m++) { const f = L > 0 ? (so(m) - so(s)) / L : (m - s) / (e - s + 1); a[m] = d[m] = v + span * f; }
    }
    s = e + 1;
  }
  // temps d'arrêt (pas au départ du terminus, où le véhicule attend déjà son heure)
  const dw = p.r != null && net.R[p.r].m === 1 ? DWELL.tram : DWELL.bus;
  for (let i = 1; i < n - 1; i++) d[i] = Math.max(d[i], Math.min(a[i] + dw, a[i] + 0.6 * (a[i + 1] - a[i])));
  const out = { a, d };
  if (RTC.size > 3000) RTC.clear();
  RTC.set(key, out); return out;
}
// #39 / #44 : arrêt confirmé par le temps réel. Une course suivie en temps réel ne dépasse pas le premier arrêt
// que le flux n'a pas encore confirmé : elle reste juste avant, « à l'approche ». Assoupli le 15 nov. au soir
// (le bus restait 4 arrêts en arrière) : 45 s au plus, puis la position reprend l'estimation sans garder de retard.
const HOLD = 0.75;
function rtHold(p, k, R, t, live) {
  if (!live || !p.conf) return t;
  const c = p.conf[k]; if (c < -1 || c + 1 >= p.nS) return t;
  const lim = c + 1 === 0 ? R.d[0] : R.a[c + 1] - 0.02; // terminus : à quai jusqu'au départ confirmé
  const over = t - lim;
  return over <= 0 || over > HOLD ? t : lim;
}
// #39 : le bus ralentit à l'approche des arrêts (et en repart doucement) et aux feux tricolores (FEUX, relevés dans OSM).
// Le temps d'un tronçon est réparti selon un « coût » le long du chemin : plus élevé près des arrêts et des feux.
const FEUX = /*__FEUX__*/null;
let FEUX_GRID = null, M_U = 0;
const SEGC = new Map();
// feux à moins de r (unités du plan) d'un point, via une grille de cases de 150 m
function feuxNear(x, y, r) {
  if (!FEUX) return [];
  const C = 150 / M_U;
  if (!FEUX_GRID) { FEUX_GRID = new Map(); for (const [la, lo] of FEUX) { const fx = PX(lo), fy = PY(la), key = Math.floor(fx / C) + ":" + Math.floor(fy / C); if (!FEUX_GRID.has(key)) FEUX_GRID.set(key, []); FEUX_GRID.get(key).push([fx, fy]); } }
  const gx = Math.floor(x / C), gy = Math.floor(y / C), n = Math.ceil(r / C), out = [];
  for (let i = -n; i <= n; i++) for (let j = -n; j <= n; j++) for (const f of FEUX_GRID.get((gx + i) + ":" + (gy + j)) || []) if (Math.hypot(f[0] - x, f[1] - y) < r) out.push(f);
  return out;
}
function segProfile(pi, i) {
  const key = pi + ":" + i; if (SEGC.has(key)) return SEGC.get(key);
  const g = patGeo(pi), d0 = g.sOff[i], d1 = g.sOff[i + 1], L = d1 - d0;
  if (!M_U) M_U = distM(49.25, 4.03, 49.25, 4.04) / Math.abs(PX(4.04) - PX(4.03));
  const Lm = L * M_U, N = 32, out = { d0, L, cum: [0] };
  if (!(Lm > 30)) { out.lin = true; SEGC.set(key, out); return out; }
  // feux à moins de 20 m du chemin, ramenés sur le tronçon (en mètres depuis l'arrêt de départ)
  const sig = [];
  if (FEUX && !g.pts.some((p) => p === undefined)) {
    for (let s = 0; s < g.pts.length - 1; s++) {
      if (g.cum[s + 1] < d0 || g.cum[s] > d1) continue;
      const [ax, ay] = g.pts[s], [bx, by] = g.pts[s + 1], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1e-18;
      for (const [fx, fy] of feuxNear((ax + bx) / 2, (ay + by) / 2, Math.sqrt(L2) / 2 + 20 / M_U)) {
        const u = Math.max(0, Math.min(1, ((fx - ax) * dx + (fy - ay) * dy) / L2));
        if (Math.hypot(ax + u * dx - fx, ay + u * dy - fy) * M_U > 20) continue;
        const at = (g.cum[s] + u * Math.sqrt(L2) - d0) * M_U;
        if (at > 25 && at < Lm - 25 && !sig.some((v) => Math.abs(v - at) < 30)) sig.push(at);
      }
    }
  }
  const ramp = Math.min(80, Lm / 3), cost = (x) => {
    let c = 1;
    if (x < ramp) c += 1.4 * (1 - x / ramp); if (Lm - x < ramp) c += 1.4 * (1 - (Lm - x) / ramp); // départ et arrivée en douceur
    for (const s of sig) { const e = Math.abs(x - s); if (e < 50) c += 1.6 * (1 - e / 50); }   // feu : ralentit, parfois s'arrête
    return c;
  };
  for (let n = 1; n <= N; n++) { const xa = Lm * (n - 1) / N, xb = Lm * n / N; out.cum.push(out.cum[n - 1] + (cost(xa) + 4 * cost((xa + xb) / 2) + cost(xb)) / 6 * (xb - xa)); }
  out.N = N; out.sig = sig.length; SEGC.set(key, out); return out;
}
// fraction du temps de trajet → distance (unités du plan) sur le tronçon i → i+1
function segAt(pi, i, f) {
  const P = segProfile(pi, i); f = Math.max(0, Math.min(1, f));
  if (P.lin) return P.d0 + f * P.L;
  const tgt = f * P.cum[P.N]; let n = 1; while (n < P.N && P.cum[n] < tgt) n++;
  const u = (tgt - P.cum[n - 1]) / ((P.cum[n] - P.cum[n - 1]) || 1);
  return P.d0 + P.L * (n - 1 + u) / P.N;
}
// position d'une course à l'instant t (minutes depuis minuit d'aujourd'hui)
function posOf(pi, k, dk, t0, today) {
  const p = net.pats[pi], off = (dk - today) * 1440, o = k * p.nS;
  const [A, D] = arr(net, p, dk);
  if (t0 < D[o] + off || t0 > A[o + p.nS - 1] + off) return null;
  const live = isLive(net, p, k, dk);
  // même avance que Mon bus pour les courses en temps réel (le flux a un peu de retard sur la réalité)
  const R = runTimes(pi, k, dk), RA = R.a, RD = R.d, t = rtHold(p, k, R, t0 - off + (live && typeof RT_LEAD === "number" ? RT_LEAD : 0), live);
  let i = 0; while (i < p.nS - 1 && RA[i + 1] <= t) i++;
  const g = patGeo(pi);
  let d, nextI, atStop = false;
  if (t <= RD[i] && t >= RA[i]) { d = g.sOff[i]; nextI = i; atStop = true; }
  else if (i >= p.nS - 1) { d = g.sOff[p.nS - 1]; nextI = p.nS - 1; atStop = true; }
  else { const t1 = RD[i], t2 = RA[i + 1], f = t2 > t1 ? (t - t1) / (t2 - t1) : 1; d = segAt(pi, i, f); nextI = i + 1; }
  // #34 : si le temps réel annonce soudain du retard (feu rouge, bouchon), le bus reste immobile
  // à sa dernière position affichée au lieu de reculer, jusqu'à ce que l'estimation le rattrape
  const key = pi + ":" + k + ":" + dk, prev = VMEM.get(key);
  if (prev && d < prev.d) { d = prev.d; nextI = prev.nextI; atStop = prev.atStop; }
  VMEM.set(key, { d, nextI, atStop, t: t0 });
  if (VMEM.size > 400) for (const [kk, v] of VMEM) if (Math.abs(t0 - v.t) > 10) VMEM.delete(kk);
  const [x, y, ang] = pointAt(g, d);
  return { pi, k, dk, x, y, ang, live, nextI, atStop, next: A[o + nextI] + off, delay: live ? Math.round(A[o + nextI] - p.A[o + nextI]) : 0, r: p.r };
}
function vehicles() {
  const today = todayIdx(), t = nowMinF();
  if (today < 0 || today > net.nd) return [];
  const out = [];
  net.pats.forEach((p, pi) => {
    if (p.freq) return; // #76 : SUB non planifiée, pas de position estimée
    for (const dk of [today, today - 1]) {
      if (dk < 0 || dk >= net.nd) continue;
      for (let k = 0; k < p.nT; k++) {
        if (!net.svcOn(p.sv[k], dk) || (p.na && p.na.has(k + ":" + dk))) continue; // #24 : départ non assuré, pas de bus
        const v = S.follow && S.follow.pi === pi && S.follow.k === k && S.follow.dk === dk ? vehicleOf(pi, k, dk) : posOf(pi, k, dk, t, today); if (v) out.push(v);
      }
    }
  });
  return out;
}
// 4 déc. : à bord (« À bord · position GPS »), le bus suivi est dessiné là où je suis, sur le tracé : sans ça il restait
// à la position estimée par le temps réel, parfois un arrêt plus loin (et posOf ne le fait jamais reculer)
function vehicleOf(pi, k, dk) {
  const v = posOf(pi, k, dk, nowMinF(), todayIdx());
  if (!v || typeof BOARD !== "object" || !BOARD.on || BOARD.key !== [pi, k, dk].join(":") || !ME.pos || !ME.hist.length) return v;
  const h = ME.hist[ME.hist.length - 1];
  if (Date.now() - h.t > 30000) return v;
  const u = userOnPat(pi, h);
  if (!u || u.off > 120 || !M_PER_U) return v;
  const [x, y, ang] = pointAt(patGeo(pi), u.d / M_PER_U);
  return { ...v, x, y, ang, gps: true };
}

function resize() {
  const r = cv.getBoundingClientRect(); DPR = window.devicePixelRatio || 1; W = r.width; H = r.height;
  cv.width = tcv.width = Math.round(W * DPR); cv.height = tcv.height = Math.round(H * DPR); paint();
}
function path(pts) { ctx.beginPath(); for (let i = 0; i < pts.length; i++) { const [x, y] = geoS(pts[i][0], pts[i][1]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); } }
function segment(pi, bi, ai) {
  const g = patGeo(pi), a = g.sOff[bi], b = g.sOff[ai], out = [];
  const pa = pointAt(g, a); out.push([IX(pa[0]), IY(pa[1])]);
  for (let i = 0; i < g.pts.length; i++) if (g.cum[i] > a && g.cum[i] < b) out.push([IX(g.pts[i][0]), IY(g.pts[i][1])]);
  const pb = pointAt(g, b); out.push([IX(pb[0]), IY(pb[1])]);
  return out;
}
function segmentD(pi, a, b) {
  const g = patGeo(pi), out = [];
  const pa = pointAt(g, a); out.push([IX(pa[0]), IY(pa[1])]);
  for (let i = 0; i < g.pts.length; i++) if (g.cum[i] > a && g.cum[i] < b) out.push([IX(g.pts[i][0]), IY(g.pts[i][1])]);
  const pb = pointAt(g, b); out.push([IX(pb[0]), IY(pb[1])]);
  return out;
}
// #21 : un quai, ou le lieu de départ (-1) / d'arrivée (-2) → [lon, lat]
const qPt = (q) => q === -1 ? [S.from.lon, S.from.lat] : q === -2 ? [S.to.lon, S.to.lat] : [net.Q[q][2], net.Q[q][1]];
function highlight() {
  const H = { routes: null, legs: [], stops: [], ends: [], trips: null };
  if (S.view === "itineraire") {
    const j = S.journeys[S.selJ];
    if (j) {
      H.routes = new Set(); H.trips = new Set();
      j.legs.forEach((g) => {
        if (g.type === "ride") {
          const p = net.pats[g.pat];
          H.legs.push({ pts: segment(g.pat, g.bi, g.ai), c: net.R[p.r].c });
          H.routes.add(p.r); H.trips.add(g.pat + ":" + g.trip);
          for (let s = g.bi; s <= g.ai; s++) H.stops.push(net.Q[p.stops[s]][0]);
        } else {
          const a = qPt(g.from), b = qPt(g.to), r = pedRoute(a[1], a[0], b[1], b[0]); // #77 : le long des rues
          H.legs.push({ pts: r ? r.pts : [a, b], walk: true });
        }
      });
    }
    if (S.from != null) H.ends.push([S.from, "from"]);
    if (S.to != null) H.ends.push([S.to, "to"]);
  } else if (S.view === "passages" && S.paStop != null) {
    H.routes = new Set(net.pRoutes[S.paStop]); H.ends.push([S.paStop, "from"]);
  } else if (S.view === "lignes" && S.line != null) {
    H.routes = new Set([S.line]);
    net.pats.forEach((p) => { if (p.r === S.line) p.stops.forEach((q) => H.stops.push(net.Q[q][0])); });
  } else if (S.view === "suivi" && S.follow) {
    const { pi, k, dk, dest } = S.follow, p = net.pats[pi], g = patGeo(pi);
    H.routes = new Set([p.r]); H.trips = new Set([pi + ":" + k]);
    const v = vehicleOf(pi, k, dk);
    const st = tripState(pi, k, dk);
    let cut = st.state === "before" ? 0 : st.state === "done" ? g.sOff[p.nS - 1] : 0;
    if (v) { const gg = patGeo(pi); let best = 0, bd = Infinity; for (let i = 0; i < gg.pts.length; i++) { const d = (gg.pts[i][0] - v.x) ** 2 + (gg.pts[i][1] - v.y) ** 2; if (d < bd) { bd = d; best = gg.cum[i]; } } cut = best; }
    const end = dest != null ? g.sOff[dest] : g.sOff[p.nS - 1];
    if (cut > 0) H.legs.push({ pts: segmentD(pi, 0, cut), c: net.R[p.r].c, faded: true });
    if (end > cut) H.legs.push({ pts: segmentD(pi, cut, end), c: net.R[p.r].c });
    if (dest != null && dest < p.nS - 1) H.legs.push({ pts: segmentD(pi, end, g.sOff[p.nS - 1]), c: net.R[p.r].c, faded: true });
    if (p.dev) { const a = g.sOff[Math.max(0, p.dev.i0)], b = g.sOff[Math.min(p.nS - 1, p.dev.i1)]; if (b > a) H.legs.push({ pts: segmentD(pi, a, b), devdash: true }); }
    p.stops.forEach((q) => H.stops.push(net.Q[q][0]));
    if (dest != null) H.ends.push([net.Q[p.stops[dest]][0], "to"]);
  } else if (S.view === "trafic" && TR.zoom) {
    const Z = TR.zoom;
    H.routes = Z.routes.length ? new Set(Z.routes) : null;
    [...Z.old, ...Z.neu, ...(Z.zone || [])].forEach((i) => H.stops.push(i));
    H.tr = Z;
  } else if (S.view === "trafic" && TR.filter) {
    H.routes = new Set(TR.filter);
  } else if (S.view === "accueil") {
    if (ME.pos) nearestStops(4, 1000).forEach((x) => H.stops.push(x.i));
    fav.stops.map(findStop).filter((i) => i >= 0).forEach((i) => H.stops.push(i));
  }
  return H;
}

// ---------- tronçons communs dessinés en parallèle ----------
// Données préparées par build/post.py : par ligne, des tronçons de tracé et, en chaque point, une place
// dans le faisceau (slot). On décale chaque point de slot × écartement, perpendiculairement au tracé.
const LN = [];
// LN : faisceaux sans les lignes occasionnelles (SUB, navette de Noël) ; LNX : avec toutes les lignes, pris
// seulement si l'une d'elles est affichée aujourd'hui (sinon sa place resterait vide entre les autres lignes)
const LN_SRC = net.D.LNX && net.R.some((r, i) => (r.s === "SUB" || r.s === "NOEL") && !net.hidden?.has(i)) ? net.D.LNX : net.D.LN;
(LN_SRC || []).forEach(([r, c, sl, ow]) => {
  const XS = [], YS = []; let x = 0, y = 0;
  for (let i = 0; i < c.length; i += 2) { x += c[i]; y += c[i + 1]; const [wx, wy] = r < net.R.length && isTram(r) ? [PX(x / 1e5), PY(y / 1e5)] : warp(PX(x / 1e5), PY(y / 1e5)); XS.push(wx); YS.push(wy); }
  const n = XS.length; ow = ow || new Array(n).fill(0);
  // un morceau par changement double sens / sens unique (le point de jonction est partagé)
  let a = 0;
  for (let i = 1; i <= n; i++) {
    if (i < n && ow[i] === ow[a]) continue;
    const b = Math.min(i, n - 1), xs = XS.slice(a, b + 1), ys = YS.slice(a, b + 1);
    if (xs.length >= 2) LN.push({ r, xs, ys, sl: sl.slice(a, b + 1).map((v) => v / 10), one: ow[a] === 1, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] });
    a = i;
  }
});
const lnByRoute = net.R.map(() => []); LN.forEach((f) => lnByRoute[f.r].push(f));
function offsetPath(f, sp) {
  const n = f.xs.length, P = new Array(n), O = new Array(n);
  for (let i = 0; i < n; i++) P[i] = toS(f.xs[i], f.ys[i]);
  ctx.beginPath();
  for (let i = 0; i < n; i++) {
    const a = P[Math.max(0, i - 1)], b = P[i], c = P[Math.min(n - 1, i + 1)];
    let n1x = 0, n1y = 0, n2x = 0, n2y = 0;
    const d1 = Math.hypot(b[0] - a[0], b[1] - a[1]), d2 = Math.hypot(c[0] - b[0], c[1] - b[1]);
    if (d1 > 1e-6) { n1x = -(b[1] - a[1]) / d1; n1y = (b[0] - a[0]) / d1; }
    if (d2 > 1e-6) { n2x = -(c[1] - b[1]) / d2; n2y = (c[0] - b[0]) / d2; }
    if (!d1) { n1x = n2x; n1y = n2y; } if (!d2) { n2x = n1x; n2y = n1y; }
    let mx = n1x + n2x, my = n1y + n2y; const ml = Math.hypot(mx, my) || 1; mx /= ml; my /= ml;
    const k = f.sl[i] * sp / Math.max(0.55, mx * n2x + my * n2y);
    O[i] = [b[0] - mx * k, b[1] - my * k];
  }
  // angles arrondis sur un petit rayon (une douzaine de mètres) : le trait suit la rue sans couper les coins
  ctx.moveTo(O[0][0], O[0][1]);
  if (n < 3) { if (n === 2) ctx.lineTo(O[1][0], O[1][1]); f.O = O; return; }
  const R0 = Math.max(3, 12 * view.s / 111320);
  for (let i = 1; i < n - 1; i++) {
    const l1 = Math.hypot(O[i][0] - O[i - 1][0], O[i][1] - O[i - 1][1]), l2 = Math.hypot(O[i + 1][0] - O[i][0], O[i + 1][1] - O[i][1]);
    // rayon limité pour que l'arrondi reste sur les deux segments (sinon, sur un angle très fermé, arcTo
    // trace une longue ligne hors du tracé : « traits au hasard » en zoomant)
    const ax = O[i - 1][0] - O[i][0], ay = O[i - 1][1] - O[i][1], bx = O[i + 1][0] - O[i][0], by = O[i + 1][1] - O[i][1];
    const cosP = l1 && l2 ? Math.max(-1, Math.min(1, (ax * bx + ay * by) / (l1 * l2))) : 1;
    const half = Math.acos(cosP) / 2;                       // moitié de l'angle entre les deux segments
    const r = Math.min(R0, Math.min(l1, l2) / 2 * Math.tan(half));
    if (!(r >= 0.5) || half < 0.35) ctx.lineTo(O[i][0], O[i][1]); else ctx.arcTo(O[i][0], O[i][1], O[i + 1][0], O[i + 1][1], r);
  }
  ctx.lineTo(O[n - 1][0], O[n - 1][1]);
  f.O = O;
}
// petites flèches de sens sur un tronçon à sens unique (quand on zoome)
function arrowsOn(O, color, w) {
  let acc = 25;
  ctx.fillStyle = color;
  for (let i = 0; i < O.length - 1; i++) {
    const [ax, ay] = O[i], [bx, by] = O[i + 1], L = Math.hypot(bx - ax, by - ay);
    if (!L) continue;
    const ux = (bx - ax) / L, uy = (by - ay) / L, s = Math.max(4, w * 1.6);
    while (acc < L) {
      const x = ax + ux * acc, y = ay + uy * acc;
      ctx.beginPath(); ctx.moveTo(x + ux * s, y + uy * s); ctx.lineTo(x - ux * s * 0.6 - uy * s * 0.8, y - uy * s * 0.6 + ux * s * 0.8); ctx.lineTo(x - ux * s * 0.6 + uy * s * 0.8, y - uy * s * 0.6 - ux * s * 0.8); ctx.closePath(); ctx.fill();
      acc += 70;
    }
    acc -= L;
  }
}

// ---------- fond de carte (rues) ----------
// Tuiles OpenStreetMap dessinées dans un calque à part (#tiles), adouci par un filtre CSS : gris clair
// le jour, inversé la nuit. Pas sur claude.ai, qui bloque les images externes.
const TILES_OK = !/claude/.test(location.hostname);
const tcv = $("#tiles"), tctx = tcv.getContext("2d");
const tileCache = new Map(); let tilesLoading = 0;
const isDark = () => { const t = document.documentElement.dataset.theme; return t === "dark" || (t !== "light" && matchMedia("(prefers-color-scheme: dark)").matches); };
function tileImg(z, x, y) {
  const key = z + "/" + x + "/" + y;
  let e = tileCache.get(key);
  if (!e) {
    if (tilesLoading > 24) return null;
    const img = new Image(); e = { img, ok: false, t: 0 };
    img.onload = () => { e.ok = true; tilesLoading--; drawMap(); };
    img.onerror = () => { e.err = true; tilesLoading--; };
    tilesLoading++;
    img.src = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
    tileCache.set(key, e);
    if (tileCache.size > 400) { for (const [k, v] of tileCache) { if (v.ok || v.err) { tileCache.delete(k); if (tileCache.size <= 320) break; } } }
  }
  e.t = performance.now();
  return e.ok ? e.img : null;
}
function drawTiles(bg) {
  const ctx = tctx;
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
  const dark = isDark(), f = dark ? "grayscale(1) invert(1) brightness(.78) contrast(.92)" : "grayscale(1) brightness(1.05) contrast(.82)";
  if (tcv.style.filter !== f) { tcv.style.filter = f; tcv.style.opacity = dark ? ".75" : ".85"; }
  const zf = Math.log2(view.s * 360 * KX / 256) + (DPR > 1 ? 0.45 : 0);
  const z = Math.max(9, Math.min(19, Math.round(zf))), N = 2 ** z;
  const tx = (X) => (IX(X) + 180) / 360 * N, ty = (Y) => (1 - Y / (180 * KX)) / 2 * N;
  const [ax, ay] = fromS(0, 0), [bx, by] = fromS(W, H);
  const x0 = Math.floor(tx(ax)), x1 = Math.floor(tx(bx)), y0 = Math.floor(ty(ay)), y1 = Math.floor(ty(by));
  const sx = (i) => toS(PX(i / N * 360 - 180), 0)[0], sy = (j) => toS(0, (1 - 2 * j / N) * 180 * KX)[1];
  ctx.imageSmoothingQuality = "high";
  for (let j = y0; j <= y1; j++) for (let i = x0; i <= x1; i++) {
    if (j < 0 || j >= N) continue;
    const X0 = sx(i), X1 = sx(i + 1), Y0 = sy(j), Y1 = sy(j + 1);
    const img = tileImg(z, ((i % N) + N) % N, j);
    if (img) { ctx.drawImage(img, X0, Y0, X1 - X0 + 0.5, Y1 - Y0 + 0.5); continue; }
    // en attendant : la tuile parente déjà chargée, agrandie
    for (let up = 1; up <= 4; up++) {
      const pz = z - up, pi = i >> up, pj = j >> up, k = 1 << up;
      const e = tileCache.get(pz + "/" + pi + "/" + pj);
      if (e && e.ok) { const w = e.img.naturalWidth / k, h = e.img.naturalHeight / k; ctx.drawImage(e.img, (i - pi * k) * w, (j - pj * k) * h, w, h, X0, Y0, X1 - X0 + 0.5, Y1 - Y0 + 0.5); break; }
    }
  }
}

let raf = 0, hover = null, lastVeh = [], lastQuay = [], lastLab = []; // quais et noms d'arrêts dessinés (pour le toucher)
function drawMap() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; paint(); }); }
function roundRect(x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
function paint() {
  if (!W) return;
  // caméra qui suit le bus
  if (S.view === "suivi" && S.follow && !S.followFree && !ptrs.size && !animating) {
    const v = vehicleOf(S.follow.pi, S.follow.k, S.follow.dk);
    if (v) { const [cx, cy] = centerFor(v.x, v.y, view.s); view.cx = cx; view.cy = cy; }
  }
  const C = { bg: css("--map-bg"), ink: css("--ink"), surf: css("--surface"), muted: css("--muted"), ok: css("--ok"), th: css("--theo"), me: css("--me"), font: css("--font-display") };
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  if (TILES_OK) { ctx.clearRect(0, 0, W, H); drawTiles(C.bg); } else { ctx.fillStyle = C.bg; ctx.fillRect(0, 0, W, H); }
  const caseC = css("--map-case");
  const hl = highlight();
  const z = view.s / 9000;
  // largeur des lignes : suit le zoom comme une largeur au sol (~9 m pour une ligne de base), bornée à l'écran
  const pxm = view.s / 111320;
  const lw = Math.max(1.8, Math.min(14, 9 * pxm));
  const GAPW = 0.22 * lw, OUTW = lw > 3 ? 1.2 : 0.7; // liseré blanc entre les lignes, contour foncé du faisceau
  const outC = isDark() ? "rgba(0,0,0,.85)" : "rgba(22,30,38,.72)", sepC = isDark() ? "#2a2f35" : "#ffffff";
  ctx.lineJoin = "round"; ctx.lineCap = "round";
  const focus = hl.routes && hl.routes.size > 0;
  const journey = hl.legs.length > 0;
  const order = net.R.map((r, i) => i).filter((i) => !net.hidden?.has(i)).sort((a, b) => ((hl.routes?.has(a) ? 1 : 0) - (hl.routes?.has(b) ? 1 : 0)) || ((net.R[a].m === 1) - (net.R[b].m === 1)));
  // écartement entre lignes parallèles (px) : les traits se touchent, comme sur le plan officiel
  const sp = lw;
  const [vx0, vy1] = fromS(-40, -40), [vx1, vy0] = fromS(W + 40, H + 40);
  const visible = (b) => !(b[2] < vx0 || b[0] > vx1 || b[3] < vy0 || b[1] > vy1);
  const frameFr = net.R.map(() => []);
  for (const pass of (PA && !(focus && S.view === "lignes") ? [] : [0, 1])) { // #62 : en essai, seulement le tracé d'une ligne choisie
    for (const ri of order) {
      const on = !focus || hl.routes.has(ri);
      const strong = on && focus && !journey;
      const w = lw * lineK(ri) * (strong ? 1.15 : 1);
      ctx.globalAlpha = !focus ? 1 : journey ? 0.16 : on ? 1 : 0.14;
      if (pass === 0 && ctx.globalAlpha < 0.5) continue;
      if (LN.length) {
        for (const f of lnByRoute[ri] || []) {
          if (!visible(f.box)) continue;
          const fw = f.one ? Math.max(1.6, w * 0.6) : w;
          offsetPath(f, sp);
          if (pass === 0) { ctx.strokeStyle = ctx.globalAlpha < 0.5 ? caseC : outC; ctx.lineWidth = fw + GAPW + 2 * OUTW; ctx.stroke(); continue; }
          frameFr[ri].push({ O: f.O, w: fw });
          ctx.strokeStyle = sepC; ctx.lineWidth = fw + GAPW; ctx.stroke();
          ctx.strokeStyle = net.R[ri].c; ctx.lineWidth = fw; ctx.stroke();
          if (dotted(ri) && fw >= 2.4) { ctx.save(); ctx.setLineDash([0.01, Math.max(4, fw * 1.7)]); ctx.strokeStyle = "rgba(255,255,255,.62)"; ctx.lineWidth = Math.max(1.3, fw * 0.45); ctx.stroke(); ctx.restore(); }
          if (f.one && z > 1.6 && ctx.globalAlpha > 0.5) arrowsOn(f.O, net.R[ri].c, fw);
        }
      } else {
        if (pass === 0) { ctx.strokeStyle = caseC; ctx.lineWidth = w + 3.5; } else { ctx.strokeStyle = net.R[ri].c; ctx.lineWidth = w; }
        for (const k of routeShapes[ri] || []) { path(keyToPts.get(k)); ctx.stroke(); }
      }
    }
  }
  ctx.globalAlpha = 1;
  for (const L of hl.legs) {
    path(L.pts);
    if (L.walk) { ctx.setLineDash([1, 7]); ctx.strokeStyle = C.ink; ctx.lineWidth = 4; ctx.stroke(); ctx.setLineDash([]); }
    else if (L.faded) { ctx.globalAlpha = 0.35; ctx.strokeStyle = L.c; ctx.lineWidth = lw * 1.6; ctx.stroke(); ctx.globalAlpha = 1; }
    else if (L.devdash) { ctx.save(); ctx.lineCap = "butt"; ctx.setLineDash([Math.max(3, lw * 1.1), Math.max(4, lw * 1.6)]); ctx.strokeStyle = C.surf; ctx.lineWidth = lw * 2.6 + 1; ctx.stroke(); ctx.restore(); }
    else { ctx.strokeStyle = C.surf; ctx.lineWidth = lw * 2.6 + 5; ctx.stroke(); ctx.strokeStyle = L.c; ctx.lineWidth = lw * 2.6; ctx.stroke(); }
  }
  // #74 : déviations du jour hors GTFS : tracé provisoire en pointillés, arrêts non desservis barrés, arrêts provisoires
  devPaint(hl, C, lw, z);
  const hs = new Set(hl.stops);
  const showAll = z > 1.7;
  const capP = new Set();
  // arrêts : une barre blanche en travers des lignes qui s'arrêtent à chaque quai (rond pour une seule ligne),
  // gros point au terminus ; de près, un pointillé relie les quais d'un même arrêt
  const QI = getQuays();
  lastQuay = []; lastLab = [];
  const barW = Math.max(4.5, lw * 0.8), barC = isDark() ? "#e9ecef" : C.surf;
  const stroke2 = (outer, inner) => { ctx.strokeStyle = outC; ctx.lineWidth = outer; ctx.stroke(); ctx.strokeStyle = barC; ctx.lineWidth = inner; ctx.stroke(); };
  const quayMark = (q, strongMark) => {
    const [qx, qy] = toS(...warp(PX(net.Q[q][2]), PY(net.Q[q][1])));
    if (qx < -30 || qy < -30 || qx > W + 30 || qy > H + 30) return null;
    lastQuay.push([net.Q[q][0], qx, qy]);
    const hits = [];
    for (const r of QI.routes.get(q) || []) {
      if (focus && !hl.routes.has(r)) continue;
      let b = null;
      for (const f of frameFr[r]) { const h = f.O && nearOn(f.O, qx, qy); if (h && (!b || h.d < b.d)) b = { ...h, w: f.w }; }
      if (b && b.d < 30 + lw * 3) hits.push(b);
    }
    if (QI.term.has(q)) {
      const c = hits.length ? hits.reduce((a, h) => [a[0] + h.x / hits.length, a[1] + h.y / hits.length], [0, 0]) : [qx, qy];
      const rr = Math.max(5.6, lw * 0.9);
      ctx.beginPath(); ctx.arc(c[0], c[1], rr, 0, 7); ctx.fillStyle = C.surf; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = C.ink; ctx.stroke();
      return c;
    }
    if (hits.length <= 1) {
      const h = hits[0] || { x: qx, y: qy, w: lw };
      const rr = Math.max(2.8, Math.min(h.w / 2 + 1.2, barW * 0.75));
      ctx.beginPath(); ctx.arc(h.x, h.y, rr, 0, 7); ctx.fillStyle = barC; ctx.fill(); ctx.lineWidth = strongMark ? 2 : 1.5; ctx.strokeStyle = outC; ctx.stroke();
      return [h.x, h.y];
    }
    // barre : perpendiculaire à la direction moyenne des lignes (orientées dans le même sens)
    let tx = 0, ty = 0; const t0 = hits[0];
    hits.forEach((h) => { const sg = h.tx * t0.tx + h.ty * t0.ty < 0 ? -1 : 1; tx += h.tx * sg; ty += h.ty * sg; });
    const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
    const nx = -ty, ny = tx;
    const cx = hits.reduce((a, h) => a + h.x, 0) / hits.length, cy = hits.reduce((a, h) => a + h.y, 0) / hits.length;
    let a0 = Infinity, a1 = -Infinity;
    hits.forEach((h) => { const a = (h.x - cx) * nx + (h.y - cy) * ny; a0 = Math.min(a0, a - h.w / 2); a1 = Math.max(a1, a + h.w / 2); });
    a0 -= GAPW + 1; a1 += GAPW + 1;
    ctx.beginPath(); ctx.moveTo(cx + nx * a0, cy + ny * a0); ctx.lineTo(cx + nx * a1, cy + ny * a1);
    ctx.lineCap = "round"; stroke2(barW + 2.6, barW);
    return [cx, cy];
  };
  if (PA) paintPA(C, z, hs, focus, hl, QI, outC);
  else net.P.forEach((p, i) => {
    if (capP.has(i)) return;
    const on = hs.has(i), hub = hubs.has(i) && z > 0.75 && (!focus || net.pRoutes[i].some((r) => hl.routes.has(r)));
    const term = termini.has(i) && z > 0.9 && (!focus || net.pRoutes[i].some((r) => hl.routes.has(r)));
    if (!on && !showAll && !hub && !term) return;
    const [x, y] = stopS(i);
    if (x < -60 || y < -60 || x > W + 60 || y > H + 60) return;
    const qs = QI.byP[i];
    if (!qs.length) {
      ctx.beginPath(); ctx.arc(x, y, 2.6, 0, 7); ctx.fillStyle = C.surf; ctx.fill(); ctx.lineWidth = 1.3; ctx.strokeStyle = C.muted; ctx.stroke();
      return;
    }
    // pointillé entre les quais d'un même arrêt (de près), dessiné sous les barres
    if (qs.length > 1 && z > 4) {
      const pts = qs.map((q) => toS(...warp(PX(net.Q[q][2]), PY(net.Q[q][1]))));
      const left = pts.slice(1), chain = [pts[0]];
      while (left.length) { const c = chain[chain.length - 1]; let k = 0; left.forEach((p2, j) => { if (Math.hypot(p2[0] - c[0], p2[1] - c[1]) < Math.hypot(left[k][0] - c[0], left[k][1] - c[1])) k = j; }); chain.push(left.splice(k, 1)[0]); }
      ctx.save(); ctx.setLineDash([2, 4]); ctx.lineCap = "round"; ctx.strokeStyle = C.muted; ctx.lineWidth = 2;
      ctx.beginPath(); chain.forEach((p2, k) => (k ? ctx.lineTo(p2[0], p2[1]) : ctx.moveTo(p2[0], p2[1]))); ctx.stroke(); ctx.restore();
    }
    let first = null;
    qs.forEach((q) => { const m = quayMark(q, on || hub); if (m && !first) first = m; });
    // arrêt desservi dans un seul sens : petite flèche à côté (quand on zoome)
    const a1 = z > 1.6 && !term && first ? getOneWay().get(i) : undefined;
    if (a1 !== undefined) {
      const ux = Math.cos(a1), uy = Math.sin(a1), d = barW + 4, s2 = 4.2, cx = first[0] + ux * d, cy = first[1] + uy * d;
      ctx.beginPath(); ctx.moveTo(cx + ux * s2, cy + uy * s2); ctx.lineTo(cx - ux * s2 * 0.7 - uy * s2 * 0.85, cy - uy * s2 * 0.7 + ux * s2 * 0.85); ctx.lineTo(cx - ux * s2 * 0.7 + uy * s2 * 0.85, cy - uy * s2 * 0.7 - ux * s2 * 0.85); ctx.closePath();
      ctx.fillStyle = on || hub ? C.ink : C.muted; ctx.fill();
    }
  });
  // étiquettes
  ctx.textBaseline = "middle";
  const placed = [], done = new Set();
  const tl = topInset() + 54, br = H - sheetInsetBottom();
  const label = (i, strong) => {
    if (done.has(i)) return;
    const p = net.P[i]; const [x, y] = stopS(i);
    if (x < 0 || y < 0 || x > W || y > br) return;
    ctx.font = `${strong ? 700 : 600} ${strong ? 13.5 : z > 3 ? 13 : 12}px ${C.font}`;
    const w = ctx.measureText(p[0]).width;
    for (const side of [1, -1]) {
      const bx = side > 0 ? x + 8 : x - 8 - w, box = [bx - 2, y - 8, bx + w + 2, y + 8];
      if (box[0] < 2 || box[2] > W - 2) continue;
      if (!strong && placed.some((b) => !(box[2] < b[0] || box[0] > b[2] || box[3] < b[1] || box[1] > b[3]))) continue;
      placed.push(box); done.add(i); lastLab.push([i, box]);
      ctx.lineWidth = 4; ctx.strokeStyle = C.bg; ctx.strokeText(p[0], bx, y);
      ctx.fillStyle = strong ? C.ink : C.muted; ctx.fillText(p[0], bx, y);
      return;
    }
  };
  // réserve la zone des boutons du plan
  placed.push([W - 64, 0, W, tl + 200]);
  if (PA) placed.push(...PA_BOXES);
  hl.ends.forEach(([i]) => { if (!isPlace(i)) label(i, true); });
  if (S.view === "itineraire" && S.journeys[S.selJ]) S.journeys[S.selJ].legs.forEach((g) => { if (g.type === "ride") { const p = net.pats[g.pat]; label(net.Q[p.stops[g.bi]][0], true); label(net.Q[p.stops[g.ai]][0], true); } });
  if (hover && hover.kind === "stop") label(hover.i, true);
  if (hs.size && z > 1.1) [...hs].forEach((i) => label(i, false));
  if (z > 1.0) [...hubs].forEach((i) => label(i, false));
  if (showAll && z > 2.4) net.P.forEach((p, i) => label(i, false));
  hl.ends.forEach(([i, kind]) => {
    if (isPlace(i)) { drawPin(geoS(i.lon, i.lat), kind, i.label); return; }
    const p = net.P[i]; const [x, y] = stopS(i);
    ctx.beginPath();
    if (kind === "to") roundRect(x - 7.5, y - 7.5, 15, 15, 3); else ctx.arc(x, y, 8, 0, 7);
    ctx.fillStyle = kind === "to" ? C.ink : C.surf; ctx.fill(); ctx.lineWidth = 3.5; ctx.strokeStyle = C.ink; ctx.stroke();
  });
  if (PTMARK) drawPin(geoS(PTMARK.lon, PTMARK.lat), "from");
  // info trafic : arrêt habituel barré, arrêt de report entouré, flèche en pointillé de l'un à l'autre
  if (hl.tr) {
    const al = css("--alert");
    ctx.save(); ctx.setLineDash([5, 5]); ctx.lineWidth = 2.2; ctx.strokeStyle = al; ctx.fillStyle = al;
    const segs = [...hl.tr.pairs.map(([a, b]) => [stopS(a), stopS(b)]),
      ...(hl.tr.geo || []).filter((g) => g.from >= 0).map((g) => [stopS(g.from), geoS(g.lon, g.lat)])];
    for (const [[x1, y1], [x2, y2]] of segs) {
      const d = Math.hypot(x2 - x1, y2 - y1); if (d < 24) continue;
      const ux = (x2 - x1) / d, uy = (y2 - y1) / d, ex = x2 - ux * 14, ey = y2 - uy * 14;
      ctx.beginPath(); ctx.moveTo(x1 + ux * 11, y1 + uy * 11); ctx.lineTo(ex, ey); ctx.stroke();
      ctx.setLineDash([]); ctx.beginPath(); ctx.moveTo(ex + ux * 2, ey + uy * 2); ctx.lineTo(ex - ux * 8 - uy * 5, ey - uy * 8 + ux * 5); ctx.lineTo(ex - ux * 8 + uy * 5, ey - uy * 8 - ux * 5); ctx.closePath(); ctx.fill(); ctx.setLineDash([5, 5]);
    }
    ctx.restore();
    for (const i of hl.tr.neu) {
      const [x, y] = stopS(i);
      ctx.beginPath(); ctx.arc(x, y, 14, 0, 7); ctx.fillStyle = al; ctx.globalAlpha = 0.18; ctx.fill(); ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.arc(x, y, 8, 0, 7); ctx.fillStyle = C.surf; ctx.fill(); ctx.lineWidth = 3.5; ctx.strokeStyle = al; ctx.stroke();
    }
    for (const i of hl.tr.old) {
      const [x, y] = stopS(i);
      ctx.beginPath(); ctx.arc(x, y, 8, 0, 7); ctx.fillStyle = C.surf; ctx.fill(); ctx.lineWidth = 2.2; ctx.strokeStyle = C.muted; ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x - 4, y - 4); ctx.lineTo(x + 4, y + 4); ctx.moveTo(x + 4, y - 4); ctx.lineTo(x - 4, y + 4); ctx.lineWidth = 2; ctx.stroke();
    }
    // arrêt provisoire à une adresse : point orange et l'adresse à côté
    for (const g of hl.tr.geo || []) {
      const [x, y] = geoS(g.lon, g.lat);
      ctx.beginPath(); ctx.arc(x, y, 14, 0, 7); ctx.fillStyle = al; ctx.globalAlpha = 0.18; ctx.fill(); ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.arc(x, y, 8, 0, 7); ctx.fillStyle = C.surf; ctx.fill(); ctx.lineWidth = 3.5; ctx.strokeStyle = al; ctx.stroke();
      ctx.font = `600 11.5px ${C.font}`; ctx.lineWidth = 3.5; ctx.strokeStyle = C.surf; ctx.fillStyle = C.ink;
      ctx.strokeText(g.a, x + 14, y + 4); ctx.fillText(g.a, x + 14, y + 4);
    }
  }
  // ma position
  if (ME.pos) {
    const [x, y] = geoS(ME.pos[1], ME.pos[0]);
    const rr = Math.min(200, ME.acc / (111320 / view.s));
    if (rr > 10) { ctx.beginPath(); ctx.arc(x, y, rr, 0, 7); ctx.fillStyle = C.me; ctx.globalAlpha = 0.12; ctx.fill(); ctx.globalAlpha = 1; }
    ctx.beginPath(); ctx.arc(x, y, 8, 0, 7); ctx.fillStyle = "#fff"; ctx.fill();
    ctx.beginPath(); ctx.arc(x, y, 5.5, 0, 7); ctx.fillStyle = C.me; ctx.fill();
  }
  // bus en circulation
  lastVeh = [];
  if ((showBuses && !PA) || S.view === "suivi") {
    const vs = S.view === "suivi" && S.follow && (!showBuses || PA) ? [vehicleOf(S.follow.pi, S.follow.k, S.follow.dk)].filter(Boolean) : vehicles();
    const sel = hl.trips;
    for (const v of vs) {
      if (hl.routes && hl.routes.size && !hl.routes.has(v.r)) continue;
      const [sx, sy] = toS(v.x, v.y);
      if (sx < -20 || sy < -20 || sx > W + 20 || sy > H + 20) continue;
      lastVeh.push({ ...v, sx, sy });
    }
    lastVeh.sort((a, b) => (sel?.has(a.pi + ":" + a.k) ? 1 : 0) - (sel?.has(b.pi + ":" + b.k) ? 1 : 0));
    const big = z > 1.3 || (sel && sel.size);
    for (const v of lastVeh) {
      const R = net.R[v.r], mine = sel?.has(v.pi + ":" + v.k), isHover = hover && hover.kind === "veh" && hover.v.pi === v.pi && hover.v.k === v.k;
      const dim = sel && sel.size && !mine;
      ctx.globalAlpha = dim ? 0.45 : 1;
      const rad = mine ? 13 : isHover ? 11 : big ? 9 : 6;
      if (mine) { ctx.beginPath(); ctx.arc(v.sx, v.sy, rad + 9, 0, 7); ctx.fillStyle = R.c; ctx.globalAlpha = 0.18; ctx.fill(); ctx.globalAlpha = 1; }
      ctx.save(); ctx.translate(v.sx, v.sy); ctx.rotate(-v.ang);
      ctx.beginPath(); ctx.moveTo(rad + 7, 0); ctx.lineTo(rad - 1, -5.5); ctx.lineTo(rad - 1, 5.5); ctx.closePath();
      ctx.fillStyle = C.ink; ctx.fill(); ctx.restore();
      ctx.beginPath(); ctx.arc(v.sx, v.sy, rad, 0, 7);
      ctx.fillStyle = R.c; ctx.fill(); ctx.lineWidth = 2.5; ctx.strokeStyle = C.surf; ctx.stroke();
      if (mine) { ctx.beginPath(); ctx.arc(v.sx, v.sy, rad + 3.5, 0, 7); ctx.lineWidth = 2.5; ctx.strokeStyle = C.ink; ctx.stroke(); }
      if (rad >= 9) {
        const txt = R.s;
        ctx.font = `700 ${txt.length > 2 ? (mine ? 10.5 : 9) : (mine ? 12.5 : 10.5)}px ${C.font}`; ctx.textAlign = "center"; ctx.fillStyle = R.t; ctx.fillText(txt, v.sx, v.sy + 0.5); ctx.textAlign = "start";
      }
      ctx.beginPath(); ctx.arc(v.sx + rad * 0.72, v.sy - rad * 0.72, rad >= 9 ? 3.8 : 2.6, 0, 7);
      ctx.fillStyle = v.live ? C.ok : C.th; ctx.fill(); ctx.lineWidth = 1.5; ctx.strokeStyle = C.surf; ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }
  // échelle (en haut à gauche sur mobile, en bas à droite sinon)
  const mpp = 111320 / view.s;
  const nice = [50, 100, 200, 250, 500, 1000, 2000, 5000, 10000, 20000].find((m) => m / mpp >= 56) || 20000;
  const len = nice / mpp;
  const mob = isMobile();
  const bx = mob ? 66 : W - len - 16, by = mob ? topInset() + 26 : H - 20;
  ctx.strokeStyle = C.ink; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(bx, by - 5); ctx.lineTo(bx, by); ctx.lineTo(bx + len, by); ctx.lineTo(bx + len, by - 5); ctx.stroke();
  ctx.font = `600 11.5px ${C.font}`; ctx.fillStyle = C.ink; ctx.textAlign = "center";
  ctx.lineWidth = 3; ctx.strokeStyle = C.bg; const st = nice >= 1000 ? nice / 1000 + " km" : nice + " m";
  ctx.strokeText(st, bx + len / 2, by - 10); ctx.fillText(st, bx + len / 2, by - 10); ctx.textAlign = "start";
  if (TILES_OK) {
    ctx.font = `500 10px ${C.font}`; ctx.textAlign = mob ? "left" : "right"; ctx.lineWidth = 3; ctx.strokeStyle = C.bg; ctx.fillStyle = C.muted;
    const at = "© les contributeurs d'OpenStreetMap", ax = mob ? 66 : W - 12, ay = mob ? topInset() + 44 : H - 6;
    ctx.strokeText(at, ax, ay); ctx.fillText(at, ax, ay); ctx.textAlign = "start";
  }
  placePop();
}

// #62 : arrêts (pôle, puis quais avec lignes et directions de près) et stations de vélos
let PA_BOXES = [], lastBike = [];
function paintPA(C, z, hs, focus, hl, QI, outC) {
  lastBike = [];
  PA_BOXES = [[W - 64, 0, W, topInset() + 300], [0, 0, 74, topInset() + 74], [60, 0, 280, topInset() + 52]]; // boutons du plan, profil, échelle
  const br = H - sheetInsetBottom();
  const inV = (x, y, m = 40) => x > -m && y > -m && x < W + m && y < br + m;
  const near = z >= 3.4, cards = z >= 5;
  // stations de vélos (sous les arrêts)
  if (z >= 1.25) for (const st of VLS.st) {
    const [x, y] = geoS(st.lon, st.lat); if (!inV(x, y)) continue;
    lastBike.push([st, x, y]);
    const r = z >= 3 ? 9 : 6, g = st.ok ? (st.bikes ? "#0a8f5a" : "#8b9099") : "#8b9099";
    ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fillStyle = g; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = C.surf; ctx.stroke();
    if (r >= 9) { // petit vélo
      ctx.save(); ctx.strokeStyle = "#fff"; ctx.lineWidth = 1.3; ctx.lineCap = "round";
      ctx.beginPath(); ctx.arc(x - 3.3, y + 1.6, 2.4, 0, 7); ctx.arc(x + 3.3, y + 1.6, 2.4, 0, 7); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x - 3.3, y + 1.6); ctx.lineTo(x - 0.8, y - 2.4); ctx.lineTo(x + 2.4, y - 2.4); ctx.lineTo(x + 3.3, y + 1.6); ctx.moveTo(x - 0.8, y - 2.4); ctx.lineTo(x + 0.4, y + 1.6); ctx.stroke(); ctx.restore();
      if (st.bikes != null) { // nombre de vélos dans une pastille
        const t = String(st.bikes); ctx.font = `700 10px ${C.font}`; const w = Math.max(14, ctx.measureText(t).width + 7);
        ctx.beginPath(); roundRect(x + 5, y - 15, w, 13, 6.5); ctx.fillStyle = C.surf; ctx.fill(); ctx.lineWidth = 1.4; ctx.strokeStyle = g; ctx.stroke();
        ctx.fillStyle = g; ctx.textAlign = "center"; ctx.fillText(t, x + 5 + w / 2, y - 8.3); ctx.textAlign = "start";
      }
    }
  }
  ctx.textBaseline = "middle";
  const pend = [];
  net.P.forEach((p, i) => {
    if (!net.pRoutes[i].length) return;
    const on = hs.has(i), hub = hubs.has(i), term = termini.has(i);
    if (focus && !on && !net.pRoutes[i].some((r) => hl.routes.has(r))) return;
    if (!on && !hub && !term && z < 1.5) return;
    const [x, y] = stopS(i); if (!inV(x, y, 60)) return;
    const qs = QI.byP[i];
    if (!near || !qs.length) { // de loin : un rond par arrêt, plus gros pour les pôles
      const r = on ? 7 : hub ? Math.min(7, 4 + net.pRoutes[i].length * 0.35) : 3.6;
      ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fillStyle = C.surf; ctx.fill(); ctx.lineWidth = hub || on ? 2.6 : 1.8; ctx.strokeStyle = C.ink; ctx.stroke();
      lastQuay.push([i, x, y]); return;
    }
    // de près : chaque quai, reliés en pointillé
    const pts = qs.map((q) => toS(...warp(PX(net.Q[q][2]), PY(net.Q[q][1]))));
    if (qs.length > 1) {
      ctx.save(); ctx.setLineDash([2, 4]); ctx.lineCap = "round"; ctx.strokeStyle = C.muted; ctx.lineWidth = 2;
      ctx.beginPath(); pts.forEach((p2, k) => (k ? ctx.lineTo(p2[0], p2[1]) : ctx.moveTo(p2[0], p2[1]))); ctx.stroke(); ctx.restore();
    }
    qs.forEach((q, k) => {
      const [qx, qy] = pts[k]; if (!inV(qx, qy)) return;
      lastQuay.push([i, qx, qy]);
      const L = qDirs(q); const tram = L.some(([r]) => net.R[r].m === 1);
      ctx.beginPath(); ctx.arc(qx, qy, tram ? 6 : 5, 0, 7); ctx.fillStyle = L.length ? net.R[L[0][0]].c : C.surf; ctx.fill(); ctx.lineWidth = 2.2; ctx.strokeStyle = C.surf; ctx.stroke();
      ctx.beginPath(); ctx.arc(qx, qy, (tram ? 6 : 5) + 1.6, 0, 7); ctx.lineWidth = 1.2; ctx.strokeStyle = outC; ctx.stroke();
      PA_BOXES.push([qx - 8, qy - 8, qx + 8, qy + 8]); // les cartes ne cachent pas les quais
      if (cards && L.length) pend.push([qx, qy, L]);
    });
  });
  // cartes des quais : ligne + direction (3 au plus), posées après tous les quais
  for (const [qx, qy, L] of pend) {
    {
      const rows = L.slice(0, 3), more = L.length - rows.length;
      ctx.font = `700 10.5px ${C.font}`; const bw = (r) => Math.max(20, ctx.measureText(net.R[r].s).width + 8);
      ctx.font = `600 11.5px ${C.font}`;
      const w = Math.min(Math.min(230, W - 90), Math.max(...rows.map(([r, h]) => bw(r) + 18 + ctx.measureText(h).width)) + 12), rh = 17, hgt = rows.length * rh + (more ? 13 : 0) + 8;
      let box = null;
      for (const [dx, dy] of [[10, -hgt - 6], [10, 8], [-w - 10, -hgt - 6], [-w - 10, 8]]) {
        const b = [qx + dx, qy + dy, qx + dx + w, qy + dy + hgt];
        if (b[0] < 4 || b[2] > W - 4 || b[1] < topInset() + 4 || b[3] > br - 4) continue;
        if (PA_BOXES.some((o) => !(b[2] < o[0] || b[0] > o[2] || b[3] < o[1] || b[1] > o[3]))) continue;
        box = b; break;
      }
      if (!box) continue;
      PA_BOXES.push(box);
      ctx.save(); ctx.shadowColor = "rgba(0,0,0,.18)"; ctx.shadowBlur = 6; ctx.shadowOffsetY = 1;
      roundRect(box[0], box[1], w, hgt, 7); ctx.fillStyle = C.surf; ctx.fill(); ctx.restore();
      roundRect(box[0], box[1], w, hgt, 7); ctx.lineWidth = 1; ctx.strokeStyle = outC; ctx.globalAlpha = 0.35; ctx.stroke(); ctx.globalAlpha = 1;
      rows.forEach(([r, h], n) => {
        const y0 = box[1] + 4 + n * rh + rh / 2, R = net.R[r]; ctx.font = `700 10.5px ${C.font}`; const b = bw(r);
        roundRect(box[0] + 6, y0 - 7, b, 14, 4); ctx.fillStyle = R.c; ctx.fill();
        ctx.fillStyle = R.t; ctx.textAlign = "center"; ctx.fillText(R.s, box[0] + 6 + b / 2, y0 + 0.5); ctx.textAlign = "start";
        ctx.font = `600 11.5px ${C.font}`; ctx.fillStyle = C.ink;
        let t = "→ " + h; const maxW = w - b - 18; while (ctx.measureText(t).width > maxW && t.length > 4) t = t.slice(0, -2) + "…";
        ctx.fillText(t, box[0] + 6 + b + 6, y0 + 0.5);
      });
      if (more) { ctx.font = `600 10.5px ${C.font}`; ctx.fillStyle = C.muted; ctx.fillText(`+ ${more} autre${more > 1 ? "s" : ""}`, box[0] + 8, box[1] + 4 + rows.length * rh + 6); }
    }
  }
}

// ---------- caméra ----------
let anim = 0, animating = false;
// centre la vue pour que (x, y) tombe au milieu de la partie visible (au-dessus du panneau sur mobile)
function centerFor(x, y, s) { const b = sheetInsetBottom(), t = topInset(); return [x, y - (b - t) / 2 / s]; }
function animateTo(cx, cy, s) {
  s = Math.max(ZMIN, Math.min(ZMAX, s));
  cancelAnimationFrame(anim);
  if (reduceMotion || !W) { view.cx = cx; view.cy = cy; view.s = s; drawMap(); return; }
  const a = { cx: view.cx, cy: view.cy, s: view.s }, t0 = performance.now(), T = 450;
  animating = true;
  const step = (now) => {
    const u = Math.min(1, (now - t0) / T), e = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
    view.s = Math.exp(Math.log(a.s) + (Math.log(s) - Math.log(a.s)) * e); view.cx = a.cx + (cx - a.cx) * e; view.cy = a.cy + (cy - a.cy) * e;
    paint(); if (u < 1) anim = requestAnimationFrame(step); else animating = false;
  };
  anim = requestAnimationFrame(step);
}
function centerOn(x, y, s, smooth) { const [cx, cy] = centerFor(x, y, s); if (smooth) animateTo(cx, cy, s); else { view.cx = cx; view.cy = cy; view.s = s; drawMap(); } }
function fitBox(pts, pad = 50) {
  if (/[?&]vue=/.test(location.search)) return;
  if (!pts.length || !W) return;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  pts.forEach(([lo, la]) => { const x = PX(lo), y = PY(la); x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); });
  const visH = H - sheetInsetBottom() - topInset();
  const p = Math.min(pad, W / 5, visH / 5);
  const s = Math.max(ZMIN, Math.min((W - p * 2 - (isMobile() ? 40 : 0)) / Math.max(x1 - x0, 0.004), (visH - p * 2) / Math.max(y1 - y0, 0.003), 60000));
  centerOn((x0 + x1) / 2, (y0 + y1) / 2, s, true);
}
function fitJourney(j) { if (!j) return; const pts = []; j.legs.forEach((g) => { if (g.type === "ride") { const p = net.pats[g.pat]; for (let s = g.bi; s <= g.ai; s++) { const q = net.Q[p.stops[s]]; pts.push([q[2], q[1]]); } } else { [g.from, g.to].forEach((q) => pts.push(qPt(q))); } }); fitBox(pts, 60); }
// #21 : épingle d'un lieu (adresse, ma position, point du plan)
function drawPin([x, y], kind, txt) {
  ctx.save(); const C = { ink: css("--ink"), bg: css("--map-bg"), font: css("--font-display") };
  const c = kind === "to" ? C.ink : css("--me");
  ctx.beginPath(); ctx.moveTo(x, y); ctx.bezierCurveTo(x - 4, y - 8, x - 11, y - 13, x - 11, y - 21); ctx.arc(x, y - 21, 11, Math.PI, 0); ctx.bezierCurveTo(x + 11, y - 13, x + 4, y - 8, x, y); ctx.closePath();
  ctx.fillStyle = c; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = C.bg; ctx.stroke();
  ctx.beginPath(); ctx.arc(x, y - 21, 4.2, 0, 7); ctx.fillStyle = C.bg; ctx.fill();
  if (txt) { ctx.font = `700 13px ${C.font}`; ctx.textBaseline = "middle"; ctx.lineWidth = 4; ctx.strokeStyle = C.bg; ctx.strokeText(txt, x + 14, y - 21); ctx.fillStyle = C.ink; ctx.fillText(txt, x + 14, y - 21); }
  ctx.restore();
}
function fitLine(ri) { const pts = []; if (!routeShapes[ri]) { (net.subCut && net.subCut.ri === ri ? net.subCut.paths || [] : []).forEach((pa) => pa.forEach(([lo, la]) => pts.push([lo, la]))); if (pts.length) fitBox(pts, 30); return; } routeShapes[ri].forEach((k) => keyToPts.get(k).forEach((p) => pts.push(p))); fitBox(pts, 30); }
function fitStop(i) { const p = net.P[i]; centerOn(PX(p[2]), PY(p[1]), Math.max(view.s, 26000), true); }
function fitHome() { const pts = net.pats.filter((p) => !/^E/.test(net.R[p.r].s)).flatMap((p) => p.stops.map((q) => [net.Q[q][2], net.Q[q][1]])); fitBox(pts, 16); }
function fitMe() { if (!ME.pos) return; centerOn(PX(ME.pos[1]), PY(ME.pos[0]), Math.max(view.s, 30000), true); }

// ---------- interactions ----------
function hitTest(sx, sy) {
  let best = null, bd = 18 * 18;
  for (const v of lastVeh) { const d = (v.sx - sx) ** 2 + (v.sy - sy) ** 2; if (d < bd) { bd = d; best = { kind: "veh", v }; } }
  // arrêts : le nom écrit sur le plan, chaque quai (barre) et le point de l'arrêt comptent ; zone de toucher large
  let sb = null, sd = 26 * 26;
  for (const [i, b] of lastLab) if (sx >= b[0] - 4 && sx <= b[2] + 4 && sy >= b[1] - 6 && sy <= b[3] + 6) { const [x, y] = stopS(i), d = Math.min(sd - 1, ((x - sx) ** 2 + (y - sy) ** 2) / 4); if (d < sd) { sd = d; sb = { kind: "stop", i }; } }
  for (const [i, x, y] of lastQuay) { const d = (x - sx) ** 2 + (y - sy) ** 2; if (d < sd) { sd = d; sb = { kind: "stop", i }; } }
  net.P.forEach((p, i) => { const [x, y] = stopS(i); const d = (x - sx) ** 2 + (y - sy) ** 2; if (d < sd) { sd = d; sb = { kind: "stop", i }; } });
  if (PA) for (const [st, x, y] of lastBike) { const d = (x - sx) ** 2 + (y - sy) ** 2; if (d < 16 * 16 && (!sb || d < sd)) return { kind: "vls", st }; }
  // un bus tout proche du doigt passe avant ; sinon l'arrêt le plus proche
  if (best && (!sb || bd <= sd)) return best;
  return sb || best;
}
const ptrs = new Map(); let moved = false, pinch0 = null, downAt = null;
let lpT = 0, lpDone = false; // #46 : appui long → adresse du point touché
const pos = (e) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
cv.addEventListener("pointerdown", (e) => {
  cv.setPointerCapture(e.pointerId); cancelAnimationFrame(anim); animating = false;
  ptrs.set(e.pointerId, pos(e)); moved = false; downAt = pos(e);
  clearTimeout(lpT); lpDone = false;
  if (ptrs.size === 1) lpT = setTimeout(() => { // #46 : 0,5 s sans bouger, hors arrêt et hors bus → l'adresse du point
    if (moved || ptrs.size !== 1 || !downAt) return;
    const [px, py] = downAt;
    if (hitTest(px, py)) return;
    if (ptPopup(px, py)) { lpDone = true; navigator.vibrate?.(12); }
  }, 500);
  if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch0 = { d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, s: view.s, m: fromS((a[0] + b[0]) / 2, (a[1] + b[1]) / 2) }; }
});
function userMoved() { if (S.view === "suivi" && !S.followFree) { S.followFree = true; renderFollow(); } }
cv.addEventListener("pointermove", (e) => {
  const [px, py] = pos(e);
  if (!ptrs.has(e.pointerId)) {
    if (e.pointerType === "mouse") { const h = hitTest(px, py); const key = h ? h.kind + (h.i ?? h.v.pi + ":" + h.v.k) : ""; const old = hover ? hover.kind + (hover.i ?? hover.v.pi + ":" + hover.v.k) : ""; cv.style.cursor = h ? "pointer" : ""; if (key !== old) { hover = h; drawMap(); } }
    return;
  }
  const [ox, oy] = ptrs.get(e.pointerId); ptrs.set(e.pointerId, [px, py]);
  if (ptrs.size === 1) {
    if (!moved && Math.hypot(px - downAt[0], py - downAt[1]) < (e.pointerType === "mouse" ? 6 : 12)) return; // un doigt bouge un peu en touchant
    if (!moved) { moved = true; clearTimeout(lpT); cv.classList.add("drag"); userMoved(); }
    view.cx -= (px - ox) / view.s; view.cy += (py - oy) / view.s; drawMap();
  } else if (ptrs.size === 2 && pinch0) {
    if (!moved) userMoved();
    moved = true; clearTimeout(lpT);
    const [a, b] = [...ptrs.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
    view.s = Math.max(ZMIN, Math.min(ZMAX, pinch0.s * d / pinch0.d));
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    view.cx = pinch0.m[0] - (mx - W / 2) / view.s; view.cy = pinch0.m[1] + (my - H / 2) / view.s; drawMap();
  }
});
const up = (e) => { clearTimeout(lpT); ptrs.delete(e.pointerId); if (ptrs.size < 2) pinch0 = null; if (ptrs.size === 1) { const [k] = ptrs.keys(); downAt = ptrs.get(k); } if (!ptrs.size) cv.classList.remove("drag"); };
cv.addEventListener("pointerup", (e) => { const wasMoved = moved, single = ptrs.size === 1, lp = lpDone; up(e); if (!wasMoved && single && !lp) { const [px, py] = pos(e); clickMap(px, py); } });
cv.addEventListener("pointercancel", up);
cv.addEventListener("contextmenu", (e) => e.preventDefault()); // #46 : pas de menu du navigateur sur l'appui long
cv.addEventListener("pointerleave", () => { if (hover) { hover = null; drawMap(); } });
cv.addEventListener("dblclick", (e) => { e.preventDefault(); const [px, py] = pos(e); zoomAt(px, py, 2, true); });
cv.addEventListener("wheel", (e) => {
  e.preventDefault(); cancelAnimationFrame(anim); animating = false;
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
  const [px, py] = pos(e); zoomAt(px, py, Math.exp(-Math.max(-300, Math.min(300, dy)) * (e.ctrlKey ? 0.01 : 0.0022)));
}, { passive: false });
function zoomAt(sx, sy, f, smooth) {
  // pendant le suivi, le zoom reste centré sur le bus
  if (S.view === "suivi" && !S.followFree) { view.s = Math.max(ZMIN, Math.min(ZMAX, view.s * f)); drawMap(); return; }
  const [x, y] = fromS(sx, sy); const s = Math.max(ZMIN, Math.min(ZMAX, view.s * f));
  const cx = x - (sx - W / 2) / s, cy = y + (sy - H / 2) / s;
  if (smooth) animateTo(cx, cy, s); else { view.s = s; view.cx = cx; view.cy = cy; drawMap(); }
}
const visCenter = () => [W / 2, (H - sheetInsetBottom() + topInset()) / 2];
$("#z-in").addEventListener("click", () => { const [x, y] = visCenter(); zoomAt(x, y, 1.8, true); });
$("#z-out").addEventListener("click", () => { const [x, y] = visCenter(); zoomAt(x, y, 1 / 1.8, true); });
$("#z-fit").addEventListener("click", () => {
  hidePop();
  if (S.view === "itineraire" && S.journeys[S.selJ]) fitJourney(S.journeys[S.selJ]);
  else if (S.view === "lignes" && S.line != null) fitLine(S.line);
  else if (S.view === "passages" && S.paStop != null) fitStop(S.paStop);
  else if (S.view === "suivi") { S.followFree = false; renderFollow(); followCam(true); }
  else fitHome();
});
$("#z-me").addEventListener("click", () => { if (ME.pos) fitMe(); else { toast("Recherche de votre position…", 2000); locate(() => { fitMe(); if (S.view === "accueil") renderHome(); }); } });
const busBtn = $("#z-bus");
const syncBusBtn = () => { busBtn.setAttribute("aria-pressed", showBuses); busBtn.title = showBuses ? "Masquer les bus en circulation" : "Afficher les bus en circulation"; };
busBtn.addEventListener("click", () => { showBuses = !showBuses; store.set("buses", showBuses); syncBusBtn(); toast(showBuses ? "Bus en circulation affichés" : "Bus masqués", 1500); drawMap(); });
syncBusBtn();
if (CAPS_ON) { // #62 : bascule plan des arrêts / plan des lignes, page de test seulement
  const b = document.createElement("button"); b.type = "button"; b.id = "z-pa";
  b.innerHTML = `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="5" cy="6" r="2.2"/><circle cx="14" cy="5" r="2.2"/><circle cx="9" cy="14" r="2.2"/><path d="M3 18h14" stroke-dasharray="1.5 2.5" stroke-linecap="round"/></svg>`;
  const sync = () => { b.setAttribute("aria-pressed", PA); b.setAttribute("aria-label", PA ? "Revenir au plan des lignes" : "Essayer le plan des arrêts"); b.title = b.getAttribute("aria-label"); };
  b.onclick = () => { PA = !PA; store.set("planArrets", PA); sync(); toast(PA ? "Plan des arrêts (essai)" : "Plan des lignes", 1500); if (PA) vlsLoad(); hidePop(); drawMap(); };
  busBtn.after(b); sync();
}
cv.tabIndex = 0;
cv.addEventListener("keydown", (e) => {
  const k = e.key, step = 80;
  if (k === "+" || k === "=") zoomAt(W / 2, H / 2, 1.5, true);
  else if (k === "-") zoomAt(W / 2, H / 2, 1 / 1.5, true);
  else if (k.startsWith("Arrow")) { userMoved(); view.cx += (k === "ArrowLeft" ? -step : k === "ArrowRight" ? step : 0) / view.s; view.cy += (k === "ArrowUp" ? step : k === "ArrowDown" ? -step : 0) / view.s; drawMap(); }
  else if (k === "Escape") hidePop();
  else return;
  e.preventDefault();
});

// ---------- info-bulle ancrée sur le plan ----------
const pop = $("#pop"); let popAt = null, PTMARK = null;
function hidePop() { pop.classList.remove("on"); popAt = null; if (PTMARK) { PTMARK = null; drawMap(); } }
function placePop() {
  if (!popAt) return;
  let sx, sy;
  if (popAt.veh) { const v = lastVeh.find((x) => x.pi === popAt.veh.pi && x.k === popAt.veh.k); if (!v) { hidePop(); return; } sx = v.sx; sy = v.sy; fillVehPop(v); }
  else [sx, sy] = toS(popAt.x, popAt.y);
  const pw = pop.offsetWidth || 240, ph = pop.offsetHeight || 140, maxY = H - sheetInsetBottom();
  let left = sx + 14, top = sy + 14;
  if (left + pw > W - 8) left = sx - pw - 14;
  if (top + ph > maxY - 8) top = sy - ph - 14;
  pop.style.left = Math.max(8, left) + "px"; pop.style.top = Math.max(topInset() + 8, top) + "px";
  pop.style.visibility = sx < -10 || sy < -10 || sx > W + 10 || sy > maxY + 10 ? "hidden" : "visible";
}
function fillVehPop(v) {
  const p = net.pats[v.pi];
  const nm = qName(p.stops[v.nextI]);
  const wait = v.next - nowMinF();
  const kind = net.R[p.r].m === 1 ? "tram" : "bus";
  const html = `<button type="button" class="x" aria-label="Fermer">×</button>
    <div style="display:flex;gap:8px;align-items:center;margin-bottom:6px;padding-right:22px">${badge(p.r)}<h3 style="margin:0;padding:0">→ ${esc(p.h)}</h3></div>
    <div class="sub">${v.atStop ? "À l'arrêt" : "Prochain arrêt"} : <b>${esc(nm)}</b>${v.atStop ? "" : ` · ${wait < 0.5 ? "imminent" : "dans " + Math.round(wait) + " min"}`}</div>
    <div class="sub" style="margin-top:6px;display:flex;gap:6px;align-items:center">${v.live ? `<i class="dotlive"></i>Temps réel${Math.abs(v.delay) >= 1 ? ` · ${v.delay > 0 ? "retard " + v.delay : "avance " + -v.delay} min` : " · à l'heure"}` : `<i class="dottheo"></i>Position d'après l'horaire théorique`}</div>
    <div class="acts"><button type="button" class="btn small primary" data-a="follow">Suivre ce ${kind}</button></div>`;
  if (pop.dataset.html !== html) { pop.innerHTML = html; pop.dataset.html = html; }
}
pop.addEventListener("click", (e) => {
  if (e.target.closest(".x")) return hidePop();
  const a = e.target.closest("[data-a]")?.dataset.a; if (!a) return;
  if ((a === "ptfrom" || a === "ptto") && popAt?.pt) { const pt = popAt.pt; hidePop(); if (a === "ptfrom") { S.from = pt; fromP.set(pt); } else { S.to = pt; toP.set(pt); } itFollowNow = true; go("itineraire"); if (S.view === "itineraire") runIt(); return; }
  if (a === "follow" && popAt?.veh) { const { pi, k, dk } = popAt.veh; hidePop(); startFollow(pi, k, dk); return; }
  if (popAt?.stop == null) return;
  const best = popAt.stop; hidePop();
  if (a === "pa") { openPassages(best); fitStop(best); return; }
  if (a === "fav") { toggleFavStop(best); if (S.view === "accueil") renderHome(); return; }
  if (a === "from") { S.from = best; fromP.set(best); } else { S.to = best; toP.set(best); }
  itFollowNow = true; go("itineraire");
});
// #21 : point du plan (sans arrêt dessous) → son adresse, partir d'ici / y aller.
// #46 : sur appui long seulement. Au simple toucher, l'adresse s'affichait dès qu'on manquait un arrêt.
function ptPopup(sx, sy) {
  if (S.view !== "itineraire" && S.view !== "accueil") return false;
  const [mx, my] = fromS(sx, sy), lon = IX(mx), lat = IY(my);
  const pt = { kind: "pt", label: "Point sur le plan", sub: "", lat, lon };
    pop.dataset.html = "";
    const fill = () => { pop.innerHTML = `<button type="button" class="x" aria-label="Fermer">×</button><div class="ptpop"><span class="pic">${geoIco.pt}</span><div><h3>${esc(pt.label)}</h3><div class="sub">${esc(pt.sub || "Recherche de l'adresse…")}</div></div></div>
      <div class="acts"><button type="button" class="btn small primary" data-a="ptfrom">Partir d'ici</button><button type="button" class="btn small" data-a="ptto">Y aller</button></div>`; };
    fill(); popAt = { x: mx, y: my, pt }; PTMARK = pt; pop.classList.add("on"); placePop(); drawMap();
    geoReverse(lat, lon).then((r) => { if (popAt?.pt !== pt) return; if (r) { pt.label = r.label; pt.sub = r.sub; } else pt.sub = `${lat.toFixed(5)}, ${lon.toFixed(5)}`; fill(); placePop(); drawMap(); });
  return true;
}
let ptHint = false;
function clickMap(sx, sy) {
  const h = hitTest(sx, sy);
  if (!h) {
    hidePop();
    if (!ptHint && (S.view === "itineraire" || S.view === "accueil")) { ptHint = true; toast("Appui long sur le plan pour l'adresse d'un point", 2600); }
    return;
  }
  if (h.kind === "vls") {
    const st = h.st, up = VLS.at ? Math.max(0, Math.round((Date.now() - VLS.at) / 60000)) : null;
    pop.dataset.html = "";
    pop.innerHTML = `<button type="button" class="x" aria-label="Fermer">×</button><div class="sub" style="font-weight:700;color:#0a8f5a;letter-spacing:.04em;font-size:11px">ZÉBULLO</div><h3 style="margin:2px 0 6px">${esc(st.name)}</h3>
      ${st.ok ? `<div class="sub"><b>${st.bikes ?? "?"}</b> vélo${st.bikes > 1 ? "s" : ""} · <b>${st.docks ?? "?"}</b> place${st.docks > 1 ? "s" : ""} libre${st.docks > 1 ? "s" : ""}</div>` : `<div class="sub">Station fermée</div>`}
      <div class="sub" style="margin-top:4px;font-size:12px">${up == null ? "" : up < 1 ? "À l'instant" : "Il y a " + up + " min"}</div>`;
    popAt = { x: PX(st.lon), y: PY(st.lat) }; pop.classList.add("on"); placePop(); return;
  }
  if (PA && h.kind === "stop") { hidePop(); openPassages(h.i); fitStop(h.i); return; }
  if (h.kind === "veh") { pop.dataset.html = ""; popAt = { veh: { pi: h.v.pi, k: h.v.k, dk: h.v.dk } }; fillVehPop(h.v); pop.classList.add("on"); placePop(); return; }
  const best = h.i, p = net.P[best];
  pop.dataset.html = "";
  pop.innerHTML = `<button type="button" class="x" aria-label="Fermer">×</button><h3>${esc(pName(best))}</h3>${modeBadges(net.pRoutes[best])}
    <div class="acts"><button type="button" class="btn small primary" data-a="pa">Passages</button><button type="button" class="btn small" data-a="from">Partir d'ici</button><button type="button" class="btn small" data-a="to">Y aller</button><button type="button" class="btn small star" data-a="fav" aria-pressed="${isFavStop(best)}" aria-label="Favori" style="width:36px;padding:0">${starSvg}</button></div>`;
  popAt = { x: PX(p[2]), y: PY(p[1]), stop: best };
  pop.classList.add("on"); placePop();
}
// rafraîchit la position des bus toutes les 2 s (1 s pendant un suivi), seulement si la page est visible
setInterval(() => { if (!document.hidden && !ptrs.size && (showBuses || S.view === "suivi")) drawMap(); }, 1000);

// ---------- #74 : déviations hors GTFS sur le plan ----------
// Parcours déviés ajoutés après le chargement (devApply, une fois l'info trafic lue) : tracés et positions des nouveaux arrêts
function devMapSync() {
  for (let i = shapeOfPat.length; i < net.pats.length; i++) { const p = net.pats[i]; shapeOfPat.push(p.sh >= 0 ? net.shapes[p.sh] : p.stops.map((q) => [net.Q[q][2], net.Q[q][1]])); }
  for (let i = WP.length; i < net.P.length; i++) WP.push(warp(PX(net.P[i][2]), PY(net.P[i][1])));
  quayInfo = null; RTC.clear();
  drawMap();
}
// #76 : SUB non planifiée : son tracé (pointillés, couleur de la SUB) et les stations du tram coupées (barrées)
function subPaintRecs() {
  const C = net.subCut; if (!C || C.day !== todayIdx() || C.ri < 0) return [];
  if (!C.rec) C.rec = (C.paths || []).map((path, i) => ({ ri: C.ri, info: C.info, path, arrows: devArrows(path, C.paths[1 - i] || []), skipQ: i ? [] : C.cutQ, provQ: [] }));
  return C.rec;
}
function devPaint(hl, C, lw, z) {
  const recs = [...devToday(), ...subPaintRecs()]; if (!recs.length) return;
  const al = css("--alert");
  for (const rec of recs) {
    const mine = hl.routes && hl.routes.has(rec.ri), tz = S.view === "trafic" && TR.zoom && TR.zoom.id === rec.info;
    if (hl.routes && hl.routes.size && !mine && !tz) continue;
    if (!mine && !tz && z < 1.3) continue; // de loin, seulement pour la ligne affichée
    const c = net.R[rec.ri].c, w = Math.max(3, lw * (mine || tz ? 1.6 : 1));
    if (rec.path && rec.path.length > 1) {
      ctx.save(); ctx.lineCap = "round"; ctx.lineJoin = "round";
      path(rec.path); ctx.strokeStyle = C.surf; ctx.lineWidth = w + 4; ctx.globalAlpha = 0.9; ctx.stroke(); ctx.globalAlpha = 1;
      path(rec.path); ctx.setLineDash([0.01, w * 2.1]); ctx.strokeStyle = c; ctx.lineWidth = w * 1.15; ctx.stroke();
      ctx.restore();
      // flèches du sens de circulation (pas là où l'autre sens passe à côté)
      const s = Math.max(4.5, w * 1.05);
      for (const [lo, la, an] of rec.arrows || []) {
        const [x, y] = toS(...warp(PX(lo), PY(la)));
        if (x < -20 || y < -20 || x > W + 20 || y > H + 20) continue;
        ctx.save(); ctx.translate(x, y); ctx.rotate(an);
        ctx.beginPath(); ctx.moveTo(-s, -s * 0.85); ctx.lineTo(s * 0.75, 0); ctx.lineTo(-s, s * 0.85); ctx.lineTo(-s * 0.45, 0); ctx.closePath();
        ctx.lineJoin = "round"; ctx.lineWidth = 2.5; ctx.strokeStyle = C.surf; ctx.stroke(); ctx.fillStyle = c; ctx.fill();
        ctx.restore();
      }
    }
    if (tz) continue; // vue « Voir sur le plan » de l'info trafic : arrêts barrés et de report déjà dessinés (hl.tr)
    for (const q of rec.skipQ || []) {
      const [x, y] = toS(...warp(PX(net.Q[q][2]), PY(net.Q[q][1])));
      if (x < -20 || y < -20 || x > W + 20 || y > H + 20) continue;
      ctx.beginPath(); ctx.arc(x, y, 7, 0, 7); ctx.fillStyle = C.surf; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = C.muted; ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x - 3.5, y - 3.5); ctx.lineTo(x + 3.5, y + 3.5); ctx.moveTo(x + 3.5, y - 3.5); ctx.lineTo(x - 3.5, y + 3.5); ctx.lineWidth = 2; ctx.strokeStyle = "#d0242b"; ctx.stroke();
    }
    for (const q of rec.provQ || []) {
      const [x, y] = toS(...warp(PX(net.Q[q][2]), PY(net.Q[q][1])));
      if (x < -20 || y < -20 || x > W + 20 || y > H + 20) continue;
      ctx.beginPath(); ctx.arc(x, y, 9, 0, 7); ctx.fillStyle = C.surf; ctx.fill();
      ctx.save(); ctx.setLineDash([3, 2.5]); ctx.lineWidth = 2.6; ctx.strokeStyle = al; ctx.stroke(); ctx.restore();
      ctx.beginPath(); ctx.arc(x, y, 3.6, 0, 7); ctx.fillStyle = al; ctx.fill();
      if (mine || tz || z > 2.2) {
        const t = net.P[net.Q[q][0]][0];
        ctx.font = `600 11.5px ${C.font}`; ctx.lineWidth = 3.5; ctx.strokeStyle = C.surf; ctx.fillStyle = C.ink;
        ctx.strokeText(t, x + 13, y + 4); ctx.fillText(t, x + 13, y + 4);
      }
    }
  }
}
