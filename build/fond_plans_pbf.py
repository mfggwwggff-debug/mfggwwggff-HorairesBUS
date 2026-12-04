"""Essai plans de ligne : fond OSM tiré d'un extrait Geofabrik (osmium export → GeoJSON seq).
Usage : python3 build/fond_plans_pbf.py fond.geojsonseq  → build/fond-plans.json.gz (même format que fond_plans.py).
Données © les contributeurs d'OpenStreetMap (ODbL).
"""
import gzip, json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
U = (49.195, 3.955, 49.300, 4.130)
MAJOR = {"motorway", "trunk", "primary", "secondary", "tertiary"}
HU = MAJOR | {"unclassified", "residential", "living_street", "pedestrian", "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link"}
GREEN_L = {"grass", "recreation_ground", "cemetery", "forest", "meadow", "allotments", "village_green"}
LEIS = {"park", "garden", "pitch", "golf_course", "recreation_ground", "stadium"}


def kind(t):
    if "highway" in t: return "h:" + t["highway"]
    if "railway" in t: return "r:" + t["railway"] + (":tun" if t.get("tunnel") else "")
    if "waterway" in t: return "ww:" + t["waterway"]
    if t.get("natural") == "water": return "water"
    if t.get("leisure") in LEIS: return "park:" + t["leisure"]
    if t.get("landuse") in GREEN_L: return "green:" + t["landuse"]
    if t.get("natural") in ("wood", "scrub"): return "green:wood"
    if "place" in t: return "place:" + t["place"]
    return None


def inU(c):
    return any(U[0] <= c[i + 1] / 1e5 <= U[2] and U[1] <= c[i] / 1e5 <= U[3] for i in range(0, len(c), 2))


u, w = [], []
for line in open(sys.argv[1], encoding="utf-8"):
    line = line.strip().lstrip("\x1e")
    if not line: continue
    f = json.loads(line); t = f.get("properties") or {}; g = f.get("geometry") or {}
    k = kind(t)
    if not k: continue
    name = t.get("name", "")
    if g["type"] == "Point": rings = [[g["coordinates"]]]
    elif g["type"] == "LineString": rings = [g["coordinates"]]
    elif g["type"] == "MultiLineString": rings = g["coordinates"]
    elif g["type"] == "Polygon": rings = g["coordinates"][:1]
    elif g["type"] == "MultiPolygon": rings = [p[0] for p in g["coordinates"]]
    else: continue
    for r in rings:
        c = []
        for p in r: c += [round(p[0] * 1e5), round(p[1] * 1e5)]
        if k.startswith("place:"):
            if t["place"] in ("suburb", "quarter", "neighbourhood") and inU(c): u.append([k, name, c])
            elif t["place"] in ("village", "town", "city", "hamlet"): (u if inU(c) else w).append([k, name, c]); w.append([k, name, c]) if inU(c) else None
            continue
        if k.startswith("h:"):
            hw = k[2:]
            if hw in MAJOR: (u if inU(c) else w).append([k, name, c])
            elif hw in HU and inU(c): u.append([k, name, c])
            continue
        if k.startswith("r:"):
            if t["railway"] in ("rail", "tram", "light_rail"): (u if inU(c) else w).append([k, name, c])
            continue
        if k.startswith("ww:"):
            if t["waterway"] in ("river", "canal"): (u if inU(c) else w).append([k, name, c])
            continue
        (u if inU(c) else w).append([k, name, c])
print("urbain :", len(u), "grand Reims :", len(w))
with gzip.open(os.path.join(HERE, "fond-plans.json.gz"), "wt", encoding="utf-8") as fh:
    json.dump({"src": "© les contributeurs d'OpenStreetMap (ODbL)", "u": u, "w": w}, fh, ensure_ascii=False, separators=(",", ":"))
