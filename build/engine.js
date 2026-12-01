// Moteur horaires + calcul d'itinéraire (RAPTOR) pour un GTFS compacté, avec surcouche temps réel.

// #45 : réglage « Marche » de Mon profil. `max` = marche totale acceptée (min), `acc` = jusqu'où aller
// chercher un arrêt à pied depuis une adresse (m). Lu à l'appel : MY est défini plus bas dans la page.
const WALKPREF = { court: { max: 10, acc: 900 }, normal: { max: 20, acc: 1500 }, long: { max: 999, acc: 1e9 } };
const walkPref = () => (typeof MY !== "undefined" && WALKPREF[MY.walk]) || WALKPREF.normal;
const walkMin = (j) => j.walk != null ? j.walk : (j.walk = j.legs.reduce((a, l) => a + (l.type === "walk" ? l.dur : 0), 0));
function makeNet(D) {
  const net = { D, P: D.P, Q: D.Q, R: D.R, nQ: D.Q.length };
  const y = +D.d0.slice(0, 4), m = +D.d0.slice(4, 6) - 1, d = +D.d0.slice(6, 8);
  net.day0 = Date.UTC(y, m, d);
  net.nd = D.nd;
  net.dayIndex = (iso) => { const [a, b, c] = iso.split("-").map(Number); return Math.round((Date.UTC(a, b - 1, c) - net.day0) / 864e5); };
  net.isoOf = (k) => new Date(net.day0 + k * 864e5).toISOString().slice(0, 10);
  net.svcOn = (sv, k) => k >= 0 && k < net.nd && D.S[sv].charCodeAt(k) === 49;
  net.pats = D.PAT.map(([r, dir, h, sh, stops, trs]) => {
    const nS = stops.length, nT = trs.length;
    const A = new Int32Array(nT * nS), Dp = new Int32Array(nT * nS), sv = new Int32Array(nT);
    trs.forEach((t, k) => {
      sv[k] = t[0];
      const two = t[1] === 1;
      let acc = 0, j = 2;
      for (let i = 0; i < nS; i++) {
        acc += t[j++]; const a = acc; let dd = a;
        if (two) { acc += t[j++]; dd = acc; }
        A[k * nS + i] = a; Dp[k * nS + i] = dd;
      }
    });
    return { r, dir, h, sh, stops, nS, nT, A, D: Dp, sv, LA: null, LD: null, live: null };
  });
  net.qp = Array.from({ length: net.nQ }, () => []);
  net.pats.forEach((p, pi) => p.stops.forEach((q, i) => net.qp[q].push(pi, i)));
  net.fp = D.FP;
  net.pRoutes = net.P.map((p) => {
    const s = new Set();
    p[3].forEach((q) => { const l = net.qp[q]; for (let i = 0; i < l.length; i += 2) s.add(net.pats[l[i]].r); });
    return [...s].sort((a, b) => a - b);
  });
  net.shapes = D.SH.map((f) => { const o = []; let x = 0, yy = 0; for (let i = 0; i < f.length; i += 2) { x += f[i]; yy += f[i + 1]; o.push([x / 1e5, yy / 1e5]); } return o; });
  // identifiants pour le temps réel
  net.tripIdx = new Map();
  // #46 : la seconde moitié du trip_id (calendrier) est renumérotée à chaque version du GTFS ; le numéro, lui,
  // est stable et jamais ambigu un même jour : repli sur le numéro quand l'identifiant complet manque
  net.tripNum = new Map();
  if (D.TI) D.TI.t.forEach((row, pi) => row.split(" ").forEach((code, k) => {
    const [num, s] = code.split("."); const suf = D.TI.suf[+s]; net.tripIdx.set(num ? num + "-" + suf : suf, [pi, k]);
    if (num) { const l = net.tripNum.get(num); if (l) l.push([pi, k]); else net.tripNum.set(num, [[pi, k]]); }
  }));
  net.qPole = new Int32Array(net.nQ).fill(-1); net.P.forEach((p, i) => p[3].forEach((q) => { net.qPole[q] = i; }));
  net.qByStopId = new Map((D.QI || []).map((sid, q) => [sid, q]));
  net.liveDay = -1;
  return net;
}

// ---------- #74 : déviations hors GTFS ----------
// Chaque déviation (build/deviations.py, corrigée au besoin dans admin/) devient, pour chaque parcours de la
// ligne et du sens qui passe par ses arrêts, un parcours « dévié » : mêmes arrêts avant et après, arrêts non
// desservis retirés, arrêts provisoires ajoutés (nouveaux quais), tracé provisoire. Les courses concernées
// (journées et heures de la déviation) passent sur ce parcours : leur calendrier est coupé en deux, les jours
// déviés d'un côté, les autres de l'autre. Tout le reste de l'appli (passages, itinéraires, Mon bus, bus sur
// le plan, temps réel) travaille donc sans rien savoir des déviations.
// Heures : départ de l'arrêt avant la déviation + temps estimés de chaque tronçon (legs) ; les arrêts suivants
// sont décalés d'autant (retard ou avance sur l'horaire habituel).
function devApply(net, devs) {
  if (net.devs) return net.devs;
  const D = net.D, recs = [];
  net.devs = recs; net.devMap = new Map(); net.provP = new Map();
  const n0 = net.pats.length;
  const sMemo = new Map(D.S.map((s, i) => [s, i]));
  const svIdx = (s) => { let i = sMemo.get(s); if (i == null) { i = D.S.length; D.S.push(s); sMemo.set(s, i); } return i; };
  const dM = (la1, lo1, la2, lo2) => { const r = Math.PI / 180, a = Math.sin((la2 - la1) * r / 2) ** 2 + Math.cos(la1 * r) * Math.cos(la2 * r) * Math.sin((lo2 - lo1) * r / 2) ** 2; return 2 * 6371000 * Math.asin(Math.sqrt(a)); };
  const provKey = new Map();
  const addPole = (v, ri, rec) => {
    // arrêt d'une autre ligne : son quai le plus proche
    if (v.pole) {
      const pi = net.P.findIndex((p) => p[0] === v.pole);
      if (pi >= 0) {
        const q = net.P[pi][3].reduce((b, q) => !b || dM(net.Q[q][1], net.Q[q][2], v.lat, v.lon) < dM(net.Q[b][1], net.Q[b][2], v.lat, v.lon) ? q : b, null);
        if (!net.pRoutes[pi].includes(ri)) net.pRoutes[pi] = [...net.pRoutes[pi], ri].sort((a, b) => a - b);
        return q;
      }
    }
    // arrêt du GTFS choisi dans admin/ (stop_id) : son quai s'il est dans les horaires
    if (v.sid != null && net.D.QI) { const q = net.D.QI.indexOf(String(v.sid)); if (q >= 0) { const p = net.Q[q][0]; if (!net.pRoutes[p].includes(ri)) net.pRoutes[p] = [...net.pRoutes[p], ri].sort((a, b) => a - b); return q; } }
    const kk = v.n + "|" + v.lat.toFixed(4) + "|" + v.lon.toFixed(4);
    if (provKey.has(kk)) { const q = provKey.get(kk), p = net.Q[q][0]; if (!net.pRoutes[p].includes(ri)) net.pRoutes[p].push(ri); return q; }
    // même nom à deux pas (l'autre sens, en face) : un seul arrêt, deux quais
    // ou un arrêt du réseau du même nom tout près (quai du GTFS sans ligne) : correspondances avec ses lignes
    let pIdx = [...net.provP.keys()].find((i) => net.P[i][0] === v.n && dM(net.P[i][1], net.P[i][2], v.lat, v.lon) < 150);
    if (pIdx == null) { const j = net.P.findIndex((p) => p[0] === v.n && dM(p[1], p[2], v.lat, v.lon) < 150); if (j >= 0) pIdx = j; }
    const q = net.Q.length;
    if (pIdx != null) { net.P[pIdx][3].push(q); if (!net.pRoutes[pIdx].includes(ri)) net.pRoutes[pIdx].push(ri); }
    else { pIdx = net.P.length; net.P.push([v.n, v.lat, v.lon, [q]]); net.pRoutes.push([ri]); }
    net.Q.push([pIdx, v.lat, v.lon]); net.qp.push([]);
    const fp = [];
    for (let q2 = 0; q2 < q; q2++) {
      const d = dM(v.lat, v.lon, net.Q[q2][1], net.Q[q2][2]); if (d > 450) continue;
      const w = Math.max(1, Math.round(d * 1.25 / 75)); fp.push(q2, w); net.fp[q2].push(q, w);
    }
    net.fp.push(fp); net.nQ = net.Q.length;
    const qp = new Int32Array(net.nQ); qp.set(net.qPole); qp[q] = pIdx; net.qPole = qp;
    provKey.set(kk, q); if (!net.provP.has(pIdx)) net.provP.set(pIdx, { devs: [], a: v.a || null }); net.provP.get(pIdx).devs.push(rec);
    return q;
  };
  for (const dv of devs || []) {
    const ri = net.R.findIndex((r) => r.s === dv.r); if (ri < 0) continue;
    let mask = "", any = false;
    for (let k = 0; k < net.nd; k++) { const on = (dv.days || []).includes(net.isoOf(k)); mask += on ? "1" : "0"; any ||= on; }
    if (!any || !(dv.legs || []).length) continue;
    const skipN = new Set((dv.skip || []).map((s) => s.n));
    // arrêts habituels gardés sur le tracé dévié (corrigé dans admin/ : la déviation commence plus tôt) : `keep`
    const keepN = new Set((dv.prov || []).filter((v) => v.keep).map((v) => v.pole || v.n));
    const okN = (n) => skipN.has(n) || keepN.has(n);
    const rec = { ...dv, ri, mask, pats: [], provQ: [] };
    let provQ = null;
    for (let pi = 0; pi < n0; pi++) {
      const p = net.pats[pi]; if (p.r !== ri || p.dir !== dv.dir) continue;
      const names = p.stops.map((q) => net.P[net.Q[q][0]][0]);
      // bloc d'arrêts non desservis, entre a et b
      let ia = -1, ib = p.nS;
      if (dv.a != null) { ia = names.findIndex((n, i) => n === dv.a && i + 1 < p.nS && okN(names[i + 1])); if (ia < 0) continue; }
      let i = ia + 1; while (i < p.nS && okN(names[i]) && names[i] !== dv.b) i++;
      if (dv.b != null) { if (names[i] !== dv.b) continue; ib = i; } else if (i !== p.nS) continue;
      if (ib - ia < 2 && !(dv.prov || []).length) continue;
      if (ib - ia < 1) continue;
      if (!provQ) { provQ = (dv.prov || []).map((v) => addPole(v, ri, rec)); rec.provQ = provQ; }
      const nP = provQ.length, stops = [...p.stops.slice(0, ia + 1), ...provQ, ...p.stops.slice(ib)];
      const nS = stops.length, i0 = ia, i1 = ia + nP + 1; // i1 = b dans le parcours dévié (nS si la déviation va jusqu'au bout)
      // courses : celles des journées et heures de la déviation
      const ks = [];
      for (let k = 0; k < p.nT; k++) {
        const o = k * p.nS, tA = ia >= 0 ? p.D[o + ia] : p.D[o];
        if (dv.from != null && tA < dv.from) continue;
        if (dv.to != null && tA >= dv.to) continue;
        const s0 = D.S[p.sv[k]]; let on = "", off = "", hit = false;
        for (let d = 0; d < net.nd; d++) { const a = s0.charCodeAt(d) === 49, m = mask.charCodeAt(d) === 49; on += a && m ? "1" : "0"; off += a && !m ? "1" : "0"; hit ||= a && m; }
        if (hit) ks.push([k, svIdx(on), svIdx(off)]);
      }
      if (!ks.length) continue;
      const nT = ks.length, A = new Int32Array(nT * nS), Dp = new Int32Array(nT * nS), sv = new Int32Array(nT), npi = net.pats.length;
      const tot = dv.legs.reduce((a, b) => a + b, 0);
      ks.forEach(([k, son, soff], kk) => {
        const o = k * p.nS, n = kk * nS;
        sv[kk] = son; p.sv[k] = soff;
        for (let j = 0; j <= ia; j++) { A[n + j] = p.A[o + j]; Dp[n + j] = p.D[o + j]; }
        // départ de a (ou, sans a, heure de départ habituelle du terminus pour le premier arrêt provisoire)
        let t = ia >= 0 ? p.D[o + ia] : p.D[o];
        for (let j = 0; j < nP; j++) { if (ia >= 0 || j > 0) t += dv.legs[ia >= 0 ? j : j - 1] || 0; A[n + ia + 1 + j] = Dp[n + ia + 1 + j] = Math.round(t); }
        if (ib < p.nS) {
          const delta = Math.round((ia >= 0 ? p.D[o + ia] : p.D[o]) + tot) - p.A[o + ib];
          for (let j = ib; j < p.nS; j++) { const jj = j - ib + i1; A[n + jj] = p.A[o + j] + delta; Dp[n + jj] = p.D[o + j] + delta; }
        }
        for (let j = 1; j < nS; j++) { if (A[n + j] < Dp[n + j - 1]) A[n + j] = Dp[n + j - 1]; if (Dp[n + j] < A[n + j]) Dp[n + j] = A[n + j]; }
        const dk = pi + ":" + k; if (!net.devMap.has(dk)) net.devMap.set(dk, []); net.devMap.get(dk).push([npi, kk]);
      });
      // tracé : celui du parcours jusqu'à a, le tracé provisoire, puis celui du parcours depuis b
      const sh0 = p.sh >= 0 ? net.shapes[p.sh] : p.stops.map((q) => [net.Q[q][2], net.Q[q][1]]);
      const near = (q, from) => { let b = from, bd = Infinity; for (let j = from; j < sh0.length; j++) { const d = (sh0[j][0] - net.Q[q][2]) ** 2 + (sh0[j][1] - net.Q[q][1]) ** 2; if (d < bd) { bd = d; b = j; } } return b; };
      const ja = ia >= 0 ? near(p.stops[ia], 0) : -1, jb = ib < p.nS ? near(p.stops[ib], Math.max(0, ja)) : sh0.length;
      const path = (dv.path && dv.path.length >= 2) ? dv.path : stops.slice(Math.max(0, i0), Math.min(nS, i1 + 1)).map((q) => [net.Q[q][2], net.Q[q][1]]);
      const shp = [...sh0.slice(0, ja + 1), ...path, ...sh0.slice(jb)];
      net.shapes.push(shp);
      const np = { r: p.r, dir: p.dir, h: p.h, sh: net.shapes.length - 1, stops, nS, nT, A, D: Dp, sv, LA: null, LD: null, live: null,
        dev: { rec, i0, i1, prov: new Set(provQ.map((_, j) => ia + 1 + j).filter((_, j) => !(dv.prov[j] || {}).keep)), from: pi } };
      net.pats.push(np);
      stops.forEach((q, j) => net.qp[q].push(npi, j));
      rec.pats.push([pi, npi]);
      if (!rec.skipQ) rec.skipQ = p.stops.slice(ia + 1, ib).filter((q) => skipN.has(net.P[net.Q[q][0]][0]));
      if (!rec.path) rec.path = path;
    }
    if (rec.pats.length) recs.push(rec);
  }
  // flèches du sens de circulation le long du tracé dévié, sauf là où l'autre sens passe à côté
  for (const rec of recs) {
    const o = recs.find((x) => x !== rec && x.info === rec.info && x.ri === rec.ri && x.dir !== rec.dir);
    let other = o && o.path;
    if (!other) { const op = net.pats.slice(0, n0).filter((p) => p.r === rec.ri && p.dir !== rec.dir).sort((a, b) => b.nT - a.nT)[0]; if (op) other = op.sh >= 0 ? net.shapes[op.sh] : op.stops.map((q) => [net.Q[q][2], net.Q[q][1]]); }
    rec.arrows = devArrows(rec.path || [], other || []);
  }
  return recs;
}
// Points [lon, lat, angle (radians, sens écran : x vers l'est, y vers le sud)] tous les ~110 m le long de `path`,
// sauf à moins de 30 m de `other` (les deux sens côte à côte : pas besoin de flèche).
function devArrows(path, other, step = 110, side = 30) {
  if (path.length < 2) return [];
  const kx = 71500, ky = 111200, P = path.map(([x, y]) => [x * kx, -y * ky]), O = other.map(([x, y]) => [x * kx, -y * ky]);
  const near = (x, y) => { for (let i = 1; i < O.length; i++) { const [ax, ay] = O[i - 1], bx = O[i][0] - ax, by = O[i][1] - ay, L = bx * bx + by * by || 1, t = Math.max(0, Math.min(1, ((x - ax) * bx + (y - ay) * by) / L)); if (Math.hypot(x - ax - t * bx, y - ay - t * by) < side) return true; } return false; };
  const out = []; let next = step * 0.5;
  for (let i = 1, acc = 0; i < P.length; i++) {
    const [ax, ay] = P[i - 1], dx = P[i][0] - ax, dy = P[i][1] - ay, L = Math.hypot(dx, dy);
    while (L > 0 && next <= acc + L) { const t = (next - acc) / L, x = ax + dx * t, y = ay + dy * t; if (!near(x, y)) out.push([x / kx, -y / ky, Math.atan2(dy, dx)]); next += step; }
    acc += L;
  }
  return out;
}

// ---------- #76 : SUB non planifiée ----------
// Le tram est coupé entre deux stations (info trafic du temps réel : « bus de substitution entre X et Y ») sans que
// la SUB soit dans le GTFS. Pour le jour de service `day` :
//  - les courses du tram perdent les stations coupées (parcours raccourcis, comme les déviations de #74 : calendrier
//    coupé en deux, temps réel reporté par net.devMap) ;
//  - une ligne SUB est ajoutée d'après son plan (build/sub-plan.json), sur la portion coupée seulement, avec une
//    course à chaque passage prévu du tram (mêmes heures de service, même fréquence). Ses heures ne sont que des
//    estimations : l'appli n'affiche que la fréquence (p.freq), jamais d'heure de passage.
// cut = { a, b } : arrêts (indices de net.P) cités par l'info. Une station de bout de ligne citée est coupée ;
// une station du milieu reste desservie par le tram (il y fait terminus).
function subCutApply(net, plan, cut, day) {
  if (!plan || !plan.st || net.subCut) return net.subCut || null;
  const D = net.D, tramR = new Set(net.R.map((r, i) => r.m === 1 ? i : -1).filter((i) => i >= 0));
  const n0 = net.pats.length, pOf = (q) => net.Q[q][0];
  const tramPats = net.pats.map((p, pi) => [p, pi]).filter(([p]) => tramR.has(p.r));
  const ends = new Set(); tramPats.forEach(([p]) => { ends.add(pOf(p.stops[0])); ends.add(pOf(p.stops[p.nS - 1])); });
  const cutSet = new Set();
  for (const [p] of tramPats) {
    const ps = p.stops.map(pOf), ia = ps.indexOf(cut.a), ib = ps.indexOf(cut.b); if (ia < 0 || ib < 0) continue;
    const lo = Math.min(ia, ib), hi = Math.max(ia, ib);
    for (let i = lo; i <= hi; i++) if ((i !== lo && i !== hi) || ends.has(ps[i])) cutSet.add(ps[i]);
  }
  if (!cutSet.size) return null;
  const sMemo = new Map(D.S.map((x, i) => [x, i]));
  const svIdx = (x) => { let i = sMemo.get(x); if (i == null) { i = D.S.length; D.S.push(x); sMemo.set(x, i); } return i; };
  const only = svIdx([...Array(net.nd)].map((_, k) => k === day ? "1" : "0").join(""));
  const dM = (la1, lo1, la2, lo2) => { const r = Math.PI / 180, a = Math.sin((la2 - la1) * r / 2) ** 2 + Math.cos(la1 * r) * Math.cos(la2 * r) * Math.sin((lo2 - lo1) * r / 2) ** 2; return 2 * 6371000 * Math.asin(Math.sqrt(a)); };
  if (!net.devMap) net.devMap = new Map();
  // plan de la SUB : station → arrêt du tram
  const st = plan.st.map((s) => ({ ...s, p: net.P.findIndex((x) => x[0] === s.tram) }));
  const rank = new Map(st.map((s, i) => [s.p, i]));
  const sel = st.map((s, i) => i).filter((i) => cutSet.has(st[i].p) || st[i].p === cut.a || st[i].p === cut.b);
  const subDeps = { N: new Map(), S: new Map() }; // sens → ligne du tram → passages
  const out = { cutSet, cutQ: [], pats: [], ri: -1, day, a: cut.a, b: cut.b, info: cut.info };
  // 1. tram : parcours raccourcis
  for (const [p, pi] of tramPats) {
    const ps = p.stops.map(pOf); if (!ps.some((x) => cutSet.has(x))) continue;
    p.stops.forEach((q, i) => { if (cutSet.has(ps[i]) && !out.cutQ.includes(q)) out.cutQ.push(q); });
    const segs = []; let i = 0;
    while (i < p.nS) { if (cutSet.has(ps[i])) { i++; continue; } let j = i; while (j + 1 < p.nS && !cutSet.has(ps[j + 1])) j++; if (j > i) segs.push([i, j]); i = j + 1; }
    // sens de la SUB qui remplace ce parcours : celui où les stations coupées se suivent dans l'ordre du plan
    const cr = ps.map((x, i) => [rank.get(x), i]).filter(([r, i]) => r != null && cutSet.has(ps[i]));
    const dirSub = cr.length > 1 ? (cr[cr.length - 1][0] > cr[0][0] ? "N" : "S") : null;
    const i0 = ps.findIndex((x) => cutSet.has(x));
    const ks = []; for (let k = 0; k < p.nT; k++) if (net.svcOn(p.sv[k], day)) ks.push(k);
    if (!ks.length) continue;
    const sh0 = p.sh >= 0 ? net.shapes[p.sh] : p.stops.map((q) => [net.Q[q][2], net.Q[q][1]]);
    const near = (q, from) => { let b = from, bd = Infinity; for (let j = from; j < sh0.length; j++) { const d = (sh0[j][0] - net.Q[q][2]) ** 2 + (sh0[j][1] - net.Q[q][1]) ** 2; if (d < bd) { bd = d; b = j; } } return b; };
    for (const [a, b] of segs) {
      const nS = b - a + 1, nT = ks.length, A = new Int32Array(nT * nS), Dp = new Int32Array(nT * nS), sv = new Int32Array(nT).fill(only), npi = net.pats.length;
      ks.forEach((k, kk) => { for (let j = 0; j < nS; j++) { A[kk * nS + j] = p.A[k * p.nS + a + j]; Dp[kk * nS + j] = p.D[k * p.nS + a + j]; } const dk = pi + ":" + k; if (!net.devMap.has(dk)) net.devMap.set(dk, []); net.devMap.get(dk).push([npi, kk]); });
      const ja = near(p.stops[a], 0), jb = near(p.stops[b], ja);
      net.shapes.push(sh0.slice(ja, jb + 1));
      const stops = p.stops.slice(a, b + 1);
      const h = b < p.nS - 1 ? net.P[ps[b]][0] : p.h; // terminus provisoire
      net.pats.push({ r: p.r, dir: p.dir, h, sh: net.shapes.length - 1, stops, nS, nT, A, D: Dp, sv, LA: null, LD: null, live: null, cutFrom: pi });
      stops.forEach((q, j) => net.qp[q].push(npi, j));
      out.pats.push(npi);
    }
    // courses de la SUB : une par course du tram, au moment où le tram serait entré dans la portion coupée
    if (dirSub && i0 >= 0) { const m = subDeps[dirSub]; if (!m.has(p.r)) m.set(p.r, []); for (const k of ks) m.get(p.r).push(i0 > 0 ? p.A[k * p.nS + i0 - 1] + 1 : p.D[k * p.nS + i0]); }
    // jours sans la coupure : courses d'origine ; ce jour-là : retirées
    for (const k of ks) { const s0 = D.S[p.sv[k]]; p.sv[k] = svIdx(s0.slice(0, day) + "0" + s0.slice(day + 1)); }
  }
  // 2. la SUB : nouvelle ligne, deux sens, arrêts de la portion coupée
  if (sel.length >= 2) {
    const ri = net.R.length;
    net.R.push({ s: "SUB", id: "SUB-76", l: "Bus de substitution du tram", c: "#01A5C8", t: "#FEED01", m: 3, cut: true });
    out.ri = ri;
    const quai = (s, pos) => {
      const pIdx = s.p >= 0 ? s.p : (() => { net.P.push([s.n, pos[0], pos[1], []]); net.pRoutes.push([]); return net.P.length - 1; })();
      const q = net.Q.length; net.P[pIdx][3].push(q); if (!net.pRoutes[pIdx].includes(ri)) net.pRoutes[pIdx] = [...net.pRoutes[pIdx], ri];
      net.Q.push([pIdx, pos[0], pos[1]]); net.qp.push([]);
      const fp = [];
      for (let q2 = 0; q2 < q; q2++) { const d = dM(pos[0], pos[1], net.Q[q2][1], net.Q[q2][2]); if (d > 450) continue; const w = Math.max(1, Math.round(d * 1.25 / 75)); fp.push(q2, w); net.fp[q2].push(q, w); }
      net.fp.push(fp); net.nQ = net.Q.length;
      const qp = new Int32Array(net.nQ); qp.set(net.qPole); qp[q] = pIdx; net.qPole = qp;
      return q;
    };
    for (const dir of ["N", "S"]) {
      const idx = dir === "N" ? sel : [...sel].reverse();
      const stops = idx.map((i) => quai(st[i], st[i][dir])), nS = stops.length;
      const rel = [0]; for (let j = 1; j < nS; j++) rel.push(rel[j - 1] + ((dir === "N" ? st[idx[j - 1]].tN : st[idx[j - 1]].tS) || 2));
      // 1er déc. : la SUB passe toutes les 10 min, pas au rythme cumulé de T1 + T2 sur le tronc commun (5 min).
      // Fréquence donnée par l'info (« toutes les 10 min »), sinon celle du plan (sub-plan.json, 10 min), sinon celle
      // de la ligne du tram la plus fréquente seule ; de la première à la dernière course du tram.
      const byLine = [...subDeps[dir].values()].map((l) => [...new Set(l)].sort((x, y) => x - y)).sort((x, y) => y.length - x.length);
      let deps = byLine[0] || [];
      const fq = cut.freq || plan.freq;
      if (fq && deps.length) { const t0 = Math.min(...byLine.flat()), t1 = Math.max(...byLine.flat()); deps = []; for (let t = t0; t <= t1; t += fq) deps.push(t); }
      deps = deps.filter((t, j, l) => !j || t - l[j - 1] >= 2);
      const nT = deps.length; if (!nT) continue;
      const A = new Int32Array(nT * nS), Dp = new Int32Array(nT * nS), sv = new Int32Array(nT).fill(only);
      deps.forEach((t, k) => { for (let j = 0; j < nS; j++) A[k * nS + j] = Dp[k * nS + j] = t + rel[j]; });
      const path = stops.map((q) => [net.Q[q][2], net.Q[q][1]]);
      net.shapes.push(path);
      const npi = net.pats.length, freq = (t) => { const w = deps.filter((x) => x >= t - 30 && x < t + 30).length; return w ? Math.max(3, Math.round(60 / w)) : null; };
      net.pats.push({ r: ri, dir: dir === "N" ? 1 : 0, h: st[idx[nS - 1]].tram, sh: net.shapes.length - 1, stops, nS, nT, A, D: Dp, sv, LA: null, LD: null, live: null, freq, sub: true });
      stops.forEach((q, j) => net.qp[q].push(npi, j));
      out.pats.push(npi);
      (out.paths ||= []).push(path);
    }
  }
  net.subCut = out;
  return out;
}

// Horaires à utiliser pour un jour de service donné (temps réel si disponible)
function arr(net, p, svcDay) { return svcDay === net.liveDay && p.LA ? [p.LA, p.LD] : [p.A, p.D]; }
function isLive(net, p, k, svcDay) { return svcDay === net.liveDay && p.live && p.live[k] === 1; }

// Applique un flux GTFS-RT décodé. dayStartEpoch(k) = epoch (s) de minuit du jour de service k.
// 17 nov. : une course absente d'un relevé garde sa dernière prévision quelques minutes (RT_KEEP), au lieu de
// repasser en gris jusqu'au relevé suivant — le flux ne contient pas toujours les mêmes courses d'un relevé à l'autre
const RT_KEEP = 150000;
function applyRT(net, feed, liveDay, dayStartEpoch, nowMs) {
  const now = nowMs || Date.now(), sameDay = net.liveDay === liveDay;
  const prev = sameDay ? net.pats.map((p) => p.live ? { LA: p.LA, LD: p.LD, LAf: p.LAf, LDf: p.LDf, live: p.live, conf: p.conf, dly: p.dly } : null) : [];
  if (!sameDay || !net.rtSeen) net.rtSeen = new Map();
  net.pats.forEach((p) => { p.LA = null; p.LD = null; p.LAf = null; p.LDf = null; p.live = null; p.conf = null; });
  net.liveDay = liveDay; net.rtVer = (net.rtVer || 0) + 1;
  let matched = 0, total = 0, byNum = 0;
  for (const e of feed.entity || []) {
    const tu = e.tu; if (!tu || !tu.trip || e.deleted) continue;
    total++;
    let hit = net.tripIdx.get(tu.trip.trip_id);
    if (!hit) { // #46 : repli sur le numéro, la course dont le calendrier tourne ce jour-là (ou la veille, après minuit)
      const l = net.tripNum.get(String(tu.trip.trip_id || "").split("-")[0]);
      if (l) hit = l.find(([pi, k]) => net.svcOn(net.pats[pi].sv[k], liveDay)) || l.find(([pi, k]) => net.svcOn(net.pats[pi].sv[k], liveDay - 1));
      if (!hit) continue;
      byNum++;
    }
    // #74 : course déviée ce jour-là → son parcours dévié
    if (net.devMap && net.devMap.size) { const alt = (net.devMap.get(hit[0] + ":" + hit[1]) || []).find(([a, b]) => net.svcOn(net.pats[a].sv[b], liveDay) || net.svcOn(net.pats[a].sv[b], liveDay - 1)); if (alt) hit = alt; }
    const [pi, k] = hit, p = net.pats[pi];
    // jour de service : aujourd'hui, ou la veille pour une course d'après minuit
    let svc = liveDay;
    if (tu.trip.start_date) svc = net.dayIndex(tu.trip.start_date.slice(0, 4) + "-" + tu.trip.start_date.slice(4, 6) + "-" + tu.trip.start_date.slice(6, 8));
    else if (!net.svcOn(p.sv[k], liveDay) && net.svcOn(p.sv[k], liveDay - 1)) svc = liveDay - 1;
    if (!net.svcOn(p.sv[k], svc)) continue;
    const off = (svc - liveDay) * 1440; // -1440 pour la veille
    if (off !== 0) continue; // les courses de la veille restent théoriques (rare : après minuit)
    const base = dayStartEpoch(svc);
    const upd = new Map();
    for (const s of tu.stu || []) {
      let i = -1;
      if (s.stop_id && net.qByStopId.has(s.stop_id)) { const q = net.qByStopId.get(s.stop_id); i = p.stops.indexOf(q); }
      if (i < 0 && s.seq && !p.dev) i = s.seq - 1; // #74 : parcours dévié, les numéros d'ordre ne correspondent plus
      if (i < 0 || i >= p.nS) continue;
      // en minutes, à la seconde près (LAf / LDf, pour placer le véhicule) ; LA / LD restent arrondis à la minute pour l'affichage
      const ev = (x, sched) => !x ? null : (x.time ? (x.time - base) / 60 : (x.delay !== undefined ? sched + x.delay / 60 : null));
      const a = ev(s.arr, p.A[k * p.nS + i]), d = ev(s.dep, p.D[k * p.nS + i]);
      if (a == null && d == null) continue;
      upd.set(i, [a ?? d, d ?? a]);
    }
    if (!upd.size) continue;
    if (!p.LA) { p.LA = Int32Array.from(p.A); p.LD = Int32Array.from(p.D); p.LAf = Float64Array.from(p.A); p.LDf = Float64Array.from(p.D); p.live = new Uint8Array(p.nT); p.conf = new Int16Array(p.nT).fill(-1); p.dly = new Float32Array(p.nT); }
    const first = Math.min(...upd.keys());
    // arrêts sans prévision : un seul retard propagé (celui du départ du dernier arrêt connu),
    // sinon un écart arrivée/départ à un arrêt de régulation se recopiait en attente fictive à chaque arrêt
    let delay = upd.get(first)[0] - p.A[k * p.nS + first];
    p.dly[k] = delay; // #49 : retard au prochain arrêt annoncé
    let prev = -Infinity;
    for (let i = 0; i < p.nS; i++) {
      const o = k * p.nS + i;
      let a, d;
      if (upd.has(i)) { [a, d] = upd.get(i); delay = d - p.D[o]; }
      else { a = p.A[o] + delay; d = p.D[o] + delay; }
      if (a < prev) a = prev; if (d < a) d = a; prev = d;
      p.LAf[o] = a; p.LDf[o] = d; p.LA[o] = Math.round(a); p.LD[o] = Math.max(p.LA[o], Math.round(d));
    }
    // #39 : dernier arrêt dont le passage est confirmé par le flux : arrêts déjà retirés de la prévision
    // (avant le premier arrêt annoncé), ou heure de départ déjà passée au moment où le flux a été produit
    // heure du flux le plus récent : celle de la course est parfois vieille de plusieurs minutes (le bus restait bloqué)
    const fts = Math.max(tu.ts || 0, (feed.header && feed.header.ts) || 0), tsMin = fts ? (fts - base) / 60 : null;
    let conf = first - 1;
    if (tsMin != null) for (const [i, [, d]] of upd) if (d <= tsMin + 0.05 && i > conf) conf = i;
    p.conf[k] = conf;
    p.live[k] = 1; matched++;
    net.rtSeen.set(pi + ":" + k, now);
  }
  // courses suivies au relevé précédent mais absentes de celui-ci : dernière prévision gardée RT_KEEP
  let kept = 0;
  prev.forEach((o, pi) => {
    if (!o) return;
    const p = net.pats[pi];
    for (let k = 0; k < p.nT; k++) {
      if (o.live[k] !== 1 || (p.live && p.live[k] === 1)) continue;
      const seen = net.rtSeen.get(pi + ":" + k);
      if (!seen || now - seen > RT_KEEP) { net.rtSeen.delete(pi + ":" + k); continue; }
      if (!p.live) { p.LA = Int32Array.from(p.A); p.LD = Int32Array.from(p.D); p.LAf = Float64Array.from(p.A); p.LDf = Float64Array.from(p.D); p.live = new Uint8Array(p.nT); p.conf = new Int16Array(p.nT).fill(-1); p.dly = new Float32Array(p.nT); }
      for (let i = 0, o0 = k * p.nS; i < p.nS; i++) { p.LA[o0 + i] = o.LA[o0 + i]; p.LD[o0 + i] = o.LD[o0 + i]; p.LAf[o0 + i] = o.LAf[o0 + i]; p.LDf[o0 + i] = o.LDf[o0 + i]; }
      p.conf[k] = o.conf[k]; p.dly[k] = o.dly ? o.dly[k] : 0; p.live[k] = 1; kept++;
    }
  });
  return { matched, total, byNum, kept };
}

function firstTrip(net, p, i, ready, day) {
  let best = null;
  for (const off of [0, -1440]) {
    const dk = off === 0 ? day : day - 1;
    const [, DD] = arr(net, p, dk);
    for (let k = 0; k < p.nT; k++) {
      const t = DD[k * p.nS + i] + off;
      if (t >= ready && (!best || t < best.t) && net.svcOn(p.sv[k], dk) && !(p.na && p.na.has(k + ":" + dk))) best = { k, off, t, dk };
    }
  }
  if (best) [best.A, best.D] = arr(net, p, best.dk);
  return best;
}

// o et dst : un arrêt (index de pôle) ou un lieu (#21 : adresse, ma position, point du plan) = { q: [[quai, minutes à pied], …] }
// maxFp : marche la plus longue permise entre deux arrêts différents (#43 : seconde passe sans les longues marches)
const DEST_SLACK = 6; // #43 : un arrêt plus loin sur la ligne reste en lice s'il épargne de la marche à l'arrivée
const WALK_W = 0.6;   // #43 : chaque minute de marche à l'arrivée « coûte » 1,6 min : on reste dans le bus plutôt que marcher
function raptor(net, o, dst, day, t0, maxRides = 5, maxFp = 1e9) {
  const nQ = net.nQ, INF = 1e9;
  const dstW = new Map(typeof dst === "number" ? net.P[dst][3].map((q) => [q, 0]) : dst.q);
  const dstQ = new Set(dstW.keys());
  const tau = [], lab = [];
  const best = new Int32Array(nQ).fill(INF);
  const newRound = () => { const t = new Int32Array(nQ).fill(INF); tau.push(t); const l = { ty: new Int8Array(nQ), a: new Int32Array(nQ), b: new Int32Array(nQ), c: new Int32Array(nQ), d: new Int32Array(nQ), e: new Int32Array(nQ) }; lab.push(l); return [t, l]; };
  let [t, l] = newRound();
  let marked = new Set();
  if (typeof o === "number") for (const q of net.P[o][3]) { t[q] = t0; best[q] = t0; l.ty[q] = 1; marked.add(q); }
  else for (const [q, w] of o.q) { t[q] = t0 + w; best[q] = t0 + w; l.ty[q] = 4; l.b[q] = w; marked.add(q); }
  const relax = (k, from) => {
    const T = tau[k], L = lab[k], add = [];
    for (const q of from) {
      if (!(L.ty[q] === 1 || L.ty[q] === 2)) continue;
      const f = net.fp[q];
      for (let j = 0; j < f.length; j += 2) {
        const q2 = f[j]; if (f[j + 1] > maxFp && net.qPole[q2] !== net.qPole[q]) continue;
        const v = T[q] + f[j + 1];
        if (v < T[q2] && v < best[q2]) { T[q2] = v; best[q2] = v; L.ty[q2] = 3; L.a[q2] = q; L.b[q2] = f[j + 1]; add.push(q2); }
      }
    }
    add.forEach((q) => from.add(q));
  };
  relax(0, marked);
  const destBest = () => { let m = INF; dstW.forEach((w, q) => { if (best[q] + w < m) m = best[q] + w; }); return m; };
  for (let k = 1; k <= maxRides && marked.size; k++) {
    const prevT = tau[k - 1], prevL = lab[k - 1];
    [t, l] = newRound();
    const Qp = new Map();
    for (const q of marked) {
      const lst = net.qp[q];
      for (let x = 0; x < lst.length; x += 2) { const pi = lst[x], i = lst[x + 1]; const c = Qp.get(pi); if (c === undefined || i < c) Qp.set(pi, i); }
    }
    const nm = new Set();
    for (const [pi, i0] of Qp) {
      const p = net.pats[pi];
      let cur = null, bi = -1;
      for (let i = i0; i < p.nS; i++) {
        const q = p.stops[i];
        if (cur && i > 0) {
          const a = cur.A[cur.k * p.nS + i] + cur.off;
          if (a < best[q] && a < destBest() + DEST_SLACK) {
            t[q] = a; best[q] = a; l.ty[q] = 2; l.a[q] = pi; l.b[q] = cur.k; l.c[q] = cur.off; l.d[q] = bi; l.e[q] = i; nm.add(q);
          }
        }
        if (i < p.nS - 1 && prevT[q] < INF) {
          const ready = prevT[q] + (prevL.ty[q] === 2 ? 1 : 0);
          const curDep = cur ? cur.D[cur.k * p.nS + i] + cur.off : INF;
          if (ready <= curDep) {
            const ft = firstTrip(net, p, i, ready, day);
            // #43 : à heure égale (même course), on monte au dernier arrêt possible : correspondance au premier
            // arrêt commun, plutôt que rester dans le premier bus pour reprendre le second plus en amont
            // (seulement si l'on y est arrivé en bus, ou à pied dans le même pôle : pas en longeant la ligne à pied)
            const sansMarche = prevL.ty[q] !== 3 || net.qPole[prevL.a[q]] === net.qPole[q];
            if (ft && (ft.t < curDep || (ft.t === curDep && sansMarche))) { cur = ft; bi = i; }
          }
        }
      }
    }
    relax(k, nm);
    marked = nm;
  }
  const res = [];
  let prevBest = INF;
  for (let k = 1; k < tau.length; k++) {
    let bq = -1, bv = INF;
    // #43 : l'arrêt de descente est choisi en comptant la marche plus cher que le trajet assis (la marche
    // est estimée à vol d'oiseau : l'arrêt le plus proche à vol d'oiseau n'est pas forcément le plus proche à pied)
    let bs = INF;
    dstW.forEach((w, q) => { if (tau[k][q] < INF && tau[k][q] + w * (1 + WALK_W) < bs) { bs = tau[k][q] + w * (1 + WALK_W); bv = tau[k][q] + w; bq = q; } });
    if (bv < prevBest) { prevBest = bv; const j = rebuild(net, tau, lab, k, bq, day, dstW.get(bq)); if (j.rides) res.push(j); }
  }
  return res;
}

function rebuild(net, tau, lab, k, q, day, egress = 0) {
  const legs = [];
  if (egress) legs.push({ type: "walk", from: q, to: -2, dur: egress, arr: tau[k][q] + egress }); // marche jusqu'au lieu d'arrivée
  while (k >= 0) {
    const L = lab[k];
    const ty = L.ty[q];
    if (ty === 1) break;
    if (ty === 4) { legs.push({ type: "walk", from: -1, to: q, dur: L.b[q], arr: tau[k][q] }); break; } // marche depuis le lieu de départ
    if (ty === 3) { legs.push({ type: "walk", from: L.a[q], to: q, dur: L.b[q], arr: tau[k][q] }); q = L.a[q]; continue; }
    if (ty === 2) {
      const p = net.pats[L.a[q]];
      const kk = L.b[q], off = L.c[q], bi = L.d[q], ai = L.e[q];
      const sd = off === 0 ? day : day - 1;
      const [A, Dd] = arr(net, p, sd);
      legs.push({ type: "ride", pat: L.a[q], trip: kk, off, bi, ai, svcDay: sd, live: isLive(net, p, kk, sd),
        dep: Dd[kk * p.nS + bi] + off, arr: A[kk * p.nS + ai] + off,
        sdep: p.D[kk * p.nS + bi] + off, sarr: p.A[kk * p.nS + ai] + off });
      q = p.stops[bi]; k -= 1; continue;
    }
    break;
  }
  legs.reverse();
  for (let i = 0; i < legs.length; i++) {
    const g = legs[i];
    if (g.type !== "walk") continue;
    const nxt = legs.slice(i + 1).find((x) => x.type === "ride");
    const prv = legs.slice(0, i).reverse().find((x) => x.type === "ride");
    if (!prv && nxt) { g.arr = nxt.dep; g.dep = g.arr - g.dur; }
    else { g.dep = (prv ? prv.arr : g.arr - g.dur); g.arr = g.dep + g.dur; }
  }
  const rides = legs.filter((x) => x.type === "ride");
  const dep = legs.length ? legs[0].dep : 0, arrv = legs.length ? legs[legs.length - 1].arr : 0;
  return { legs, dep, arr: arrv, rides: rides.length, live: rides.some((r) => r.live), key: rides.map((r) => r.pat + ":" + r.trip + ":" + r.bi + ":" + r.ai).join("|") };
}

function planDepart(net, o, dst, day, t0, want = 4) {
  net0 = net;
  const out = new Map();
  let t = t0;
  for (let it = 0; it < 30 && (out.size < want || prune([...out.values()]).length < want); it++) {
    const res = raptor(net, o, dst, day, t);
    if (!res.length) break;
    // #43 : seconde passe sans marche de plus de 4 min entre deux arrêts : un trajet un peu plus long mais sans
    // traverser la ville à pied reste proposé ; prune départage
    raptor(net, o, dst, day, t, 5, 4).forEach((j) => { if (!out.has(j.key) && j.legs.length) out.set(j.key, j); });
    res.forEach((j) => { if (!out.has(j.key) && j.legs.length) out.set(j.key, j); });
    const firstRide = Math.min(...res.map((j) => (j.legs.find((x) => x.type === "ride") || { dep: t }).dep));
    t = Math.max(t + 1, firstRide - (res[0].legs[0].type === "walk" ? res[0].legs[0].dur : 0) + 1);
  }
  return prune([...out.values()]).slice(0, want + 1);
}

function planArrive(net, o, dst, day, deadline, want = 3) {
  net0 = net;
  const out = new Map();
  for (let back = 15; back <= 240 && out.size < want + 2; back += 10) {
    const res = [...raptor(net, o, dst, day, deadline - back), ...raptor(net, o, dst, day, deadline - back, 5, 4)];
    res.forEach((j) => { if (j.arr <= deadline && j.legs.length && !out.has(j.key)) out.set(j.key, j); });
  }
  const sols = prune([...out.values()]).filter((j) => j.arr <= deadline);
  sols.sort((a, b) => b.dep - a.dep);
  return sols.slice(0, want).sort((a, b) => a.dep - b.dep);
}

let net0 = null; // réseau du dernier calcul (pour prune)
function prune(list) {
  // #45 : la marche entre dans la comparaison. Sans elle, le trajet qui marche 20 min était « meilleur » dès
  // qu'il arrivait une minute plus tôt, et celui qui marche 4 min disparaissait avant toute autre vérification.
  const dom = (b, a) => b !== a && (
    (b.dep >= a.dep && b.arr <= a.arr && b.rides <= a.rides && walkMin(b) <= walkMin(a) + 3 && (b.dep > a.dep || b.arr < a.arr || b.rides < a.rides)) ||
    (b.rides < a.rides && b.dep >= a.dep - 5 && b.arr <= a.arr + 5 && (b.arr - b.dep) <= (a.arr - a.dep) + 5 && walkMin(b) <= walkMin(a) + 5));
  let keep = list.filter((a) => !list.some((b) => dom(b, a)));
  // #45 : la marche n'était comparée nulle part (ni dans `dom`, ni dans le tri) : un trajet qui marche 20 min
  // pour arriver une minute plus tôt n'était jamais écarté par celui qui marche 4 min. Passe à part pour ne
  // pas risquer deux trajets qui s'éliminent l'un l'autre, et `max` vient du réglage « Marche ».
  // #43 : la tolérance grandit avec la marche épargnée (moitié du temps de marche gagné, 3 min au moins)
  const better = (b, a) => { const g = walkMin(a) - walkMin(b); const tol = Math.max(3, g / 2);
    return b !== a && g >= 3 && b.rides <= a.rides && b.dep >= a.dep - tol && b.arr <= a.arr + tol; };
  const less = keep.filter((a) => !keep.some((b) => better(b, a)));
  if (less.length) keep = less;
  // #43 : pas d'aller-retour sur la même ligne (descendre d'un U3 pour reprendre le U3 dans l'autre sens)
  const allerRetour = (j) => { const r = j.legs.filter((x) => x.type === "ride").map((x) => net0.pats[x.pat].r); return r.some((x, i) => i && x === r[i - 1]); };
  if (net0) { const sans = keep.filter((j) => !allerRetour(j)); if (sans.length) keep = sans; }
  const sous = keep.filter((j) => walkMin(j) <= walkPref().max);
  if (sous.length) keep = sous; // s'il ne reste rien sous le plafond, on garde quand même une proposition
  keep.sort((a, b) => a.dep - b.dep || a.arr - b.arr);
  return keep;
}

function departures(net, pStop, day, t0, horizon = 120) {
  const rows = [];
  for (const q of net.P[pStop][3]) {
    const lst = net.qp[q];
    for (let x = 0; x < lst.length; x += 2) {
      const p = net.pats[lst[x]], i = lst[x + 1];
      if (i === p.nS - 1 || p.freq) continue; // #76 : SUB non planifiée, sans horaires de passage
      for (const off of [0, -1440]) {
        const dk = off === 0 ? day : day - 1;
        const [, DD] = arr(net, p, dk);
        for (let k = 0; k < p.nT; k++) {
          const tt = DD[k * p.nS + i] + off;
          if (tt >= t0 && tt <= t0 + horizon && net.svcOn(p.sv[k], dk)) rows.push({ t: tt, st: p.D[k * p.nS + i] + off, live: isLive(net, p, k, dk), pat: lst[x], k, i, off, q, na: !!(p.na && p.na.has(k + ":" + dk)) });
        }
      }
    }
  }
  rows.sort((a, b) => a.t - b.t);
  return rows;
}

// ---------- fin de service ----------
// Jour de service « en cours » à la minute t du jour calendaire `day` : avant 3 h, c'est encore celui de la veille.
const svcDayAt = (day, t) => (t < 180 ? day - 1 : day);

// Lignes et sens desservis à un arrêt (toutes destinations confondues), avec la destination la plus fréquente.
function stopLineDirs(net, pStop) {
  const g = new Map();
  for (const q of net.P[pStop][3]) {
    const lst = net.qp[q];
    for (let x = 0; x < lst.length; x += 2) {
      const p = net.pats[lst[x]], i = lst[x + 1];
      if (i === p.nS - 1) continue;
      const key = p.r + "|" + p.dir;
      if (!g.has(key)) g.set(key, { r: p.r, dir: p.dir, items: [], hs: new Map() });
      const G = g.get(key);
      G.items.push([lst[x], i]);
      G.hs.set(p.h, (G.hs.get(p.h) || 0) + p.nT);
    }
  }
  for (const G of g.values()) G.h = [...G.hs.entries()].sort((a, b) => b[1] - a[1])[0][0];
  return g;
}

// État du service d'une ligne/sens à un arrêt à la minute t du jour `day` (horaires théoriques).
// Rend { state: "run" | "gap" | "end" | "none", next, nextDay } ; next = minutes depuis minuit du jour `day`.
//  run : passage dans l'horizon ; gap : plus rien dans l'horizon mais encore des passages aujourd'hui ;
//  end : la ligne a circulé aujourd'hui et c'est fini ; none : aucune circulation aujourd'hui.
function lineDirService(net, items, day, t, horizon = 120) {
  const sd = svcDayAt(day, t);
  let next = Infinity, nextDk = -1, ranToday = false;
  for (const [pi, i] of items) {
    const p = net.pats[pi];
    for (let k = 0; k < p.nT; k++) {
      const st = p.D[k * p.nS + i];
      for (let dk = day - 1; dk <= day + 8; dk++) {
        if (!net.svcOn(p.sv[k], dk)) continue;
        if (dk === sd) ranToday = true;
        const abs = st + (dk - day) * 1440;
        if (abs >= t && abs < next) { next = abs; nextDk = dk; }
      }
    }
  }
  const nx = next === Infinity ? null : next;
  if (nx != null && nx - t <= horizon) return { state: "run", next: nx, nextDay: nextDk };
  if (nx != null && nextDk === sd) return { state: "gap", next: nx, nextDay: nextDk };
  return { state: ranToday ? "end" : "none", next: nx, nextDay: nextDk };
}

// Fenêtre de nuit du réseau : fin du dernier trajet du jour de service sd, premier départ du jour sd + 1.
const _netWin = new Map();
function netServiceWindow(net, sd) {
  if (_netWin.has(sd)) return _netWin.get(sd);
  let last = -1, first = Infinity;
  for (const p of net.pats) {
    for (let k = 0; k < p.nT; k++) {
      if (net.svcOn(p.sv[k], sd)) last = Math.max(last, p.A[k * p.nS + p.nS - 1]);
      if (net.svcOn(p.sv[k], sd + 1)) first = Math.min(first, p.D[k * p.nS]);
    }
  }
  const w = { last: last < 0 ? null : last, first: first === Infinity ? null : first };
  _netWin.set(sd, w);
  return w;
}
// Nuit (plus aucun bus ni tram en circulation) à la minute t du jour `day` ? Rend { sd, until } ou null.
// until = premier départ du lendemain, en minutes depuis minuit du jour `day`.
function networkNight(net, day, t) {
  for (const sd of [day - 1, day]) {
    if (sd < 0 || sd >= net.nd) continue;
    const w = netServiceWindow(net, sd);
    if (w.last == null) continue;
    const now = t + (day - sd) * 1440;             // minutes depuis minuit du jour de service sd
    const until = w.first == null ? Infinity : 1440 + w.first;
    if (now >= w.last && now < until) return { sd, until: until - (day - sd) * 1440 };
  }
  return null;
}

if (typeof module !== "undefined") module.exports = { makeNet, devApply, devArrows, raptor, planDepart, planArrive, departures, firstTrip, applyRT, arr, isLive, stopLineDirs, lineDirService, networkNight, netServiceWindow, svcDayAt };
