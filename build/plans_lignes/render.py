"""Plans géographiques de ligne, dans le style des plans O1 / O2 officiels.
Usage : python3 render.py U1 [U2 ...]  → out/ligne-u1.svg (+ .jpg via shot.py)
"""
import gzip, json, math, os, re, sys, collections
from PIL import ImageFont
from shapely.geometry import LineString, Point, MultiLineString
from shapely.ops import substring, linemerge, unary_union
from net import D, R, PAT, Q, P, shape, qpole

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = "/home/claude/mfggwwggff-horairesbus"
LAT0 = 49.25
KX = math.cos(math.radians(LAT0)) * 111320
KY = 110574
FG = gzip.open(os.environ.get("FOND", os.path.join(REPO, "build/fond-plans.json.gz")), "rt", encoding="utf-8")
FOND = json.load(FG)
LIEUX = json.load(open(os.path.join(REPO, "lieux.json")))
INK = "#1d1d1b"
BRAND = "#e2421b"  # pictos (orange rouge, comme sur les plans officiels)

FONTS = {}
def font(name, size):
    k = (name, round(size * 4))
    if k not in FONTS: FONTS[k] = ImageFont.truetype(os.path.join(HERE, name + ".ttf"), size)
    return FONTS[k]
def tw(text, name, size, ls=0):
    return font(name, size).getlength(text) + ls * max(0, len(text) - 1)

def m(lon, lat): return (lon * KX, -lat * KY)
ROUTE = {r["s"]: i for i, r in enumerate(R)}
TRAMS = ("T1", "T2")
GARES = {"Gare Centre": "TER · TGV", "Gare de Reims - Centre": "TER · TGV", "Gare Clairmarais": "TER",
         "Gare de Champagne-Ardenne TGV": "TGV · TER", "Gare Champagne TGV": "TGV · TER", "Fismes Gare": "TER",
         "St Brice Gare": "TER", "Bezannes Gare": "TER", "Jonchery-sur-Vesle": "TER"}


# ---------------------------------------------------------------- réseau
def kept_patterns(ri):
    pats = [i for i, p in enumerate(PAT) if p[0] == ri]
    out = []
    for d in (0, 1):
        ps = [i for i in pats if PAT[i][1] == d]
        if not ps: continue
        mx = max(len(PAT[i][5]) for i in ps)
        out += [i for i in ps if len(PAT[i][5]) >= 0.15 * mx and len(PAT[i][4]) >= 3]
    return out


def stop_lines():
    """Lignes (index de route) desservant chaque zone d'arrêt (P), d'après les parcours principaux."""
    res = collections.defaultdict(set)
    for ri, r in enumerate(R):
        if r["s"] in ("NOEL",): continue
        for pi in kept_patterns(ri):
            for q in PAT[pi][4]: res[qpole[q]].add(ri)
    return res
SL = stop_lines()
NAME_P = collections.defaultdict(list)
for i, p in enumerate(P): NAME_P[p[0]].append(i)


def corres(pi, ri):
    s = set()
    for pj in NAME_P[P[pi][0]]: s |= SL.get(pj, set())
    s.discard(ri)
    return sorted(s, key=lambda x: (0 if R[x]["s"] in TRAMS else 1, x))


# ---------------------------------------------------------------- dessin
class Occ:
    """Occupation de la page : rectangles et disques, grille simple."""
    def __init__(s, W, H, cell=64):
        s.W, s.H, s.c = W, H, cell; s.g = collections.defaultdict(list)
    def _cells(s, x0, y0, x1, y1):
        for i in range(int(x0 // s.c), int(x1 // s.c) + 1):
            for j in range(int(y0 // s.c), int(y1 // s.c) + 1): yield (i, j)
    def add(s, r, kind):
        for c in s._cells(*r): s.g[c].append((r, kind))
    def hits(s, r, kinds=None):
        n = 0
        for c in s._cells(*r):
            for (a, k) in s.g.get(c, ()):
                if kinds and k not in kinds: continue
                if a[0] < r[2] and a[2] > r[0] and a[1] < r[3] and a[3] > r[1]: n += 1
        return n
    def inside(s, r, pad=8):
        return r[0] >= pad and r[1] >= pad and r[2] <= s.W - pad and r[3] <= s.H - pad


def path_d(pts, close=False):
    if len(pts) < 2: return ""
    o = "M%.1f %.1f" % pts[0] + "".join("L%.1f %.1f" % p for p in pts[1:])
    return o + ("Z" if close else "")


def esc(t): return t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def nice_name(n):
    n = n.replace("Gare de Reims - Centre", "Gare Centre").replace("Gare de Champagne-Ardenne TGV", "Gare Champagne TGV")
    n = re.sub(r"^St ", "Saint-", n); n = re.sub(r"^Ste ", "Sainte-", n)
    n = re.sub(r" St ", " Saint-", n); n = re.sub(r" Ste ", " Sainte-", n)
    return n


def wrap_name(n, maxc=13):
    if len(n) <= maxc or " " not in n: return [n]
    words = n.split(" "); best = None
    for k in range(1, len(words)):
        a, b = " ".join(words[:k]), " ".join(words[k:])
        sc = max(len(a), len(b))
        if best is None or sc < best[0]: best = (sc, [a, b])
    return best[1]


def badge(x, y, ri, h, s):
    r = R[ri]; t = r["s"]
    fs = h * 0.72
    w = max(h * 1.05, tw(t, "nunito-900", fs) + h * 0.42)
    o = f'<rect x="{x:.1f}" y="{y:.1f}" width="{w:.1f}" height="{h:.1f}" rx="{h*0.22:.1f}" fill="{r["c"]}"/>'
    if r["c"].upper() in ("#FFED00", "#FFDD00", "#F9EC92", "#F4ADCE", "#7CCCE3"):
        o = o.replace('/>', f' stroke="{INK}" stroke-opacity=".25" stroke-width="1.2"/>')
    o += f'<text x="{x+w/2:.1f}" y="{y+h*0.76:.1f}" font-family="Nunito" font-weight="900" font-size="{fs:.1f}" fill="{r["t"]}" text-anchor="middle">{esc(t)}</text>'
    return o, w


def picto(x, y, h, mode):
    """Pastille ronde cerclée (bus ou tram), dessin original."""
    cx, cy, rr = x + h / 2, y + h / 2, h / 2 - 1.5
    o = f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{rr:.1f}" fill="#fff" stroke="{BRAND}" stroke-width="{h*0.085:.1f}"/>'
    u = h / 30
    if mode == "tram":
        o += (f'<g transform="translate({cx:.1f} {cy:.1f}) scale({u:.3f})" fill="none" stroke="{BRAND}" stroke-width="2.4" stroke-linejoin="round">'
              '<rect x="-7.5" y="-7" width="15" height="14" rx="3.5"/><path d="M-7.5 -1H7.5M-4 -11H4M0 -11V-7M-5 7L-7 10M5 7L7 10"/></g>')
    else:
        o += (f'<g transform="translate({cx:.1f} {cy:.1f}) scale({u:.3f})" fill="none" stroke="{BRAND}" stroke-width="2.4" stroke-linejoin="round">'
              '<rect x="-8" y="-8" width="16" height="14" rx="2.5"/><path d="M-8 0H8M-5.5 6V9M5.5 6V9"/></g>')
    return o


# ---------------------------------------------------------------- plan
def build(code):
    ri = ROUTE[code]; route = R[ri]
    pats = kept_patterns(ri)
    # tracés (en mètres), coupés au premier et au dernier arrêt de chaque parcours
    lines = {0: [], 1: []}
    quais = []  # (q, x, y, dir)
    for pi in pats:
        p = PAT[pi]
        if p[3] < 0: continue
        L = LineString([m(*pt) for pt in shape(p[3])])
        st = [m(Q[q][2], Q[q][1]) for q in p[4]]
        a, b = L.project(Point(st[0])), L.project(Point(st[-1]))
        if b - a > 50: L = substring(L, a, b)
        lines[p[1]].append(L)
        for q, xy in zip(p[4], st):
            sp = L.interpolate(L.project(Point(xy)))
            quais.append((q, sp.x, sp.y, p[1]))
    both = bool(lines[0]) and bool(lines[1])
    allL = lines[0] + lines[1]
    U = unary_union(allL)
    minx, miny, maxx, maxy = U.bounds
    # cadre
    spanx, spany = maxx - minx, maxy - miny
    marg = 0.045 * max(spanx, spany) + 170
    minx -= marg; maxx += marg; miny -= marg; maxy += marg
    spanx, spany = maxx - minx, maxy - miny
    ratio = spanx / spany
    if ratio > 2.8: d = spanx / 2.8 - spany; miny -= d / 2; maxy += d / 2
    elif ratio < 1 / 1.45: d = spany / 1.45 - spanx; minx -= d / 2; maxx += d / 2
    spanx, spany = maxx - minx, maxy - miny
    LONG = 3400
    mpp = max(spanx, spany) / LONG
    W, H = round(spanx / mpp), round(spany / mpp)
    def px(x, y): return ((x - minx) / mpp, (y - miny) / mpp)
    def pxl(L): return [px(*c) for c in L.coords]
    nst = len({qpole[q[0]] for q in quais})
    s = max(0.72, min(1.0, math.sqrt(W * H / (nst * 185000.0))))
    LW = 24 * s  # largeur de la ligne
    occ = Occ(W, H)
    out = {"bg": [], "roads": [], "rail": [], "tram": [], "line": [], "names": [], "poi": [], "top": []}

    # ---------------- fond
    urban = mpp < 3.2
    zf = max(0.45, min(1.25, 1.15 / mpp))
    RW = {"motorway": 15, "trunk": 15, "primary": 14, "secondary": 13, "tertiary": 11, "motorway_link": 7, "trunk_link": 7,
          "primary_link": 7, "secondary_link": 7, "tertiary_link": 7, "unclassified": 7.5, "residential": 7.5,
          "living_street": 6.5, "pedestrian": 6.5, "service": 3.5}
    MAJOR = {"motorway", "trunk", "primary", "secondary", "tertiary"}
    feats = list(FOND["u"])
    if not urban:
        feats = [f for f in FOND["u"] if not f[0].startswith("h:") or f[0][2:] in MAJOR] + FOND["w"]
    def fpts(c): return [px(*m(c[i] / 1e5, c[i + 1] / 1e5)) for i in range(0, len(c), 2)]
    def onpage(pts, pad=200): return any(-pad < x < W + pad and -pad < y < H + pad for x, y in pts)
    greens, waters, wlines, roads, rails, places = [], [], [], [], [], []
    for k, name, c in feats:
        if k.startswith("place:"):
            places.append((k[6:], name, fpts(c)[0])); continue
        pts = fpts(c)
        if not onpage(pts): continue
        if k.startswith("park") or k.startswith("green"): greens.append((k, name, pts))
        elif k == "water": waters.append(pts)
        elif k.startswith("ww:"): wlines.append((k, name, pts))
        elif k.startswith("h:"): roads.append((k[2:], name, pts))
        elif k.startswith("r:"): rails.append((k, pts))
    bg = out["bg"]
    for k, name, pts in greens:
        col = "#e6efd2" if "forest" not in k and "wood" not in k else "#e3edcf"
        if "cemetery" in k: col = "#e8eddf"
        bg.append(f'<path d="{path_d(pts, True)}" fill="{col}"/>')
    for pts in waters: bg.append(f'<path d="{path_d(pts, True)}" fill="#cfe6f5"/>')
    for k, name, pts in wlines:
        bg.append(f'<path d="{path_d(pts)}" fill="none" stroke="#b9dcf2" stroke-width="{(9 if "canal" in k else 7)*zf:.1f}" stroke-linecap="round"/>')
    order = ["service", "living_street", "pedestrian", "residential", "unclassified", "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link", "tertiary", "secondary", "primary", "trunk", "motorway"]
    roads.sort(key=lambda r: order.index(r[0]) if r[0] in order else 0)
    rz = zf if urban else max(0.5, zf * 1.6)
    for cls, name, pts in roads:
        w = RW.get(cls, 6) * rz
        col = "#dcdcdc" if cls in ("motorway", "trunk") else ("#e6e6e6" if cls in MAJOR else "#ececec")
        if cls == "service": col = "#f0f0f0"
        out["roads"].append(f'<path d="{path_d(pts)}" fill="none" stroke="{col}" stroke-width="{w:.1f}" stroke-linecap="round" stroke-linejoin="round"/>')
    for k, pts in rails:
        if "tram" in k or "light" in k: continue
        dash = ' stroke-dasharray="10 8"' if ":tun" in k else ""
        out["rail"].append(f'<path d="{path_d(pts)}" fill="none" stroke="#9b9b9b" stroke-width="{3.2*max(zf,0.7):.1f}"{dash}/>')
        out["rail"].append(f'<path d="{path_d(pts)}" fill="none" stroke="#9b9b9b" stroke-width="{11*max(zf,0.7):.1f}" stroke-dasharray="2 22"/>')

    # ---------------- tram en fond (lignes T1 / T2)
    tramL = {}
    for t in TRAMS:
        tri = ROUTE[t]; ps = [pi for pi in kept_patterns(tri) if PAT[pi][1] == 0][:1]
        if ps: tramL[t] = LineString([px(*m(*pt)) for pt in shape(PAT[ps[0]][3])])
    for t, L in tramL.items():
        if t == code: continue
        off = 6.5 * s * (1 if t == "T1" else -1)
        try: Lo = L.offset_curve(off)
        except Exception: Lo = L
        geoms = getattr(Lo, "geoms", [Lo])
        for g in geoms:
            out["tram"].append(f'<path d="{path_d(list(g.coords))}" fill="none" stroke="{INK}" stroke-width="{13*s:.1f}" stroke-linejoin="round"/>')
    for t, L in tramL.items():
        if t == code: continue
        off = 6.5 * s * (1 if t == "T1" else -1)
        try: Lo = L.offset_curve(off)
        except Exception: Lo = L
        for g in getattr(Lo, "geoms", [Lo]):
            out["tram"].append(f'<path d="{path_d(list(g.coords))}" fill="none" stroke="#fff" stroke-width="{11*s:.1f}" stroke-linejoin="round"/>')
            out["tram"].append(f'<path d="{path_d(list(g.coords))}" fill="none" stroke="{R[ROUTE[t]]["c"]}" stroke-width="{8.5*s:.1f}" stroke-linejoin="round"/>')
    if code not in TRAMS:
        for t, L in tramL.items():
            for k in range(0, int(L.length) + 1, 8):
                c = L.interpolate(k); occ.add((c.x - 12 * s, c.y - 12 * s, c.x + 12 * s, c.y + 12 * s), "tram")

    # ---------------- la ligne (tracés du plan de l'appli : build/post.py, boucles et détours déjà retirés)
    single, shared = [], []
    for it in D["LN"]:
        if it[0] != ri: continue
        c = it[1]; x = y = 0; pts = []
        for k in range(0, len(c), 2):
            x += c[k]; y += c[k + 1]; pts.append(px(*m(x / 1e5, y / 1e5)))
        ow = it[3] if len(it) > 3 else [0] * len(pts)
        a = 0
        for i in range(1, len(pts) + 1):
            if i < len(pts) and ow[i] == ow[a]: continue
            b = min(i, len(pts) - 1); seg = pts[a:b + 1]
            if len(seg) >= 2:
                (single if ow[a] else shared).append(seg)
            a = i
    if not shared and not single:
        shared = [pxl(L) for L in allL]
    col = route["c"]
    lp = []
    lum = sum(int(col[i:i + 2], 16) * k for i, k in ((1, .299), (3, .587), (5, .114))) / 255
    if lum > 0.72:  # couleurs claires (U2, U25…) : fin liseré foncé pour qu'elles se détachent du fond
        for pts in shared: out["line"].append(f'<path d="{path_d(pts)}" fill="none" stroke="#0000004d" stroke-width="{LW+3.5*s:.1f}" stroke-linecap="round" stroke-linejoin="round"/>')
        for pts in single: out["line"].append(f'<path d="{path_d(pts)}" fill="none" stroke="#0000004d" stroke-width="{LW*0.62+3.5*s:.1f}" stroke-linecap="round" stroke-linejoin="round"/>')
    for pts in shared:
        lp.append(pts)
        out["line"].append(f'<path d="{path_d(pts)}" fill="none" stroke="{col}" stroke-width="{LW:.1f}" stroke-linecap="round" stroke-linejoin="round"/>')
    arrows = []
    for pts in single:
        lp.append(pts)
        out["line"].append(f'<path d="{path_d(pts)}" fill="none" stroke="{col}" stroke-width="{LW*0.62:.1f}" stroke-linecap="round" stroke-linejoin="round"/>')
        Lg = LineString(pts)
        n = max(1, int(Lg.length // 260))
        if Lg.length < 60: continue
        for k in range(n):
            f = (k + 0.5) / n
            a_, b_ = Lg.interpolate(f * Lg.length - 4), Lg.interpolate(f * Lg.length + 4)
            c_ = Lg.interpolate(f * Lg.length)
            arrows.append((c_.x, c_.y, math.degrees(math.atan2(b_.y - a_.y, b_.x - a_.x))))
    if not both:
        for pts in shared:
            Lg = LineString(pts); n = max(1, int(Lg.length // 330))
            for k in range(n):
                f = (k + 0.5) / n
                a_, b_ = Lg.interpolate(f * Lg.length - 4), Lg.interpolate(f * Lg.length + 4)
                c_ = Lg.interpolate(f * Lg.length)
                arrows.append((c_.x, c_.y, math.degrees(math.atan2(b_.y - a_.y, b_.x - a_.x))))
    singlepts = single
    # occupation par la ligne
    for pts in lp:
        Lg = LineString(pts)
        for k in range(0, int(Lg.length) + 1, 10):
            c = Lg.interpolate(k); r = LW / 2 + 5
            occ.add((c.x - r, c.y - r, c.x + r, c.y + r), "line")
    LINEU = unary_union([LineString(p) for p in lp])

    # ---------------- arrêts
    stopsP = collections.OrderedDict()
    main = max(pats, key=lambda pi: len(PAT[pi][4]))
    order_q = {qpole[q]: i for i, q in enumerate(PAT[main][4])}
    for q, x, y, d in quais:
        pp = px(x, y); sp_ = LINEU.interpolate(LINEU.project(Point(pp)))
        if sp_.distance(Point(pp)) < 60: pp = (sp_.x, sp_.y)
        pi = qpole[q]
        lst = stopsP.setdefault(pi, [])
        if all(math.dist(pp, o) > 110 * s for o in lst): lst.append(pp)
    termini = set()
    for pi_ in pats:
        if len(PAT[pi_][5]) < 0.3 * max(len(PAT[x][5]) for x in pats): continue
        termini.add(qpole[PAT[pi_][4][0]]); termini.add(qpole[PAT[pi_][4][-1]])
    # terminus regroupés par nom
    tn = {nice_name(P[t][0]) for t in termini}
    for pi, dots in stopsP.items():
        for (x, y) in dots: occ.add((x - 12, y - 12, x + 12, y + 12), "dot")

    # boîtes
    FS, BH = 25 * s, 27 * s
    boxes = []
    def box_content(pi):
        name = nice_name(P[pi][0]); term = name in tn
        cs = corres(pi, ri)
        trams = [c for c in cs if R[c]["s"] in TRAMS]; buses = [c for c in cs if R[c]["s"] not in TRAMS]
        fs = FS * (1.18 if term else 1)
        lines_ = wrap_name(name.upper() if term else name, 12 if term else 13)
        fn = "nunito-900"
        wname = max(tw(l, fn, fs) for l in lines_)
        rows = []
        for grp, mode in ((trams, "tram"), (buses, "bus")):
            if not grp: continue
            cur, w = [], BH + 5 * s
            for c in grp:
                bw = max(BH * 1.05, tw(R[c]["s"], "nunito-900", BH * 0.72) + BH * 0.42) + 4 * s
                if cur and w + bw > max(wname, 6 * BH): rows.append((mode, cur, w)); cur, w, mode = [], BH + 5 * s, None
                cur.append(c); w += bw
            rows.append((mode, cur, w))
        gare = GARES.get(name) or GARES.get(P[pi][0])
        wg = tw(gare, "nunito-800", 18 * s) + 34 * s if gare else 0
        pad = 11 * s
        bw = max([wname, wg] + [r[2] for r in rows]) + 2 * pad
        bh = pad * 1.6 + len(lines_) * fs * 1.02 + len(rows) * (BH + 5 * s) + (24 * s if gare else 0) + 2 * s
        return dict(pi=pi, name=lines_, fs=fs, term=term, rows=rows, gare=gare, w=bw, h=bh, pad=pad)
    def tangent(pt):
        d = LINEU.project(Point(pt)); a = LINEU.interpolate(max(0, d - 25)); b = LINEU.interpolate(d + 25)
        return math.atan2(b.y - a.y, b.x - a.x)
    order_pi = sorted(stopsP, key=lambda pi: (0 if nice_name(P[pi][0]) in tn else 1, -len(corres(pi, ri)), order_q.get(pi, 999)))
    placed_names = set()
    for pi in order_pi:
        nm = nice_name(P[pi][0])
        if nm in placed_names: continue
        placed_names.add(nm)
        dots = [d for pj in stopsP if nice_name(P[pj][0]) == nm for d in stopsP[pj]]
        ax = sum(d[0] for d in dots) / len(dots); ay = sum(d[1] for d in dots) / len(dots)
        bc = box_content(pi); bw, bh = bc["w"], bc["h"]
        th = tangent((ax, ay))
        best = None
        for relax in (0, 1, 2):
            dists = [34, 60, 95, 140, 195, 260] if relax < 2 else [330, 420, 520]
            for dd in dists:
                for k in range(24):
                    ang = k * math.pi / 12
                    ux, uy = math.cos(ang), math.sin(ang)
                    # distance du centre au bord de la boîte dans cette direction
                    e = min(bw / 2 / max(abs(ux), 1e-6), bh / 2 / max(abs(uy), 1e-6))
                    cx, cy = ax + ux * (dd * s + e), ay + uy * (dd * s + e)
                    r = (cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2)
                    if not occ.inside(r): continue
                    if occ.hits(r, ("box", "dot", "line", "tram" if relax == 0 else "x")): continue
                    # trait de rappel
                    lx, ly = cx - ux * e, cy - uy * e
                    cross = 0
                    for t in (0.35, 0.6, 0.85):
                        qx, qy = ax + (lx - ax) * t, ay + (ly - ay) * t
                        cross += occ.hits((qx - 2, qy - 2, qx + 2, qy + 2), ("box",)) * 100
                        cross += occ.hits((qx - 2, qy - 2, qx + 2, qy + 2), ("line",)) * (30 if t > 0.5 else 4)
                    if relax == 0 and cross >= 100: continue
                    perp = abs(math.cos(ang - th))
                    cost = dd * 1.0 + perp * 45 + cross + relax * 200
                    if best is None or cost < best[0]: best = (cost, r, (lx, ly))
            if best: break
        if best is None:
            cx, cy = ax + 80, ay - 80
            best = (0, (cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2), (cx - bw / 2, cy))
        _, r, (lx, ly) = best
        occ.add(r, "box")
        if bc["term"]:
            h = 40 * s; _, bwid = badge(0, 0, ri, h, s); g = 8 * s
            cands = [(r[0], r[3] + g), (r[2] - bwid, r[3] + g), (r[2] + g, r[1]), (r[0] - bwid - g, r[1]), (r[0], r[1] - h - g), (r[2] - bwid, r[1] - h - g), (r[2] + g, r[3] - h), (r[0] - bwid - g, r[3] - h)]
            cands.sort(key=lambda c: math.dist((c[0] + bwid / 2, c[1] + h / 2), (ax, ay)))
            for bx, by in cands:
                rr = (bx, by, bx + bwid, by + h)
                if occ.inside(rr) and not occ.hits(rr, ("box", "line", "dot", "tram")):
                    occ.add(rr, "box"); bc["badge"] = (bx, by); break
        for t in (0.3, 0.6, 0.9):
            qx, qy = ax + (lx - ax) * t, ay + (ly - ay) * t
            occ.add((qx - 3, qy - 3, qx + 3, qy + 3), "lead")
        boxes.append((bc, r, (ax, ay), (lx, ly), dots))

    # ---------------- noms de rues le long de la ligne (gras, comme sur le plan officiel)
    def straight_runs(pts, maxdev=9):
        runs = []
        n = len(pts); i = 0
        segs = [(pts[k], pts[k + 1]) for k in range(n - 1) if math.dist(pts[k], pts[k + 1]) > 0.5]
        while i < len(segs):
            a0 = math.atan2(segs[i][1][1] - segs[i][0][1], segs[i][1][0] - segs[i][0][0]); j = i; L = 0
            while j < len(segs):
                a = math.atan2(segs[j][1][1] - segs[j][0][1], segs[j][1][0] - segs[j][0][0])
                dv = abs((math.degrees(a - a0) + 180) % 360 - 180)
                if dv > maxdev: break
                L += math.dist(*segs[j]); j += 1
            if j == i: j = i + 1; L = math.dist(*segs[i])
            runs.append((L, segs[i][0], segs[j - 1][1])); i = j
        return runs
    def text_cells(cx, cy, ang, w, h):
        cells = []; n = max(1, int(w // (h * 0.9)))
        for k in range(n + 1):
            f = k / n - 0.5
            x, y = cx + math.cos(ang) * f * w, cy + math.sin(ang) * f * w
            cells.append((x - h / 2, y - h / 2, x + h / 2, y + h / 2))
        return cells
    def rot_text(cx, cy, ang, text, fam, wt, size, fill, ls=0, halo=True, italic=False):
        deg = math.degrees(ang)
        if deg > 90: deg -= 180
        if deg < -90: deg += 180
        hl = f' stroke="#fff" stroke-width="{size*0.28:.1f}" stroke-linejoin="round" paint-order="stroke"' if halo else ""
        st = ' font-style="italic"' if italic else ""
        return (f'<text transform="translate({cx:.1f} {cy:.1f}) rotate({deg:.2f})" y="{size*0.35:.1f}" text-anchor="middle" font-family="{fam}" '
                f'font-weight="{wt}" font-size="{size:.1f}" letter-spacing="{ls:.1f}" fill="{fill}"{hl}{st}>{esc(text)}</text>')
    def short_street(n):
        return n.replace("Boulevard", "Bd").replace("Avenue", "Av.") if len(n) > 22 else n
    RANK = {"primary": 6, "trunk": 6, "secondary": 5, "tertiary": 4, "unclassified": 2, "residential": 2, "living_street": 1, "pedestrian": 1}
    byname = collections.defaultdict(list); bcls = {}
    for cls, name, pts in roads:
        if not name or len(pts) < 2: continue
        byname[name].append(LineString(pts))
        if RANK.get(cls, 0) >= RANK.get(bcls.get(name), 0): bcls[name] = cls
    roadsU = []
    for name, ls in byname.items():
        mg = linemerge(MultiLineString(ls)) if len(ls) > 1 else ls[0]
        for g in getattr(mg, "geoms", [mg]): roadsU.append((bcls.get(name, "residential"), name, list(g.coords)))
    along = collections.defaultdict(float); alongpts = collections.defaultdict(list)
    for cls, name, pts in roadsU:
        L = LineString(pts) if len(pts) > 1 else None
        if L is None: continue
        near = L.intersection(LINEU.buffer(LW * 0.9 + 6))
        for g in getattr(near, "geoms", [near]):
            if g.geom_type == "LineString" and g.length > 40:
                along[name] += g.length; alongpts[name].append(list(g.coords))
    label_line_names = set()
    if urban:
        for name, L in sorted(along.items(), key=lambda x: -x[1]):
            if L < 120: continue
            text = short_street(name); fs = 18 * s
            w = tw(text, "nunito-800", fs, 1.2 * s) + 16
            best = None
            for pts in alongpts[name]:
                for rl, a, b in straight_runs(pts, 16):
                    if rl < w + 20: continue
                    ang = math.atan2(b[1] - a[1], b[0] - a[0])
                    mx, my = (a[0] + b[0]) / 2, (a[1] + b[1]) / 2
                    for side in (-1, 1):
                        off = LW / 2 + fs * 0.9
                        cx, cy = mx - math.sin(ang) * off * side, my + math.cos(ang) * off * side
                        cells = text_cells(cx, cy, ang, w, fs * 0.9)
                        if any(occ.hits(c, ("box", "dot", "lead", "tlab", "tram")) for c in cells): continue
                        if any(not occ.inside(c) for c in cells): continue
                        pen = sum(1 for c in cells if LINEU.distance(Point((c[0] + c[2]) / 2, (c[1] + c[3]) / 2)) < LW / 2 + fs * 0.42)
                        if pen > 0: continue
                        if best is None or pen - rl / 1000 < best[0]: best = (pen - rl / 1000, cx, cy, ang, cells)
            if best:
                _, cx, cy, ang, cells = best
                for c in cells: occ.add(c, "tlab")
                out["top"].append(rot_text(cx, cy, ang, text, "Nunito", 800, fs, INK, 1.2 * s, halo=False))
                label_line_names.add(name)

    # ---------------- nom de la ligne sur le trait
    lab = []
    Ltot = sum(LineString(p).length for p in lp)
    for pts in lp:
        Lg = LineString(pts)
        if Lg.length < 300: continue
        n = max(1, int(Lg.length // 1100))
        for k in range(n):
            for f0 in [(k + 0.5) / n + dv for dv in (0, 0.08, -0.08, 0.16, -0.16)]:
                if not 0.05 < f0 < 0.95: continue
                c = Lg.interpolate(f0 * Lg.length)
                a, b = Lg.interpolate(f0 * Lg.length - 30), Lg.interpolate(f0 * Lg.length + 30)
                ang = math.atan2(b.y - a.y, b.x - a.x)
                if abs(math.dist((a.x, a.y), (b.x, b.y)) - 60) > 3: continue
                r = (c.x - 30, c.y - 30, c.x + 30, c.y + 30)
                if occ.hits(r, ("dot", "box", "tlab", "lab", "tram")): continue
                occ.add(r, "lab")
                if any(math.dist((c.x, c.y), (x, y)) < 30 for x, y, _ in arrows):
                    arrows = [ar for ar in arrows if math.dist((c.x, c.y), (ar[0], ar[1])) >= 30]
                lab.append(rot_text(c.x, c.y, ang, code, "Nunito", 900, LW * (0.6 if pts in singlepts else 0.9), route["t"], 0, halo=False, italic=True))
                break
    out["line"] += lab
    for x, y, ang in arrows:
        sz = LW * 0.3
        out["line"].append(f'<path transform="translate({x:.1f} {y:.1f}) rotate({ang:.1f})" d="M{sz:.1f} 0L{-sz*0.8:.1f} {-sz*0.85:.1f}V{sz*0.85:.1f}Z" fill="{route["t"]}"/>')

    # stations de tram (plans de bus) : repère blanc et nom
    if code not in TRAMS:
        mine = {nice_name(b[0]["name"][0]) for b in boxes} | {nice_name(P[pi][0]) for pi in stopsP}
        seenT = set()
        for t in TRAMS:
            for pi_ in kept_patterns(ROUTE[t])[:1]:
                for q in PAT[pi_][4]:
                    pp = P[qpole[q]]; nm = nice_name(pp[0])
                    if nm in seenT: continue
                    seenT.add(nm)
                    x, y = px(*m(pp[2], pp[1]))
                    if not (20 < x < W - 20 and 20 < y < H - 20): continue
                    L = tramL[t]; d = L.project(Point(x, y)); c = L.interpolate(d)
                    a_, b_ = L.interpolate(max(0, d - 15)), L.interpolate(d + 15)
                    ang = math.degrees(math.atan2(b_.y - a_.y, b_.x - a_.x))
                    out["tram"].append(f'<rect transform="translate({c.x:.1f} {c.y:.1f}) rotate({ang+90:.1f})" x="{-15*s:.1f}" y="{-7*s:.1f}" width="{30*s:.1f}" height="{14*s:.1f}" rx="{7*s:.1f}" fill="#fff" stroke="{INK}" stroke-width="{3*s:.1f}"/>')
                    if nm in mine: continue
                    fs = 26 * s; w = tw(nm, "nunito-900", fs)
                    nx, ny = -math.sin(math.radians(ang)), math.cos(math.radians(ang))
                    for sd in (1, -1):
                        ex, ey = nx * sd, ny * sd
                        dd = 24 * s + abs(ex) * w / 2 + abs(ey) * fs * 0.55
                        tx, ty = c.x + ex * dd, c.y + ey * dd
                        rr = (tx - w / 2, ty - fs * 0.55, tx + w / 2, ty + fs * 0.5)
                        if occ.inside(rr) and not occ.hits(rr, ("box", "dot", "lead", "tlab", "line", "lab", "name", "place", "tram")):
                            occ.add(rr, "place")
                            out["names"].append(f'<text x="{tx:.1f}" y="{ty+fs*0.35:.1f}" text-anchor="middle" font-family="Nunito" font-weight="900" font-size="{fs:.1f}" fill="{INK}" stroke="#fff" stroke-width="{fs*0.2:.1f}" paint-order="stroke">{esc(nm)}</text>')
                            break
    # ---------------- autres noms de rue (gris)
    if urban:
        seen = collections.defaultdict(list)
        cand = []
        imp = {"primary": 6, "secondary": 5, "tertiary": 4, "trunk": 5, "unclassified": 2, "residential": 2, "living_street": 1, "pedestrian": 1}
        for cls, name, pts in roadsU:
            if cls not in imp or name in label_line_names: continue
            if not onpage(pts, -40): continue
            for rl, a, b in straight_runs(pts, 7):
                cand.append((imp[cls] * 200 + rl, cls, name, a, b, rl))
        cand.sort(key=lambda c: -c[0])
        for _, cls, name, a, b, rl in cand:
            text = name; fs = 19 * s * (1.05 if imp[cls] >= 4 else 1)
            w = tw(text, "barlow-condensed-500", fs, 1.1 * s) + 10
            if rl < w + 24:
                text = short_street(name)
                w = tw(text, "barlow-condensed-500", fs, 1.1 * s) + 10
                if rl < w + 24: continue
            mx, my = (a[0] + b[0]) / 2, (a[1] + b[1]) / 2
            if any(math.dist((mx, my), o) < 700 for o in seen[name]): continue
            ang = math.atan2(b[1] - a[1], b[0] - a[0])
            cells = text_cells(mx, my, ang, w, fs * 0.95)
            if any(not occ.inside(c, 4) for c in cells): continue
            if any(occ.hits(c, ("box", "dot", "lead", "tlab", "line", "lab", "tram", "name")) for c in cells): continue
            for c in cells: occ.add(c, "name")
            seen[name].append((mx, my))
            out["names"].append(rot_text(mx, my, ang, text, "Barlow Condensed", 500, fs, "#8a8a8a", 1.1 * s, halo=False))
    # villages / quartiers
    pl_ok = ("suburb", "quarter", "town", "city", "village") if urban else ("town", "city", "village")
    for kind, name, (x, y) in sorted(places, key=lambda p: ["city", "town", "suburb", "village", "quarter", "neighbourhood", "hamlet"].index(p[0]) if p[0] in ["city", "town", "suburb", "village", "quarter", "neighbourhood", "hamlet"] else 9):
        if kind not in pl_ok or not name or re.search(r'\d', name): continue
        if kind == "city" and urban: continue
        fs = (27 if kind in ("suburb", "town") else 24) * s
        w = tw(name, "nunito-800", fs); r = (x - w / 2, y - fs * 0.7, x + w / 2, y + fs * 0.5)
        if not occ.inside(r) or occ.hits(r, ("box", "dot", "lead", "tlab", "line", "lab", "tram", "name", "place")): continue
        occ.add(r, "place")
        out["names"].append(f'<text x="{x:.1f}" y="{y:.1f}" text-anchor="middle" font-family="Nunito" font-weight="800" font-size="{fs:.1f}" fill="#3c3c3b" stroke="#fff" stroke-width="{fs*0.22:.1f}" paint-order="stroke">{esc(name)}</text>')
    # parcs nommés
    for k, name, pts in greens:
        if not name or not k.startswith("park:park"): continue
        poly = LineString(pts + [pts[0]]) if len(pts) > 2 else None
        if poly is None or poly.length < 500: continue
        cx = sum(p[0] for p in pts) / len(pts); cy = sum(p[1] for p in pts) / len(pts)
        fs = 18 * s; ln = wrap_name(name, 16); w = max(tw(l, "nunito-700", fs) for l in ln)
        r = (cx - w / 2, cy - fs, cx + w / 2, cy + fs * len(ln))
        if not occ.inside(r) or occ.hits(r, ("box", "dot", "lead", "tlab", "line", "lab", "tram", "name", "place")): continue
        occ.add(r, "place")
        out["names"].append(f'<text x="{cx:.1f}" y="{cy:.1f}" text-anchor="middle" font-family="Nunito" font-weight="700" font-size="{fs:.1f}" fill="#7cae3c">' +
                            "".join(f'<tspan x="{cx:.1f}" dy="{0 if i == 0 else fs*1.05:.1f}">{esc(l)}</tspan>' for i, l in enumerate(ln)) + "</text>")

    # ---------------- lieux (pictos bruns)
    KEEP = {0: "adm", 1: "cul", 11: "mus", 29: "ens", 64: "ens", 48: "ens", 52: "ens", 59: "san", 32: "cul", 55: "cul",
            51: "cul", 65: "cul", 53: "spo", 66: "spo", 31: "spo", 60: "spo", 33: "mus", 4: "mus", 58: "com", 56: "cul", 67: "spo", 6: "mus"}
    if urban:
        lieux = []
        for row in LIEUX["l"]:
            k = row[1]
            if k not in KEEP: continue
            x, y = px(*m(row[4], row[3]))
            if not (40 < x < W - 40 and 40 < y < H - 40): continue
            dl = LINEU.distance(Point(x, y))
            if dl > 420: continue
            lieux.append((dl, row[0], KEEP[k], x, y))
        lieux.sort()
        for dl, name, cat, x, y in lieux:
            if len(name) > 40: continue
            fs = 17 * s; ln = wrap_name(name, 20); w = max(tw(l, "nunito-600", fs) for l in ln)
            ic = 26 * s
            r = (x - ic / 2 - 2, y - ic / 2 - 2, x + ic / 2 + 6 + w, y + max(ic / 2, fs * (len(ln) - 0.4)) + 2)
            if not occ.inside(r) or occ.hits(r, ("box", "dot", "lead", "tlab", "line", "lab", "tram", "name", "place", "poi")): continue
            occ.add((r[0] - 40, r[1] - 30, r[2] + 40, r[3] + 30), "poi")
            out["poi"].append(poi_icon(x, y, ic, cat))
            ty = y - (len(ln) - 1) * fs * 0.5 + fs * 0.35
            out["poi"].append(f'<text x="{x+ic/2+6:.1f}" y="{ty:.1f}" font-family="Nunito" font-weight="600" font-size="{fs:.1f}" fill="#3c3c3b">' +
                              "".join(f'<tspan x="{x+ic/2+6:.1f}" dy="{0 if i == 0 else fs*1.05:.1f}">{esc(l)}</tspan>' for i, l in enumerate(ln)) + "</text>")

    # ---------------- points d'arrêt, terminus, boîtes
    top = out["top"]
    for bc, r, (ax, ay), (lx, ly), dots in boxes:
        top.append(f'<path d="M{ax:.1f} {ay:.1f}L{lx:.1f} {ly:.1f}" stroke="{INK}" stroke-width="{2.2*s:.1f}"/>')
        if len(dots) > 1:
            for d1 in dots:
                top.append(f'<path d="M{ax:.1f} {ay:.1f}L{d1[0]:.1f} {d1[1]:.1f}" stroke="{INK}" stroke-width="{1.6*s:.1f}" stroke-dasharray="{4*s:.1f} {4*s:.1f}"/>')
    for bc, r, (ax, ay), (lx, ly), dots in boxes:
        for (x, y) in dots:
            if bc["term"]:
                th = math.degrees(tangent((x, y))); z = 17 * s
                top.append(f'<rect transform="translate({x:.1f} {y:.1f}) rotate({th:.1f})" x="{-z:.1f}" y="{-z:.1f}" width="{2*z:.1f}" height="{2*z:.1f}" rx="{6*s:.1f}" fill="#fff" stroke="{INK}" stroke-width="{4*s:.1f}"/>')
            else:
                top.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{8.5*s:.1f}" fill="#fff" stroke="{INK}" stroke-width="{4*s:.1f}"/>')
    for bc, r, a, l, dots in boxes:
        x0, y0, x1, y1 = r; pad = bc["pad"]; fs = bc["fs"]
        top.append(f'<rect x="{x0:.1f}" y="{y0:.1f}" width="{x1-x0:.1f}" height="{y1-y0:.1f}" rx="{13*s:.1f}" fill="#fff" stroke="{INK}" stroke-width="{2.6*s:.1f}"/>')
        y = y0 + pad * 0.7
        for ln in bc["name"]:
            y += fs * 0.98
            top.append(f'<text x="{x0+pad:.1f}" y="{y:.1f}" font-family="Nunito" font-weight="900" font-size="{fs:.1f}" fill="{INK}">{esc(ln)}</text>')
        y += fs * 0.3
        for mode, items, _ in bc["rows"]:
            x = x0 + pad
            if mode: top.append(picto(x, y, BH, mode))
            x += BH + 5 * s
            for c in items:
                o, w = badge(x, y, c, BH, s); top.append(o); x += w + 4 * s
            y += BH + 5 * s
        if bc["gare"]:
            top.append(train_icon(x0 + pad, y + 1 * s, 20 * s))
            top.append(f'<text x="{x0+pad+26*s:.1f}" y="{y+17*s:.1f}" font-family="Nunito" font-weight="800" font-size="{18*s:.1f}" fill="{BRAND}">{esc(bc["gare"])}</text>')
    for bc, r, a, l, dots in boxes:
        if bc.get("badge"):
            o, w = badge(0, 0, ri, 40 * s, s)
            top.append(f'<g transform="translate({bc["badge"][0]:.1f} {bc["badge"][1]:.1f})">{o}</g>')

    # ---------------- page
    attrib = "Plan généré à partir des données Grand Reims Mobilités (GTFS) · Fond © les contributeurs d'OpenStreetMap"
    svg = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">',
           f'<rect width="{W}" height="{H}" fill="#fbfbfa"/>']
    for k in ("bg", "roads", "rail", "names", "poi", "tram", "line", "top"):
        svg.append(f'<g id="{k}">' + "".join(out[k]) + "</g>")
    svg.append(f'<text x="{W-16}" y="{H-14}" text-anchor="end" font-family="Barlow Condensed" font-weight="500" font-size="{15*max(s,0.9):.1f}" fill="#9a9a9a">{esc(attrib)}</text>')
    svg.append("</svg>")
    return "".join(svg), W, H


def poi_icon(x, y, h, cat):
    o = f'<rect x="{x-h/2:.1f}" y="{y-h/2:.1f}" width="{h:.1f}" height="{h:.1f}" rx="{h*0.24:.1f}" fill="#6e5530"/>'
    u = h / 26
    g = {
        "mus": '<path d="M-7 -3L0 -7L7 -3ZM-6 -2V5M-2 -2V5M2 -2V5M6 -2V5M-8 6H8" fill="#fff" stroke="#fff" stroke-width="1.6"/>',
        "ens": '<path d="M-8 -2L0 -6L8 -2L0 2Z" fill="#fff"/><path d="M-5 0V4Q0 7 5 4V0" fill="none" stroke="#fff" stroke-width="1.8"/>',
        "san": '<path d="M-2.5 -7H2.5V-2.5H7V2.5H2.5V7H-2.5V2.5H-7V-2.5H-2.5Z" fill="#fff"/>',
        "spo": '<circle r="6.5" fill="none" stroke="#fff" stroke-width="1.8"/><path d="M-6.5 0H6.5M0 -6.5Q-4 0 0 6.5M0 -6.5Q4 0 0 6.5" fill="none" stroke="#fff" stroke-width="1.4"/>',
        "adm": '<path d="M-7 -1L0 -7L7 -1V7H-7Z" fill="#fff"/><rect x="-2" y="2" width="4" height="5" fill="#6e5530"/>',
        "cul": '<path d="M-6 7V-1L0 -7L6 -1V7Z" fill="#fff"/><rect x="-2" y="1" width="4" height="6" rx="2" fill="#6e5530"/>',
        "com": '<path d="M-7 -3H7L6 7H-6Z" fill="#fff"/><path d="M-3 -3V-5Q0 -8 3 -5V-3" fill="none" stroke="#fff" stroke-width="1.6"/>',
    }[cat]
    return o + f'<g transform="translate({x:.1f} {y:.1f}) scale({u:.3f})">{g}</g>'


def train_icon(x, y, h):
    u = h / 20
    return (f'<g transform="translate({x:.1f} {y:.1f}) scale({u:.3f})" fill="none" stroke="{BRAND}" stroke-width="2" stroke-linejoin="round">'
            '<rect x="3" y="1" width="14" height="14" rx="3"/><path d="M3 8H17M6 15L4 19M14 15L16 19"/></g>')


if __name__ == "__main__":
    os.makedirs(os.path.join(HERE, "out"), exist_ok=True)
    for code in sys.argv[1:]:
        svg, W, H = build(code)
        fn = os.path.join(HERE, "out", f"ligne-{code.lower()}.svg")
        open(fn, "w").write(svg)
        print(code, W, H, round(len(svg) / 1e6, 1), "Mo")
