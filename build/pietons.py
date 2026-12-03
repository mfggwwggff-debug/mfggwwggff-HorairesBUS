"""#77 : réseau piéton du Grand Reims tiré d'OpenStreetMap, pour que la marche suive les rues.

Écrit pietons.json à la racine du site (chargé par la page à la demande) :
  { "v": 1, "n": [dlat, dlon, …], "e": [a, db, k, dlat1, dlon1, …, dlatk, dlonk, …] }
  - n : carrefours et bouts de rue, en 1e-5 degré, chaque point en écart au précédent ;
  - e : tronçons entre deux carrefours : a (numéro du premier), db (= b - a), k points intermédiaires,
        chacun en écart au précédent (le premier en écart au carrefour a).
Seules les rues à moins de RAYON m d'un arrêt sont gardées. Lancé par la tâche GitHub « Piétons (OSM) ».
Données © les contributeurs d'OpenStreetMap (ODbL).
"""
import json, math, os, sys, time, urllib.parse, urllib.request
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
RAYON = 1800  # m autour des arrêts
CELL_LA, CELL_LO = 0.02, 0.03
HW = "footway|path|pedestrian|steps|living_street|residential|service|unclassified|tertiary|tertiary_link|secondary|secondary_link|primary|primary_link|track|cycleway|road|bridleway|trunk|trunk_link|corridor"
SERVERS = ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]
NON = {"no", "private"}
OUI = {"yes", "designated", "permissive", "destination"}


def fetch(bb):
    q = f'[out:json][timeout:240][maxsize:536870912];way["highway"~"^({HW})$"]({bb[0]:.4f},{bb[1]:.4f},{bb[2]:.4f},{bb[3]:.4f});out geom;'
    body = urllib.parse.urlencode({"data": q}).encode()
    last = None
    for attempt in range(4):
        for url in SERVERS:
            try:
                req = urllib.request.Request(url, data=body, headers={"User-Agent": "HorairesGrandReims/1.0 (marche à pied)"})
                with urllib.request.urlopen(req, timeout=300) as r:
                    raw = r.read().decode("utf-8", "replace")
                j = json.loads(raw)
                if j.get("remark") and "error" in j["remark"].lower(): raise ValueError(j["remark"][:200])
                return j.get("elements", [])
            except json.JSONDecodeError as e:
                last = f"{url} : réponse illisible : {raw[:200]!r}"
                print(last, file=sys.stderr)
            except Exception as e:
                last = f"{url} : {e}"
                print(last, file=sys.stderr)
        time.sleep(15 * (attempt + 1))
    raise SystemExit(f"Overpass injoignable : {last}")


def walkable(t):
    hw = t.get("highway")
    foot = t.get("foot")
    if foot in NON: return False
    if t.get("access") in NON and foot not in OUI: return False
    if hw in ("trunk", "trunk_link") and foot not in OUI and t.get("sidewalk") in (None, "no", "none"): return False
    if hw == "service" and t.get("service") in ("emergency_access",) and foot not in OUI: return False
    if t.get("indoor") == "yes" and hw != "corridor": return False
    return True


def dm(a, b):  # (lat, lon) en degrés → m (approximation plane, suffisante à cette échelle)
    k = math.cos(math.radians((a[0] + b[0]) / 2))
    return 111195 * math.hypot(a[0] - b[0], (a[1] - b[1]) * k)


def dp(pts, tol):  # Douglas-Peucker sur une liste de (lat, lon)
    if len(pts) < 3: return pts
    k = math.cos(math.radians(pts[0][0]))
    xy = [(p[1] * k * 111195, p[0] * 111195) for p in pts]
    keep = [False] * len(pts); keep[0] = keep[-1] = True
    st = [(0, len(pts) - 1)]
    while st:
        i, j = st.pop()
        (x1, y1), (x2, y2) = xy[i], xy[j]
        L = math.hypot(x2 - x1, y2 - y1) or 1e-9
        best, bi = 0, -1
        for m in range(i + 1, j):
            x, y = xy[m]
            d = abs((x2 - x1) * (y1 - y) - (x1 - x) * (y2 - y1)) / L
            if d > best: best, bi = d, m
        if best > tol:
            keep[bi] = True; st += [(i, bi), (bi, j)]
    return [p for p, f in zip(pts, keep) if f]


def main():
    Q = json.load(open(os.path.join(HERE, "data.json"), encoding="utf-8"))["Q"]
    stops = [(q[1], q[2]) for q in Q]
    # cases (0,02° × 0,03°) à moins de RAYON d'un arrêt, regroupées par rangée en bandes contiguës
    pad_la, pad_lo = RAYON / 111195, RAYON / (111195 * math.cos(math.radians(49.25)))
    cells = set()
    for la, lo in stops:
        for i in range(math.floor((la - pad_la) / CELL_LA), math.floor((la + pad_la) / CELL_LA) + 1):
            for j in range(math.floor((lo - pad_lo) / CELL_LO), math.floor((lo + pad_lo) / CELL_LO) + 1):
                cells.add((i, j))
    rows = defaultdict(list)
    for i, j in cells: rows[i].append(j)
    boxes = []
    for i, js in sorted(rows.items()):
        js.sort(); s = p = js[0]
        for j in js[1:] + [None]:
            if j is not None and j == p + 1: p = j; continue
            boxes.append((i * CELL_LA, s * CELL_LO, (i + 1) * CELL_LA, (p + 1) * CELL_LO))
            if j is not None: s = p = j
    print(f"{len(cells)} cases, {len(boxes)} requêtes", file=sys.stderr)

    ways = {}
    for n, bb in enumerate(boxes):
        for w in fetch(bb):
            if w.get("type") == "way" and w["id"] not in ways and walkable(w.get("tags", {})) and len(w.get("nodes", [])) >= 2:
                ways[w["id"]] = (w["nodes"], [(g["lat"], g["lon"]) for g in w["geometry"]])
        time.sleep(2)
        if n % 10 == 9: print(f"  {n + 1}/{len(boxes)} : {len(ways)} voies", file=sys.stderr)

    # carrefours : nœuds partagés par plusieurs voies, ou bouts de voie
    use = defaultdict(int); pos = {}
    for nodes, geo in ways.values():
        for k, (nd, g) in enumerate(zip(nodes, geo)):
            pos[nd] = g
            use[nd] += 2 if k in (0, len(nodes) - 1) else 1
    # tronçons entre carrefours
    near = defaultdict(list)
    for la, lo in stops: near[(int(la / 0.01), int(lo / 0.015))].append((la, lo))
    def close(p):
        ci, cj = int(p[0] / 0.01), int(p[1] / 0.015)
        for a in range(ci - 2, ci + 3):
            for b in range(cj - 2, cj + 3):
                for s in near.get((a, b), ()):
                    if dm(p, s) <= RAYON: return True
        return False
    closeC = {}
    def isClose(nd):
        if nd not in closeC: closeC[nd] = close(pos[nd])
        return closeC[nd]
    edges = []
    for nodes, geo in ways.values():
        s = 0
        for k in range(1, len(nodes)):
            if use[nodes[k]] >= 2 or k == len(nodes) - 1:
                if nodes[s] != nodes[k] and (isClose(nodes[s]) or isClose(nodes[k])):
                    edges.append([nodes[s], nodes[k], geo[s + 1:k]])
                s = k

    # composantes : on écarte les bouts isolés (cour fermée, chemin sans issue relevé seul) de moins de 400 m
    par = {}
    def find(x):
        while par.setdefault(x, x) != x: par[x] = par[par[x]]; x = par[x]
        return x
    for a, b, _ in edges: par[find(a)] = find(b)
    tot = defaultdict(float)
    for a, b, mid in edges:
        pts = [pos[a]] + mid + [pos[b]]
        tot[find(a)] += sum(dm(pts[i], pts[i + 1]) for i in range(len(pts) - 1))
    edges = [e for e in edges if tot[find(e[0])] >= 400]

    # nœuds de degré 2 : on fusionne les deux tronçons
    adj = defaultdict(list)
    for k, (a, b, _) in enumerate(edges): adj[a].append(k); adj[b].append(k)
    dead = [False] * len(edges)
    for nd in list(adj):
        L = [k for k in adj[nd] if not dead[k]]
        if len(L) != 2 or L[0] == L[1]: continue
        e1, e2 = edges[L[0]], edges[L[1]]
        # e1 orienté … → nd, e2 orienté nd → …
        p1 = ([pos[e1[0]]] + e1[2]) if e1[1] == nd else ([pos[e1[1]]] + e1[2][::-1])
        a = e1[0] if e1[1] == nd else e1[1]
        p2 = e2[2] if e2[0] == nd else e2[2][::-1]
        b = e2[1] if e2[0] == nd else e2[0]
        if a == b: continue
        edges[L[0]] = [a, b, p1[1:] + [pos[nd]] + p2]
        dead[L[1]] = True
        adj[b] = [L[0] if k == L[1] else k for k in adj[b]]
        adj[nd] = []
    edges = [e for e, d in zip(edges, dead) if not d]

    # numérotation (ordre géographique, écarts courts) et écriture
    ids = sorted({x for a, b, _ in edges for x in (a, b)}, key=lambda n: (round(pos[n][0], 3), pos[n][1]))
    num = {n: i for i, n in enumerate(ids)}
    I = lambda v: round(v * 1e5)
    N, pl, po = [], 0, 0
    for n in ids:
        la, lo = I(pos[n][0]), I(pos[n][1]); N += [la - pl, lo - po]; pl, po = la, lo
    E = []
    for a, b, mid in sorted(edges, key=lambda e: (num[e[0]], num[e[1]])):
        mid = dp([pos[a]] + mid + [pos[b]], 2.0)[1:-1]
        E += [num[a], num[b] - num[a], len(mid)]
        pl, po = I(pos[a][0]), I(pos[a][1])
        for la, lo in mid:
            la, lo = I(la), I(lo); E += [la - pl, lo - po]; pl, po = la, lo
    if len(ids) < 5000:
        raise SystemExit(f"Trop peu de carrefours ({len(ids)}) : pietons.json laissé tel quel.")
    with open(os.path.join(ROOT, "pietons.json"), "w", encoding="utf-8") as f:
        json.dump({"v": 1, "src": "© les contributeurs d'OpenStreetMap (ODbL)", "n": N, "e": E}, f, separators=(",", ":"))
    print(f"pietons.json : {len(ids)} carrefours, {len(edges)} tronçons, {os.path.getsize(os.path.join(ROOT, 'pietons.json')) // 1024} Ko", file=sys.stderr)


if __name__ == "__main__":
    main()
