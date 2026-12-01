// Service d'alertes de l'appli Horaires Grand Reims (#20) : Cloudflare Worker + base D1.
// Le téléphone fait les calculs (dernier bus, bus habituel, suivi) et confie au service ce qu'il faut envoyer et quand ;
// le service garde ces envois, relit le temps réel des bus habituels et relève l'info trafic toutes les 5 min.
// Notifications « web push » chiffrées (RFC 8291) et signées (VAPID, RFC 8292) avec WebCrypto, sans bibliothèque.

const RT_URL = "https://proxy.transport.data.gouv.fr/resource/fluo-citura-reims-gtfs-rt";
const TRAFIC_URL = "https://www.grandreims-mobilites.fr/fr/1JA-Info-trafic.html";
const CONTACT = "https://github.com/mfggwwggff-debug/mfggwwggff-HorairesBUS";
const ALIAS = { CITYBUS: "C", TRAM: "T1,T2", T: "T1,T2", A: "T1", B: "T2" };
const MAX_SENDS = 15; // par passage (limites de l'offre gratuite : 50 requêtes sortantes, 10 ms de calcul)

// ---------- outils ----------
const enc = new TextEncoder(), dec = new TextDecoder();
const b64u = (u8) => { let s = ""; for (const b of u8) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const unb64u = (s) => { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); };
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
async function hmac(key, data) { const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); return new Uint8Array(await crypto.subtle.sign("HMAC", k, data)); }
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const json = (o, st = 200, h = {}) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json", ...h } });

// ---------- chiffrement aes128gcm (RFC 8291) ----------
// asKeys / salt : seulement pour les essais (vecteur de la RFC) ; sinon tirés au hasard.
export async function encryptPush(plain, p256dh, auth, asKeys, salt) {
  const ua = unb64u(p256dh), secret = unb64u(auth);
  const as = asKeys || await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", ua, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const prkKey = await hmac(secret, ecdh);
  const ikm = await hmac(prkKey, cat(enc.encode("WebPush: info\0"), ua, asPub, new Uint8Array([1])));
  salt = salt || rand(16);
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(enc.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, cat(enc.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);
  const k = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, k, cat(enc.encode(plain), new Uint8Array([2]))));
  const hdr = new Uint8Array(21); hdr.set(salt, 0); new DataView(hdr.buffer).setUint32(16, 4096); hdr[20] = asPub.length;
  return cat(hdr, asPub, ct);
}

// ---------- clés VAPID : créées au premier besoin, gardées dans la base ----------
let VAPID = null; const JWTS = new Map();
async function vapid(env) {
  if (VAPID) return VAPID;
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'vapid'").first();
  let jwk, pub;
  if (row) ({ jwk, pub } = JSON.parse(row.v));
  else {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    pub = b64u(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)));
    await env.DB.prepare("INSERT OR IGNORE INTO kv (k, v) VALUES ('vapid', ?)").bind(JSON.stringify({ jwk, pub })).run();
    const again = await env.DB.prepare("SELECT v FROM kv WHERE k = 'vapid'").first(); ({ jwk, pub } = JSON.parse(again.v));
  }
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  return (VAPID = { key, pub });
}
async function vapidHeader(env, endpoint) {
  const v = await vapid(env), aud = new URL(endpoint).origin, now = Math.floor(Date.now() / 1000);
  const c = JWTS.get(aud); if (c && c.exp - now > 3600) return c.h;
  const exp = now + 12 * 3600;
  const unsigned = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" }))) + "." + b64u(enc.encode(JSON.stringify({ aud, exp, sub: CONTACT })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, v.key, enc.encode(unsigned)));
  const h = `vapid t=${unsigned}.${b64u(sig)}, k=${v.pub}`;
  JWTS.set(aud, { exp, h }); return h;
}

// Envoie une notification. Rend { ok, dead, status } : ok = Apple / Google a pris le message,
// dead = abonnement mort (à effacer). « Pris » ne veut pas dire « reçu » : la réception est signalée
// par sw.js (#40, adresse /recu).
async function sendPush(env, sub, msg, topic) {
  const body = await encryptPush(JSON.stringify(msg), sub.p256dh, sub.auth);
  const headers = { "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "900", Urgency: "high", Authorization: await vapidHeader(env, sub.endpoint) };
  if (topic) headers.Topic = topic.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  const r = await fetch(sub.endpoint, { method: "POST", headers, body });
  const dead = r.status === 404 || r.status === 410;
  return { ok: r.status >= 200 && r.status < 300, dead, status: r.status };
}

// ---------- #40 : journal des envois et jeton de réception ----------
// Chaque notification part avec son numéro d'envoi, l'identifiant du téléphone et un jeton signé ;
// sw.js les renvoie à /recu (affichée) puis à /vu (touchée). Le jeton évite qu'on gonfle les compteurs.
let RSEC = null;
async function rsec(env) {
  if (RSEC) return RSEC;
  let row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'rsec'").first();
  if (!row) { await env.DB.prepare("INSERT OR IGNORE INTO kv (k, v) VALUES ('rsec', ?)").bind(b64u(rand(24))).run(); row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'rsec'").first(); }
  return (RSEC = unb64u(row.v));
}
const rtok = async (env, n, sub) => b64u(await hmac(await rsec(env), enc.encode(n + "|" + sub))).slice(0, 16);
async function newEnvoi(env, kind, m, cible, nsub) {
  const r = await env.DB.prepare("INSERT INTO envois (at, kind, title, body, cible, nsub, ok, fail) VALUES (?, ?, ?, ?, ?, ?, 0, 0)")
    .bind(Date.now(), kind, clip(m.title, 80), clip(m.body, 240), clip(cible, 40), nsub || 1).run();
  return r.meta.last_row_id;
}
const bumpStmt = (env, id, ok, fail) => env.DB.prepare("UPDATE envois SET ok = ok + ?, fail = fail + ? WHERE id = ?").bind(ok, fail, id);
// Envoie en ajoutant de quoi signaler la réception.
async function deliver(env, sub, m, envoi, topic) {
  return sendPush(env, sub, Object.assign({}, m, { n: envoi, i: sub.id, k: await rtok(env, envoi, sub.id) }), topic);
}

// ---------- heure de Paris ----------
const fmtParis = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const parisMin = (ms) => { const [h, m] = fmtParis.format(new Date(ms)).split(":").map(Number); return h * 60 + m; };
const hm2min = (s) => { const [h, m] = String(s || "0:0").split(":").map(Number); return h * 60 + m; };
// Fin des heures calmes (epoch ms) si on est dedans, sinon 0.
function quietUntil(prefs, now) {
  if (!prefs.quiet) return 0;
  const a = hm2min(prefs.qFrom || "22:30"), b = hm2min(prefs.qTo || "06:30"), m = parisMin(now);
  const inQ = a <= b ? m >= a && m < b : m >= a || m < b;
  if (!inQ) return 0;
  const left = (b - m + 1440) % 1440;
  return now + left * 60000;
}

// ---------- temps réel : retard d'une course à un arrêt ----------
function pb(buf) {
  let p = 0;
  const varint = () => { let r = 0, m = 1, b, n = 0; const st = p; do { b = buf[p++]; r += (b & 127) * m; m *= 128; n++; } while (b & 128);
    if (n < 8) return r; let big = 0n, sh = 0n; for (let i = st; i < p; i++) { big |= BigInt(buf[i] & 127) << sh; sh += 7n; } return Number(BigInt.asIntN(64, big)); };
  return { end: () => p >= buf.length, tag: () => { const t = varint(); return [Math.floor(t / 8), t & 7]; }, varint,
    bytes: () => { const n = varint(); const s = buf.subarray(p, p + n); p += n; return s; },
    skip: (w) => { if (w === 0) varint(); else if (w === 1) p += 8; else if (w === 2) { const n = varint(); p += n; } else if (w === 5) p += 4; else throw new Error("wire " + w); } };
}
function msg(buf, f) { const r = pb(buf), o = {}; while (!r.end()) { const [k, w] = r.tag(); if (f[k]) f[k](r, o, w); else r.skip(w); } return o; }
const strF = (name) => (r, o) => { o[name] = dec.decode(r.bytes()); };
const intF = (name) => (r, o) => { o[name] = r.varint(); };
const EV = { 1: intF("delay"), 2: intF("time") };
const STU = { 1: intF("seq"), 2: (r, o) => { o.arr = msg(r.bytes(), EV); }, 3: (r, o) => { o.dep = msg(r.bytes(), EV); }, 4: strF("stop_id") };
// Relit le flux et rend Map(trip_id → liste des mises à jour d'arrêt), seulement pour les courses demandées.
export function rtTrips(u8, wanted) {
  const out = new Map(), feed = pb(u8);
  while (!feed.end()) {
    const [f, w] = feed.tag();
    if (f !== 2) { feed.skip(w); continue; }
    const ent = pb(feed.bytes());
    while (!ent.end()) {
      const [g, w2] = ent.tag();
      if (g !== 3) { ent.skip(w2); continue; }
      const tu = ent.bytes(), r = pb(tu); let id = null; const stus = [];
      while (!r.end()) {
        const [h, w3] = r.tag();
        if (h === 1) { const td = msg(r.bytes(), { 1: strF("trip_id") }); id = td.trip_id; if (!wanted.has(id)) break; }
        else if (h === 2) stus.push(r.bytes());
        else r.skip(w3);
      }
      if (id && wanted.has(id)) out.set(id, stus.map((b) => msg(b, STU)));
    }
  }
  return out;
}
// Heure de passage estimée (epoch s) à l'arrêt i de la course : ids = stop_id des arrêts 0..i, sched = départs théoriques (epoch s).
export function etaAt(stus, ids, sched) {
  const i = ids.length - 1; let best = -1, t = null;
  for (const s of stus || []) {
    let j = s.stop_id ? ids.indexOf(s.stop_id) : -1;
    if (j < 0 && s.seq) j = s.seq - 1;
    if (j < 0 || j > i || j < best) continue;
    const e = (j === i ? (s.arr || s.dep) : (s.dep || s.arr)) || null; if (!e) continue;
    const v = e.time || (e.delay !== undefined ? sched[j] + e.delay : null); if (v == null) continue;
    best = j; t = j === i ? v : sched[i] + (v - sched[j]);
  }
  return best < 0 ? { eta: sched[i], live: false } : { eta: t, live: true, delay: Math.round((t - sched[i]) / 60) };
}

// ---------- info trafic ----------
const textOf = (s) => s.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "").replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/&#0?39;|&apos;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&([a-z]+);/gi, (x, n) => ENT[n] || x).replace(/\s+/g, " ").trim();
async function sha1hex(s) { const h = new Uint8Array(await crypto.subtle.digest("SHA-1", enc.encode(s))); return [...h].map((b) => b.toString(16).padStart(2, "0")).join(""); }
const ENT = { eacute: "é", egrave: "è", ecirc: "ê", euml: "ë", agrave: "à", acirc: "â", ccedil: "ç", icirc: "î", iuml: "ï", ocirc: "ô", ucirc: "û", ugrave: "ù", uuml: "ü", Eacute: "É", Agrave: "À", laquo: "«", raquo: "»", hellip: "…", rsquo: "’", lsquo: "‘", ndash: "–", mdash: "—", oelig: "œ", deg: "°", euro: "€" };
// Mêmes identifiants que build/infotrafic.py (sha1 de « titre|période », 10 caractères).
export async function parseTrafic(page) {
  const items = [];
  for (const m of page.matchAll(/<details[^>]*data-lines="([^"]*)"[^>]*>([\s\S]*?)<\/details>/gi)) {
    const inner = m[2], sm = /<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(inner); if (!sm) continue;
    const title = textOf(sm[1].split(/<div/i)[0]);
    const h2 = /<h2[^>]*>([\s\S]*?)<\/h2>/i.exec(inner.slice(sm.index + sm[0].length));
    const period = h2 ? textOf(h2[1]) : "";
    const lines = [];
    for (let tok of m[1].split(",")) { tok = tok.trim().toUpperCase(); if (!tok) continue; for (const t of (ALIAS[tok] || tok).split(",")) if (!lines.includes(t)) lines.push(t); }
    items.push({ id: (await sha1hex(title + "|" + period)).slice(0, 10), t: title, lines });
  }
  return items;
}

// ---------- base ----------
async function authSub(env, b) {
  if (!b || !b.id || !b.key) return null;
  return env.DB.prepare("SELECT * FROM subs WHERE id = ? AND key = ?").bind(b.id, b.key).first();
}
async function dropSub(env, id) {
  await env.DB.batch([env.DB.prepare("DELETE FROM jobs WHERE sub = ?").bind(id), env.DB.prepare("DELETE FROM habits WHERE sub = ?").bind(id), env.DB.prepare("DELETE FROM subs WHERE id = ?").bind(id)]);
}
const clip = (s, n) => String(s == null ? "" : s).slice(0, n);
const cleanMsg = (j) => ({ title: clip(j.title, 80), body: clip(j.body, 240), url: clip(j.url || "./", 200), tag: clip(j.tag || "", 40) });

// ---------- #46 : santé du temps réel ----------
const REF_URL = "https://raw.githubusercontent.com/mfggwwggff-debug/mfggwwggff-HorairesBUS/main/rt-ref.json";
let REF = null; // { at, d0, nd, S, codes: [[num, suf, sv]] } gardé dans l'isolat 30 min
// trip_id de toutes les mises à jour de course du flux
export function rtIds(u8) {
  const out = [], feed = pb(u8);
  while (!feed.end()) {
    const [f, w] = feed.tag();
    if (f !== 2) { feed.skip(w); continue; }
    const ent = pb(feed.bytes()); let tu = null, del = false;
    while (!ent.end()) { const [g, w2] = ent.tag(); if (g === 3) tu = ent.bytes(); else if (g === 2) del = !!ent.varint(); else ent.skip(w2); }
    if (!tu || del) continue;
    const r = pb(tu);
    while (!r.end()) { const [h, w3] = r.tag(); if (h === 1) { const td = msg(r.bytes(), { 1: strF("trip_id") }); if (td.trip_id) out.push(td.trip_id); break; } r.skip(w3); }
  }
  return out;
}
export function prepRef(j, now) {
  const codes = [];
  j.t.forEach((row, sv) => { if (row) for (const c of row.split(" ")) { const [num, s] = c.split("."); codes.push([num, j.suf[+s], sv]); } });
  return { at: now, v: j.v, d0: j.d0, nd: j.nd, S: j.S, codes, w: j.w || null };
}
// 19 nov. : des courses devraient-elles rouler maintenant ? (plages de rt-ref.json, tranches de 5 min sur 30 h)
export function rtEnService(ref, now) {
  if (!ref || !ref.w) return null;
  const iso = parisIso(now), y = +ref.d0.slice(0, 4), m = +ref.d0.slice(4, 6) - 1, d = +ref.d0.slice(6, 8);
  const k = Math.round((Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) - Date.UTC(y, m, d)) / 864e5);
  const hm = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(now)).split(":");
  const s = Math.floor((+hm[0] * 60 + +hm[1]) / 5);
  const on = (sv, kk) => kk >= 0 && kk < ref.nd && ref.S[sv].charCodeAt(kk) === 49;
  return ref.w.some((row, sv) => (on(sv, k) && row.charCodeAt(s) === 49) || (on(sv, k - 1) && s + 288 < 360 && row.charCodeAt(s + 288) === 49));
}
const parisIso = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
// Compte les courses du flux qui correspondent aux horaires : identifiant complet, ou numéro seul (repli de l'appli)
export function rtMatch(ids, ref, now) {
  const iso = parisIso(now), y = +ref.d0.slice(0, 4), m = +ref.d0.slice(4, 6) - 1, d = +ref.d0.slice(6, 8);
  const k = Math.round((Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) - Date.UTC(y, m, d)) / 864e5);
  const on = (sv, kk) => kk >= 0 && kk < ref.nd && ref.S[sv].charCodeAt(kk) === 49;
  const full = new Set(), nums = new Set();
  for (const [num, suf, sv] of ref.codes) if (on(sv, k) || on(sv, k - 1)) { full.add(num ? num + "-" + suf : suf); if (num) nums.add(num); }
  let exact = 0, matched = 0;
  for (const id of ids) { if (full.has(id)) { exact++; matched++; } else if (nums.has(String(id).split("-")[0])) matched++; }
  return { total: ids.length, exact, matched, horsPeriode: k < 0 || k >= ref.nd };
}
async function rtSante(env, now) {
  const kv = async (k) => { const r = await env.DB.prepare("SELECT v FROM kv WHERE k = ?").bind(k).first(); return r ? r.v : null; };
  const old = JSON.parse((await kv("rtEtat")) || "{}");
  const e = { at: now, statut: "injoignable", total: 0, exact: 0, matched: 0 };
  let ids = null;
  try { const r = await fetch(RT_URL, { cf: { cacheTtl: 20 } }); if (r.ok) ids = rtIds(new Uint8Array(await r.arrayBuffer())); else e.http = r.status; } catch (x) {}
  try {
    if (!REF || now - REF.at > 30 * 60000) { const r = await fetch(REF_URL + "?t=" + Math.floor(now / 6e5)); if (r.ok) REF = prepRef(await r.json(), now); }
  } catch (x) {}
  if (ids) {
    if (!REF) e.statut = "sans-horaires";
    else {
      Object.assign(e, rtMatch(ids, REF, now)); e.v = REF.v;
      e.statut = !e.total ? "vide" : !e.matched ? "panne" : e.exact < e.matched ? "repli" : "ok";
    }
  }
  // 19 nov. : un flux vide ou injoignable pendant que des bus roulent est aussi une panne (avant : seule une
  // liste de courses non reconnues alertait, et un flux vide en pleine soirée passait pour la nuit)
  e.service = rtEnService(REF, now);
  if (e.statut === "vide" && e.service) e.statut = "coupe";
  const grave = (x) => x.statut === "panne" || x.statut === "coupe" || (x.statut === "injoignable" && x.service);
  e.cle = grave(e) ? "grave" : e.statut;
  // en panne depuis quand (deux relevés de suite, soit 10 min, avant d'alerter)
  e.depuis = e.cle === (old.cle || old.statut) ? (old.depuis || now) : now;
  e.alerte = old.alerte || 0;
  const cible = await kv("rtAlerteSub");
  const st = [];
  if (cible) {
    const sub = await env.DB.prepare("SELECT * FROM subs WHERE id = ?").bind(cible).first();
    let m = null;
    if (e.cle === "grave" && !e.alerte && now - e.depuis >= 9 * 60000) {
      const body = e.statut === "panne" ? `Aucune des ${e.total} courses du flux ne correspond aux horaires de l'appli.`
        : e.statut === "coupe" ? "Le flux ne contient plus aucune course alors que des bus circulent."
        : "Le flux temps réel ne répond plus alors que des bus circulent.";
      m = { title: "Temps réel en panne", body, url: "./", tag: "rt" };
      e.alerte = now;
    } else if (e.alerte && (e.statut === "ok" || e.statut === "repli")) {
      m = { title: "Temps réel rétabli", body: `${e.matched} courses suivies sur ${e.total}.`, url: "./", tag: "rt" };
      e.alerte = 0;
    }
    if (m && sub) {
      const n = await newEnvoi(env, "rt", m, cible, 1);
      try { const r = await deliver(env, sub, m, n, "rt"); st.push(bumpStmt(env, n, r.ok ? 1 : 0, r.ok ? 0 : 1)); } catch (x) { st.push(bumpStmt(env, n, 0, 1)); }
    }
  }
  st.push(env.DB.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('rtEtat', ?)").bind(JSON.stringify(e)));
  await env.DB.batch(st);
}

// ---------- #53 : infos trafic ajoutées à la main ----------
// Même forme que les infos relevées sur le site (info-trafic.json) : l'appli les traite pareil, sans mention à part.
const NIV = { info: [0, "aucune", "info", false], deviation: [1, "deviation", "perturbation", true], genant: [2, "genant", "perturbation", true], bloquant: [3, "bloquant", "perturbation", true] };
const parisDay = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
const parisTxt = (ms) => new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }).format(new Date(ms)).replace(":", " h ").replace(/ h 00$/, " h");
function infoItem(x) {
  const n = NIV[x.niv] || NIV.genant, lines = (x.lines || "").split(" ").filter(Boolean);
  const hh = (ms) => parisTxt(ms).replace(/^.* à /, ""), jour = (ms) => parisTxt(ms).replace(/ à .*$/, "");
  const per = parisDay(x.debut) === parisDay(x.fin) ? `${jour(x.debut).replace(/^./, (c) => c.toUpperCase())}, de ${hh(x.debut)} à ${hh(x.fin)}` : `Du ${parisTxt(x.debut)} au ${parisTxt(x.fin)}`;
  return { id: "m" + x.id, t: x.t, lines, p: per, start: parisDay(x.debut), end: parisDay(x.fin), from: x.debut, until: x.fin,
    rt: !!x.rt, sec: x.rt ? "temps réel" : "par ligne", since: parisDay(x.cree),
    c: { effets: [], grav: n[1], niv: n[0], pastille: n[3], nat: n[2], cond: false, portee: lines.length > 1 ? "lignes" : lines.length ? "ligne" : "reseau", sur: true },
    b: (x.txt || "").split(/\n+/).filter((l) => l.trim()).map((l) => ({ l: "", r: [[l.trim(), 0]] })) };
}

// ---------- #40 : outil d'envoi (page admin/) ----------
const KIND_MAX = 40;         // envois immédiats par requête (offre gratuite : 50 requêtes sortantes)
const ADM = new Map();       // essais ratés par adresse (mémoire de l'isolat)
const eq = (a, b) => { // comparaison à temps constant
  let d = a.length === b.length ? 0 : 1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
};
// #74 : correction d'une déviation (admin/) → telle que lue par l'appli
function devRow(x) { let d = {}; try { d = JSON.parse(x.data || "{}"); } catch {} return { id: x.id, maj: x.maj, ...d }; }

async function admin(req, env, b, now) {
  const want = String(env.ADMIN_KEY || "");
  if (!want) return json({ error: "Aucune clé d'accès n'est réglée sur le service (secret ADMIN_KEY)." }, 503);
  const ip = req.headers.get("CF-Connecting-IP") || "?";
  const f = ADM.get(ip);
  if (f && f.n >= 5 && now - f.at < 3600e3) return json({ error: "Trop d'essais ratés : réessayez dans une heure." }, 429);
  if (!eq(String(b.key || ""), want)) {
    ADM.set(ip, { n: (f && now - f.at < 3600e3 ? f.n : 0) + 1, at: now });
    await new Promise((r) => setTimeout(r, 700));
    return json({ error: "Clé refusée." }, 401);
  }
  ADM.delete(ip);
  const op = String(b.op || "");

  if (op === "etat") {
    const [subs, jobs, habits, tr] = await Promise.all([
      env.DB.prepare("SELECT id, created, seen, prefs FROM subs ORDER BY created DESC LIMIT 200").all(),
      env.DB.prepare("SELECT COUNT(*) n FROM jobs").first(),
      env.DB.prepare("SELECT COUNT(*) n FROM habits WHERE at > ?").bind(now).first(),
      env.DB.prepare("SELECT v FROM kv WHERE k = 'trAt'").first(),
    ]);
    const kv = async (k) => { const r = await env.DB.prepare("SELECT v FROM kv WHERE k = ?").bind(k).first(); return r ? r.v : null; };
    const rt = JSON.parse((await kv("rtEtat")) || "null"), rtSub = await kv("rtAlerteSub");
    const phones = (subs.results || []).map((s) => {
      const p = JSON.parse(s.prefs || "{}");
      return { id: s.id, created: s.created, seen: s.seen, lines: (p.lines || []).length, hab: (p.hab || []).length, trafic: !!p.trafic, quiet: !!p.quiet };
    });
    return json({ ok: true, phones, jobs: jobs.n, habits: habits.n, traficAt: tr ? +tr.v : 0, rt, rtSub, now });
  }

  // #74 : déviations hors GTFS corrigées à la main (tracé, arrêts provisoires, temps) ou masquées
  if (op === "devs") return json({ ok: true, devs: ((await env.DB.prepare("SELECT * FROM devs_main ORDER BY maj DESC LIMIT 300").all()).results || []).map(devRow) });
  if (op === "devSave") {
    const id = clip(b.id, 160), d = b.dev || {};
    if (!id) return json({ error: "Déviation inconnue." }, 400);
    const pt = (p) => Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === "number" && isFinite(v)) ? [Math.round(p[0] * 1e5) / 1e5, Math.round(p[1] * 1e5) / 1e5] : null;
    const out = { st: ["ok", "main", "off", "new"].includes(d.st) ? d.st : "ok" };
    // début / fin de la déviation et arrêts non desservis (choisis dans admin/)
    if ("a" in d) out.a = d.a == null ? null : clip(d.a, 60);
    if ("b" in d) out.b = d.b == null ? null : clip(d.b, 60);
    if (Array.isArray(d.skip)) out.skip = d.skip.slice(0, 40).map((x) => ({ n: clip(x.n, 60), rep: clip(x.rep, 60) || null })).filter((x) => x.n);
    // déviation créée dans un sens que l'info ne cite pas : tout ce qu'il faut pour l'appli
    if (out.st === "new") {
      out.info = clip(d.info, 40); out.t = clip(d.t, 120); out.r = clip(d.r, 10); out.dir = d.dir === 1 ? 1 : 0; out.h = clip(d.h, 60);
      out.days = (Array.isArray(d.days) ? d.days : []).slice(0, 120).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x));
      out.from = Number.isFinite(d.from) ? d.from : null; out.to = Number.isFinite(d.to) ? d.to : null;
    }
    if (out.st === "off") out.off = true;
    if (Array.isArray(d.path)) { const p = d.path.map(pt).filter(Boolean).slice(0, 3000); if (p.length > 1) out.path = p; }
    if (Array.isArray(d.prov)) out.prov = d.prov.slice(0, 40).map((v) => ({ n: clip(v.n, 60) || "Arrêt provisoire", lat: +v.lat, lon: +v.lon, a: clip(v.a, 120) || undefined, pole: clip(v.pole, 60) || undefined, sid: clip(v.sid, 40) || undefined, keep: v.keep ? true : undefined })).filter((v) => isFinite(v.lat) && isFinite(v.lon));
    if (Array.isArray(d.legs)) out.legs = d.legs.slice(0, 41).map((x) => Math.max(0, Math.min(120, +x || 0)));
    const data = JSON.stringify(out);
    if (data.length > 150000) return json({ error: "Tracé trop long." }, 400);
    await env.DB.prepare("INSERT INTO devs_main (id, data, maj) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, maj = excluded.maj").bind(id, data, now).run();
    return json({ ok: true });
  }
  if (op === "devDel") { await env.DB.prepare("DELETE FROM devs_main WHERE id = ?").bind(clip(b.id, 160)).run(); return json({ ok: true }); }

  // #53 : infos ajoutées à la main
  if (op === "infos") return json({ ok: true, infos: ((await env.DB.prepare("SELECT * FROM infos_main ORDER BY fin < ?, debut DESC LIMIT 100").bind(now).all()).results || []) });
  if (op === "infoSave") {
    const i = b.info || {}, t = clip(i.t, 120), debut = Math.round(+i.debut) || now, fin = Math.round(+i.fin) || 0;
    if (!t) return json({ error: "Il faut un titre." }, 400);
    if (!(fin > debut)) return json({ error: "La fin doit être après le début." }, 400);
    if (!NIV[i.niv]) return json({ error: "Gravité inconnue." }, 400);
    const lines = (Array.isArray(i.lines) ? i.lines : []).map((l) => clip(l, 8)).filter(Boolean).slice(0, 30).join(" ");
    let id = Math.round(+i.id) || 0;
    if (id) await env.DB.prepare("UPDATE infos_main SET t = ?, txt = ?, lines = ?, niv = ?, rt = ?, debut = ?, fin = ?, maj = ? WHERE id = ?").bind(t, clip(i.txt, 1500), lines, i.niv, i.rt ? 1 : 0, debut, fin, now, id).run();
    else { const r = await env.DB.prepare("INSERT INTO infos_main (t, txt, lines, niv, rt, debut, fin, cree, maj) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(t, clip(i.txt, 1500), lines, i.niv, i.rt ? 1 : 0, debut, fin, now, now).run(); id = r.meta.last_row_id; }
    // prévenir les abonnés « perturbation sur mes lignes », comme pour une info du site (nouvelle info seulement)
    let prev = 0;
    if (b.prevenir && !i.id && i.niv !== "info") {
      const ls = lines.split(" ").filter(Boolean), item = infoItem({ id, t, lines, niv: i.niv, debut, fin, cree: now, txt: "" });
      const subs = (await env.DB.prepare("SELECT id, prefs FROM subs").all()).results || [], st = [];
      for (const s2 of subs) {
        const p = JSON.parse(s2.prefs || "{}"); if (!p.trafic) continue;
        if (!(p.scope === "all" || !ls.length || ls.some((l) => (p.lines || []).includes(l)))) continue;
        const m = { title: "Info trafic" + (ls.length ? " · " + ls.slice(0, 4).join(", ") : " · tout le réseau"), body: t, url: "./?o=tr:" + item.id + "#trafic", tag: "tr" };
        st.push(env.DB.prepare("INSERT INTO jobs (sub, kind, at, msg) VALUES (?, 'trafic', ?, ?)").bind(s2.id, Math.max(debut, quietUntil(p, now) || now), JSON.stringify(m))); prev++;
      }
      if (st.length) await env.DB.batch(st);
    }
    return json({ ok: true, id, prevenus: prev });
  }
  if (op === "infoFin") { await env.DB.prepare("UPDATE infos_main SET fin = ?, maj = ? WHERE id = ? AND fin > ?").bind(now, now, Math.round(+b.id) || 0, now).run(); return json({ ok: true }); }
  if (op === "infoDel") { await env.DB.prepare("DELETE FROM infos_main WHERE id = ?").bind(Math.round(+b.id) || 0).run(); return json({ ok: true }); }
  // #53 : pop-ups à l'ouverture (une fois par téléphone, entre deux dates ; modifier le texte la remontre)
  if (op === "popups") return json({ ok: true, popups: ((await env.DB.prepare("SELECT * FROM popups ORDER BY fin < ?, debut DESC LIMIT 100").bind(now).all()).results || []) });
  if (op === "popupSave") {
    const i = b.popup || {}, t = clip(i.t, 80), debut = Math.round(+i.debut) || now, fin = Math.round(+i.fin) || 0;
    if (!t) return json({ error: "Il faut un titre." }, 400);
    if (!(fin > debut)) return json({ error: "La fin doit être après le début." }, 400);
    const lien = clip(i.lien, 200); if (lien && !/^(\.\/|#)/.test(lien)) return json({ error: "Le bouton ne peut ouvrir qu'une page de l'appli." }, 400);
    let id = Math.round(+i.id) || 0;
    if (id) await env.DB.prepare("UPDATE popups SET t = ?, txt = ?, btn = ?, lien = ?, debut = ?, fin = ?, maj = ? WHERE id = ?").bind(t, clip(i.txt, 600), clip(i.btn, 40), lien, debut, fin, now, id).run();
    else { const r = await env.DB.prepare("INSERT INTO popups (t, txt, btn, lien, debut, fin, cree, maj) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(t, clip(i.txt, 600), clip(i.btn, 40), lien, debut, fin, now, now).run(); id = r.meta.last_row_id; }
    return json({ ok: true, id });
  }
  if (op === "popupFin") { await env.DB.prepare("UPDATE popups SET fin = ? WHERE id = ? AND fin > ?").bind(now, Math.round(+b.id) || 0, now).run(); return json({ ok: true }); }
  if (op === "popupDel") { await env.DB.prepare("DELETE FROM popups WHERE id = ?").bind(Math.round(+b.id) || 0).run(); return json({ ok: true }); }
  if (op === "erreurs") { // #45
    const { results } = await env.DB.prepare("SELECT * FROM erreurs ORDER BY last DESC LIMIT 100").all();
    return json({ ok: true, erreurs: results.map((e) => Object.assign(e, { tels: e.tels ? e.tels.split(" ").length : 0 })) });
  }
  if (op === "erreurOk") { // #45 : erreur réglée (ou toutes)
    if (b.sig) await env.DB.prepare("DELETE FROM erreurs WHERE sig = ?").bind(clip(b.sig, 400)).run();
    else if (b.tout) await env.DB.prepare("DELETE FROM erreurs").run();
    return json({ ok: true });
  }
  if (op === "rtAlerte") { // #46 : le téléphone qui reçoit l'alerte de panne du temps réel (un seul)
    const id = b.sub ? clip(b.sub, 24) : "";
    if (id && !(await env.DB.prepare("SELECT id FROM subs WHERE id = ?").bind(id).first())) return json({ error: "Ce téléphone n'est pas abonné aux alertes." }, 400);
    await env.DB.prepare(id ? "INSERT OR REPLACE INTO kv (k, v) VALUES ('rtAlerteSub', ?)" : "DELETE FROM kv WHERE k = 'rtAlerteSub' AND ? = ''").bind(id).run();
    return json({ ok: true, rtSub: id || null });
  }

  if (op === "envoyer") {
    const title = clip(b.titre, 60).trim(), body = clip(b.corps, 150).trim();
    if (!title) return json({ error: "Il faut au moins un titre." }, 400);
    let url = clip(b.url || "./", 120).trim() || "./";
    if (!/^(\.\/|#)/.test(url)) return json({ error: "Le lien doit rester dans l'appli (./… ou #…)." }, 400);
    const one = b.sub ? clip(b.sub, 24) : null;
    const subs = (one
      ? await env.DB.prepare("SELECT * FROM subs WHERE id = ?").bind(one).all()
      : await env.DB.prepare("SELECT * FROM subs ORDER BY created").all()).results || [];
    if (!subs.length) return json({ error: one ? "Ce téléphone n'est plus abonné." : "Aucun téléphone n'est abonné aux alertes." }, 400);
    const envoi = await newEnvoi(env, "msg", { title, body }, one || "tous", subs.length);
    const m = { title, body, url, tag: "msg" + envoi };
    let ok = 0, fail = 0, plus = 0, imm = 0;
    const st = [], dead = [];
    for (const s of subs) {
      const p = JSON.parse(s.prefs || "{}");
      const at = b.urgent ? 0 : quietUntil(p, now);
      if (at || imm >= KIND_MAX) {
        // heures calmes, ou file d'attente si beaucoup de téléphones : repris par le déclencheur
        st.push(env.DB.prepare("INSERT INTO jobs (sub, kind, at, msg) VALUES (?, 'msg', ?, ?)").bind(s.id, at || now, JSON.stringify(Object.assign({ n: envoi }, m))));
        plus++; continue;
      }
      imm++;
      try {
        const r = await deliver(env, s, m, envoi, "m" + envoi);
        if (r.ok) ok++; else { fail++; if (r.dead) dead.push(s.id); }
      } catch (e) { fail++; }
    }
    if (ok || fail) st.push(bumpStmt(env, envoi, ok, fail));
    if (st.length) await env.DB.batch(st);
    for (const id of dead) await dropSub(env, id);
    return json({ ok: true, n: envoi, total: subs.length, envoyes: ok, echecs: fail, differes: plus });
  }

  if (op === "envois") {
    const r = await env.DB.prepare(`SELECT e.id, e.at, e.kind, e.title, e.body, e.cible, e.nsub, e.ok, e.fail,
      (SELECT COUNT(*) FROM recus r WHERE r.envoi = e.id) recus,
      (SELECT COUNT(*) FROM recus r WHERE r.envoi = e.id AND r.vu IS NOT NULL) vus
      FROM envois e ORDER BY e.id DESC LIMIT ?`).bind(Math.min(60, Math.max(1, +b.limit || 30))).all();
    return json({ ok: true, envois: r.results || [] });
  }

  if (op === "detail") {
    const n = Math.round(+b.n) || 0;
    const r = await env.DB.prepare("SELECT sub, at, vu FROM recus WHERE envoi = ? ORDER BY at LIMIT 100").bind(n).all();
    return json({ ok: true, recus: r.results || [] });
  }

  if (op === "stats") {
    const since = now - 7 * 864e5;
    const [a, c] = await Promise.all([
      env.DB.prepare("SELECT kind, COUNT(*) envois, SUM(ok) ok, SUM(fail) fail FROM envois WHERE at > ? GROUP BY kind").bind(since).all(),
      env.DB.prepare("SELECT e.kind kind, COUNT(r.sub) recus, SUM(CASE WHEN r.vu IS NOT NULL THEN 1 ELSE 0 END) vus FROM envois e JOIN recus r ON r.envoi = e.id WHERE e.at > ? GROUP BY e.kind").bind(since).all(),
    ]);
    const by = {};
    for (const x of a.results || []) by[x.kind] = { kind: x.kind, envois: x.envois, ok: x.ok || 0, fail: x.fail || 0, recus: 0, vus: 0 };
    for (const x of c.results || []) if (by[x.kind]) { by[x.kind].recus = x.recus || 0; by[x.kind].vus = x.vus || 0; }
    return json({ ok: true, stats: Object.values(by), since });
  }

  return json({ error: "Opération inconnue." }, 400);
}

// ---------- #76 : prochains passages du site officiel ----------
// GET /pp?ids=741,1201 (numéros d'arrêts du site, 12 au plus) → { at, st: { "741": { maj, rows: [{ l, h, t: [{ m, rt }] }] } } }
// Page « Horaires » du site lue côté serveur (le site ne permet pas d'être lu directement depuis l'appli),
// mise en cache 30 s par arrêt. m : minutes avant le passage (0 = à l'approche), ou null avec hm « 15:42 ».
const PP_URL = "https://www.grandreims-mobilites.fr/fr/QZ3-HORAIRES.html?inputStopSearchId=";
export function ppParse(html) {
  const unent = (x) => x.replace(/&#0?39;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
  const a = html.indexOf("Prochains passages"); if (a < 0) return null;
  const end = html.indexOf("Mis à jour le", a), part = html.slice(a, end > 0 ? end + 60 : a + 60000);
  const maj = (part.match(/Mis à jour le ([\d/]+ à [\d:]+)/) || [])[1] || null;
  const rows = [];
  for (const blk of part.split(/(?=<img src="\/photos\/__IndicesLignes\/)/).slice(1)) {
    const m = blk.match(/alt="([^"]+)"[^>]*>\s*vers\s*<strong>([^<]+)<\/strong>/); if (!m) continue;
    const t = [];
    for (const w of blk.split(/<span class="well wellPP/).slice(1)) {
      const v = unent(((w.match(/<strong[^>]*>([^<]+)<\/strong>/) || [])[1]) || ""); if (!v) continue;
      const rt = /iconRtInPP/.test(w), mm = v.match(/^(\d+)\s*min/i), hm = v.match(/^(\d{1,2})[:h](\d{2})$/);
      t.push(mm ? { m: +mm[1], rt } : hm ? { m: null, hm: hm[1].padStart(2, "0") + ":" + hm[2], rt } : /proche|approche|arr[êe]t|imminent/i.test(v) ? { m: 0, rt } : { m: null, txt: v.slice(0, 20), rt });
    }
    rows.push({ l: unent(m[1]), h: unent(m[2]), t });
  }
  return { maj, rows };
}
async function passages(url) {
  const ids = [...new Set((url.searchParams.get("ids") || "").split(",").map((x) => x.trim()).filter((x) => /^\d{1,5}$/.test(x)))].slice(0, 12);
  if (!ids.length) return json({ error: "ids" }, 400);
  const cache = typeof caches !== "undefined" ? caches.default : null, st = {};
  await Promise.all(ids.map(async (id) => {
    const key = new Request("https://pp.cache/" + id);
    let r = cache && await cache.match(key).catch(() => null);
    if (!r) {
      try {
        const f = await fetch(PP_URL + id, { headers: { "User-Agent": "Mozilla/5.0 (appli Horaires Grand Reims)", "Accept-Language": "fr" }, cf: { cacheTtl: 0 } });
        const o = f.ok ? ppParse(await f.text()) : null;
        r = new Response(JSON.stringify(o), { headers: { "content-type": "application/json", "Cache-Control": "public, max-age=30" } });
        if (cache) await cache.put(key, r.clone()).catch(() => {});
      } catch (e) { r = new Response("null"); }
    }
    st[id] = await r.json().catch(() => null);
  }));
  const res = json({ ok: true, at: Date.now(), st });
  const h = new Headers(res.headers); h.set("Cache-Control", "public, max-age=20"); return new Response(res.body, { status: 200, headers: h });
}

// ---------- adresses ----------
async function handle(req, env) {
  const url = new URL(req.url), path = url.pathname.replace(/\/+$/, "") || "/";
  if (req.method === "GET" && path === "/cle") return json({ key: (await vapid(env)).pub });
  if (req.method === "GET" && path === "/") return json({ ok: true, service: "alertes Horaires Grand Reims" });
  // #53 : infos trafic ajoutées à la main et pop-ups en cours, lus par l'appli à l'ouverture
  if (req.method === "GET" && path === "/extra") {
    const now = Date.now();
    const [inf, pop, dv] = await Promise.all([
      env.DB.prepare("SELECT * FROM infos_main WHERE fin > ? ORDER BY debut").bind(now).all(),
      env.DB.prepare("SELECT * FROM popups WHERE debut <= ? AND fin > ? ORDER BY debut").bind(now, now).all(),
      env.DB.prepare("SELECT * FROM devs_main").all().catch(() => ({ results: [] }))]);
    const r = json({ ok: true, at: now, devs: (dv.results || []).map(devRow).filter((d) => d.st !== "ok"), infos: (inf.results || []).map(infoItem), popups: (pop.results || []).map((x) => ({ id: "p" + x.id + "-" + x.maj, t: x.t, txt: x.txt, btn: x.btn || "", lien: x.lien || "" })) });
    const h = new Headers(r.headers); h.set("Cache-Control", "public, max-age=30"); return new Response(r.body, { status: 200, headers: h });
  }
  // #76 : prochains passages du site du réseau (la SUB y est en temps réel, pas dans le flux GTFS-RT ouvert)
  if (req.method === "GET" && path === "/pp") return passages(url);
  if (req.method !== "POST") return json({ error: "méthode" }, 405);
  const raw = await req.text(); if (raw.length > 200000) return json({ error: "trop gros" }, 413);
  let b; try { b = JSON.parse(raw); } catch { return json({ error: "json" }, 400); }
  const now = Date.now();

  // #40 : réception et ouverture signalées par sw.js (jeton signé, pas besoin de la clé du téléphone)
  if (path === "/recu" || path === "/vu") {
    const n = Math.round(+b.n) || 0, i = clip(b.i, 24), k = clip(b.k, 24);
    if (!n || !i || !k || k !== await rtok(env, n, i)) return json({ error: "jeton" }, 403);
    const ins = env.DB.prepare("INSERT OR IGNORE INTO recus (envoi, sub, at) VALUES (?, ?, ?)").bind(n, i, now);
    if (path === "/recu") await ins.run();
    else await env.DB.batch([ins, env.DB.prepare("UPDATE recus SET vu = COALESCE(vu, ?) WHERE envoi = ? AND sub = ?").bind(now, n, i)]);
    return json({ ok: true });
  }
  if (path === "/admin") return admin(req, env, b, now);

  // #45 : erreur relevée dans l'appli (sans clé : n'importe quel téléphone peut signaler ; table bornée à 300 erreurs)
  if (path === "/err") {
    const msg = clip(b.msg, 300), src = clip(b.src, 200); if (!msg) return json({ error: "msg" }, 400);
    const sig = clip(msg.replace(/\d+/g, "#") + "|" + src.replace(/\?[^:]*/, ""), 400);
    const tel = clip(b.id || b.anon, 24) || "?";
    const old = await env.DB.prepare("SELECT tels FROM erreurs WHERE sig = ?").bind(sig).first();
    if (!old) {
      const c = await env.DB.prepare("SELECT COUNT(*) AS n FROM erreurs").first();
      if (c.n >= 300) return json({ ok: false, plein: true });
      await env.DB.prepare("INSERT INTO erreurs (sig, msg, src, stack, vue, app, ua, n, tels, first, last) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)")
        .bind(sig, msg, src, clip(b.stack, 1200), clip(b.vue, 120), clip(b.app, 60), clip(b.ua, 160), tel, now, now).run();
    } else {
      const tels = old.tels ? old.tels.split(" ") : []; if (!tels.includes(tel) && tels.length < 50) tels.push(tel);
      await env.DB.prepare("UPDATE erreurs SET n = n + 1, last = ?, vue = ?, app = ?, ua = ?, stack = ?, tels = ? WHERE sig = ?")
        .bind(now, clip(b.vue, 120), clip(b.app, 60), clip(b.ua, 160), clip(b.stack, 1200), tels.join(" "), sig).run();
    }
    return json({ ok: true });
  }

  if (path === "/abonner") {
    const s = b.sub; if (!s || !s.endpoint || !s.keys || !s.keys.p256dh || !s.keys.auth || !/^https:\/\//.test(s.endpoint)) return json({ error: "abonnement" }, 400);
    const old = await env.DB.prepare("SELECT id FROM subs WHERE endpoint = ?").bind(s.endpoint).first();
    if (old) await dropSub(env, old.id);
    const id = b64u(rand(12)), key = b64u(rand(18));
    await env.DB.prepare("INSERT INTO subs (id, key, endpoint, p256dh, auth, prefs, created, seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, key, s.endpoint, s.keys.p256dh, s.keys.auth, JSON.stringify(b.prefs || {}), now, now).run();
    return json({ id, key });
  }
  const sub = await authSub(env, b); if (!sub) return json({ error: "inconnu" }, 403);

  if (path === "/desabonner") { await dropSub(env, sub.id); return json({ ok: true }); }
  if (path === "/test") {
    const m = { title: "Les alertes marchent", body: "Vous recevrez vos alertes ici, même appli fermée.", url: "./", tag: "test" };
    const n = await newEnvoi(env, "test", m, sub.id, 1);
    const r = await deliver(env, sub, m, n, "test");
    await bumpStmt(env, n, r.ok ? 1 : 0, r.ok ? 0 : 1).run();
    if (r.dead) await dropSub(env, sub.id);
    return json({ ok: r.ok, n });
  }
  if (path === "/sync") {
    // réglages + envois programmés (dernier bus) + bus habituels des 7 jours à venir : tout est remplacé
    const st = [env.DB.prepare("UPDATE subs SET prefs = ?, seen = ? WHERE id = ?").bind(JSON.stringify(b.prefs || {}), now, sub.id),
      env.DB.prepare("DELETE FROM jobs WHERE sub = ? AND kind = 'last'").bind(sub.id),
      env.DB.prepare("DELETE FROM habits WHERE sub = ?").bind(sub.id)];
    for (const j of (b.jobs || []).slice(0, 40)) if (j.at > now && j.at < now + 8 * 864e5)
      st.push(env.DB.prepare("INSERT INTO jobs (sub, kind, at, msg) VALUES (?, 'last', ?, ?)").bind(sub.id, Math.round(j.at), JSON.stringify(cleanMsg(j))));
    for (const h of (b.habits || []).slice(0, 60)) {
      if (!h.trip || !Array.isArray(h.ids) || !Array.isArray(h.sched) || h.ids.length !== h.sched.length || !h.ids.length || h.ids.length > 120) continue;
      const at = h.sched[h.sched.length - 1] * 1000; if (at < now - 3600e3 || at > now + 8 * 864e5) continue;
      st.push(env.DB.prepare("INSERT INTO habits (sub, trip, at, data, sent) VALUES (?, ?, ?, ?, '')")
        .bind(sub.id, clip(h.trip, 80), at, JSON.stringify({ ids: h.ids.map((x) => clip(x, 40)), sched: h.sched.map(Number), min: Math.max(1, Math.min(30, +h.min || 10)), freq: ["steps", "min", "once"].includes(h.freq) ? h.freq : "steps", title: clip(h.title, 60), where: clip(h.where, 60), url: clip(h.url, 200) })));
    }
    await env.DB.batch(st);
    return json({ ok: true });
  }
  if (path === "/suivi") {
    const st = [env.DB.prepare("DELETE FROM jobs WHERE sub = ? AND kind = 'suivi'").bind(sub.id)];
    for (const j of (b.jobs || []).slice(0, 4)) if (j.at > now - 60000 && j.at < now + 6 * 3600e3)
      st.push(env.DB.prepare("INSERT INTO jobs (sub, kind, at, msg) VALUES (?, 'suivi', ?, ?)").bind(sub.id, Math.round(Math.max(j.at, now)), JSON.stringify(cleanMsg(j))));
    await env.DB.batch(st);
    return json({ ok: true });
  }
  if (path === "/annuler") { await env.DB.prepare("DELETE FROM jobs WHERE sub = ? AND kind = 'suivi'").bind(sub.id).run(); return json({ ok: true }); }
  return json({ error: "adresse" }, 404);
}

function cors(req, res) {
  const o = req.headers.get("Origin") || "";
  const ok = /^https:\/\/[a-z0-9-]+\.github\.io$/.test(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
  const h = new Headers(res.headers);
  if (ok) { h.set("Access-Control-Allow-Origin", o); h.set("Vary", "Origin"); h.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS"); h.set("Access-Control-Allow-Headers", "Content-Type"); h.set("Access-Control-Max-Age", "86400"); }
  return new Response(res.body, { status: res.status, headers: h });
}

// ---------- chaque minute ----------
function habitMsg(d, rem, est) {
  const late = est.live ? (est.delay > 0 ? ` · ${est.delay} min de retard` : est.delay < 0 ? " · en avance" : " · à l'heure") : "";
  if (rem <= 0.5) return { title: "Votre bus arrive", body: `${d.title} à ${d.where}`, url: d.url, tag: "hab" };
  return { title: `${d.title} dans ${Math.max(1, Math.round(rem))} min`, body: `${d.where}${late}`, url: d.url, tag: "hab" };
}
async function minute(env, now) {
  let sends = 0; const dead = new Set(), cnt = [];
  const subCache = new Map(); const getSub = async (id) => { if (!subCache.has(id)) subCache.set(id, await env.DB.prepare("SELECT * FROM subs WHERE id = ?").bind(id).first()); return subCache.get(id); };
  // #40 : chaque envoi est journalisé (numéro réutilisé si le message en porte déjà un, cas d'un message différé)
  const push = async (subId, m, topic, kind) => {
    if (dead.has(subId)) return true; const s = await getSub(subId); if (!s) return true;
    sends++;
    let n = Math.round(+m.n) || 0;
    try { if (!n) n = await newEnvoi(env, kind, m, subId, 1); } catch (e) { return false; }
    try {
      const r = await deliver(env, s, m, n, topic);
      cnt.push(bumpStmt(env, n, r.ok ? 1 : 0, r.ok ? 0 : 1));
      if (r.dead) dead.add(subId);
    } catch (e) { cnt.push(bumpStmt(env, n, 0, 1)); return false; }
    return true;
  };

  // 1. bus habituels dans leur fenêtre : temps réel, puis étapes
  const hs = (await env.DB.prepare("SELECT * FROM habits WHERE at BETWEEN ? AND ? ORDER BY at LIMIT 40").bind(now - 20 * 60000, now + 45 * 60000).all()).results || [];
  if (hs.length) {
    let trips = new Map();
    try { const r = await fetch(RT_URL, { cf: { cacheTtl: 20 } }); if (r.ok) trips = rtTrips(new Uint8Array(await r.arrayBuffer()), new Set(hs.map((h) => h.trip))); } catch (e) {}
    const upd = [];
    for (const h of hs) {
      if (sends >= MAX_SENDS) break;
      const d = JSON.parse(h.data), sent = new Set(h.sent ? h.sent.split(",") : []);
      const est = etaAt(trips.get(h.trip), d.ids, d.sched), rem = (est.eta * 1000 - now) / 60000;
      if (rem < -10 || (sent.has("arr") && rem < 0)) { upd.push(env.DB.prepare("DELETE FROM habits WHERE id = ?").bind(h.id)); continue; }
      if (rem > d.min + 0.5) continue;
      let step = null;
      if (rem <= 0.5) step = d.freq === "once" ? null : "arr";
      else if (d.freq === "once") step = "once";
      else if (d.freq === "min") step = "m" + Math.max(1, Math.round(rem));
      else { const T = [...new Set([d.min, 10, 5, 2])].filter((x) => x <= d.min).sort((a, b) => a - b); const th = T.find((x) => rem <= x + 0.5); step = th != null ? "s" + th : null; }
      if (d.freq === "once" && rem <= 0.5 && !sent.has("once")) step = "once";
      if (!step || sent.has(step)) continue;
      // « par étapes » : une étape déjà passée ne repart pas (ex. abonné tard)
      if (step.startsWith("s")) for (const x of [...new Set([d.min, 10, 5, 2])]) if (x >= +step.slice(1)) sent.add("s" + x);
      sent.add(step);
      const m = habitMsg(d, step === "arr" ? 0 : rem, est); m.tag = "hab" + h.id;
      if (await push(h.sub, m, "h" + h.id, "hab")) upd.push(env.DB.prepare("UPDATE habits SET sent = ? WHERE id = ?").bind([...sent].join(","), h.id));
    }
    if (upd.length) await env.DB.batch(upd);
  }

  // 2. envois programmés arrivés à échéance
  if (sends < MAX_SENDS) {
    const js = (await env.DB.prepare("SELECT * FROM jobs WHERE at <= ? ORDER BY at LIMIT ?").bind(now, MAX_SENDS - sends).all()).results || [];
    const del = [];
    for (const j of js) {
      if (now - j.at > 30 * 60000) { del.push(j.id); continue; } // trop vieux (service arrêté) : on laisse tomber
      const m = JSON.parse(j.msg);
      if (await push(j.sub, m, m.tag || ("j" + j.id), j.kind)) del.push(j.id);
    }
    if (del.length) await env.DB.prepare(`DELETE FROM jobs WHERE id IN (${del.map(() => "?").join(",")})`).bind(...del).run();
  }
  if (cnt.length) await env.DB.batch(cnt);
  for (const id of dead) await dropSub(env, id);
}

// ---------- relance du relevé GitHub dès que l'info trafic change ----------
// La planification de GitHub ne passe que toutes les 35 à 60 min. Le service lit déjà le site toutes les 5 min :
// quand la liste des infos (titres, lignes, encadré « en temps réel ») change, il demande à GitHub de relancer
// tout de suite la tâche *Info trafic*, qui reclasse et publie info-trafic.json (~1 à 2 min plus tard dans l'appli).
// Secret du Worker GH_TOKEN (posé depuis le secret GH_DISPATCH_TOKEN du dépôt) : jeton GitHub limité à ce dépôt,
// droit « Actions : lecture et écriture ». Sans lui, rien ne change (le relevé reste celui de la planification).
const GH_DISPATCH = "https://api.github.com/repos/mfggwwggff-debug/mfggwwggff-HorairesBUS/actions/workflows/info-trafic.yml/dispatches";
async function relance(env, page, items, now) {
  const i = page.indexOf("iconRt"), j = i < 0 ? -1 : page.indexOf("Toute l'info trafic", i);
  const direct = i < 0 ? "" : textOf(page.slice(i, j > i ? j : i + 20000)).replace(/Mise à jour le [^A-Za-z]*\d{2}:\d{2}/g, "");
  const sig = (await sha1hex(items.map((x) => x.id + ":" + x.lines.join(",")).sort().join("|") + "#" + direct)).slice(0, 16);
  const old = await env.DB.prepare("SELECT v FROM kv WHERE k = 'trSig'").first();
  if (old && old.v === sig) return;
  await env.DB.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('trSig', ?)").bind(sig).run();
  if (!old || !env.GH_TOKEN) return; // premier passage : on note seulement
  let code = 0;
  try {
    const r = await fetch(GH_DISPATCH, { method: "POST", body: JSON.stringify({ ref: "main" }),
      headers: { Authorization: "Bearer " + env.GH_TOKEN, Accept: "application/vnd.github+json", "User-Agent": "grm-notifs", "X-GitHub-Api-Version": "2022-11-28" } });
    code = r.status; // 204 : relevé relancé
  } catch (e) { code = -1; }
  await env.DB.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('trRelance', ?)").bind(JSON.stringify({ at: now, code })).run();
}

// ---------- toutes les 5 minutes : info trafic ----------
async function trafic(env, now) {
  let page;
  try { const r = await fetch(TRAFIC_URL, { headers: { "User-Agent": "Mozilla/5.0 (compatible; horaires-grand-reims-alertes; +" + CONTACT + ")", "Accept-Language": "fr" } }); if (!r.ok) return; page = await r.text(); } catch (e) { return; }
  await env.DB.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('trAt', ?)").bind(String(now)).run(); // #40 : dernier relevé, affiché dans la page admin
  const h = (await sha1hex(page.replace(/\s+/g, " ").replace(/name="[^"]*token[^"]*"\s+value="[^"]*"/gi, ""))).slice(0, 16);
  const last = await env.DB.prepare("SELECT v FROM kv WHERE k = 'trHash'").first();
  if (last && last.v === h) return;
  const items = await parseTrafic(page);
  await relance(env, page, items, now).catch(() => {});
  const seenRow = await env.DB.prepare("SELECT v FROM kv WHERE k = 'trSeen'").first();
  const seen = new Set(seenRow ? JSON.parse(seenRow.v) : []);
  const fresh = seenRow ? items.filter((x) => !seen.has(x.id)) : []; // premier relevé : on note sans prévenir
  const st = [env.DB.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('trHash', ?)").bind(h),
    env.DB.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('trSeen', ?)").bind(JSON.stringify([...new Set([...items.map((x) => x.id), ...seen])].slice(-400)))];
  if (fresh.length && items.length) {
    const subs = (await env.DB.prepare("SELECT id, prefs FROM subs").all()).results || [];
    for (const s of subs) {
      const p = JSON.parse(s.prefs || "{}"); if (!p.trafic) continue;
      const mine = new Set(p.lines || []);
      const hit = fresh.filter((x) => p.scope === "all" || !x.lines.length || x.lines.some((l) => mine.has(l)));
      if (!hit.length) continue;
      const at = quietUntil(p, now) || now;
      const ls = [...new Set(hit.flatMap((x) => x.lines))];
      const m = hit.length === 1
        ? { title: "Info trafic" + (hit[0].lines.length ? " · " + hit[0].lines.slice(0, 4).join(", ") : " · tout le réseau"), body: hit[0].t, url: "./?o=tr:" + hit[0].id + "#trafic", tag: "tr" }
        : { title: `${hit.length} nouvelles infos trafic`, body: (ls.length ? "Lignes " + ls.slice(0, 6).join(", ") + " · " : "") + hit.map((x) => x.t).slice(0, 2).join(" · "), url: "./#trafic", tag: "tr" };
      st.push(env.DB.prepare("INSERT INTO jobs (sub, kind, at, msg) VALUES (?, 'trafic', ?, ?)").bind(s.id, at, JSON.stringify(m)));
    }
  }
  await env.DB.batch(st);
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return cors(req, new Response(null, { status: 204 }));
    let res; try { res = await handle(req, env); } catch (e) { res = json({ error: "erreur", detail: String(e && e.message || e).slice(0, 200) }, 500); }
    return cors(req, res);
  },
  async scheduled(ev, env, ctx) {
    const now = ev.scheduledTime || Date.now();
    if (new Date(now).getUTCMinutes() % 5 === 0) { await trafic(env, now).catch(() => {}); await rtSante(env, now).catch(() => {}); }
    await minute(env, Date.now());
    // ménage : abonnements jamais revus depuis 60 jours, journal des envois au-delà de 30 jours (#40)
    if (new Date(now).getUTCHours() === 3 && new Date(now).getUTCMinutes() === 7) {
      const old = (await env.DB.prepare("SELECT id FROM subs WHERE seen < ?").bind(now - 60 * 864e5).all()).results || [];
      for (const s of old) await dropSub(env, s.id);
      const cut = now - 30 * 864e5;
      await env.DB.batch([
        env.DB.prepare("DELETE FROM recus WHERE envoi IN (SELECT id FROM envois WHERE at < ?)").bind(cut),
        env.DB.prepare("DELETE FROM erreurs WHERE last < ?").bind(cut), // #45
        env.DB.prepare("DELETE FROM infos_main WHERE fin < ?").bind(cut), env.DB.prepare("DELETE FROM popups WHERE fin < ?").bind(cut), // #53
        env.DB.prepare("DELETE FROM envois WHERE at < ?").bind(cut),
      ]);
    }
  },
};
