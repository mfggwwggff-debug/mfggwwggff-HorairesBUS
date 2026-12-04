"""Essai plans de ligne : fond de carte tiré d'OpenStreetMap (rues, parcs, eau, voies ferrées, quartiers).

Écrit build/fond-plans.json.gz : { "u": [...], "w": [...] }
  - u : zone urbaine de Reims, toutes les rues (jusqu'aux rues résidentielles) ;
  - w : grand Reims (lignes Express), routes principales seulement.
Chaque objet : [type, nom, [lon, lat, lon, lat, ...]] (coordonnées en 1e-5 degré).
Données © les contributeurs d'OpenStreetMap (ODbL).
"""
import gzip, json, os, sys, time, urllib.parse, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
SERVERS = ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter",
           "https://maps.mail.ru/osm/tools/overpass/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]
U = (49.195, 3.955, 49.300, 4.130)
W = (49.140, 3.660, 49.405, 4.390)


def run(q):
    body = urllib.parse.urlencode({"data": q}).encode()
    last = None
    for attempt in range(4):
        for url in SERVERS:
            try:
                req = urllib.request.Request(url, data=body, headers={"User-Agent": "HorairesGrandReims/1.0 (plans de ligne)"})
                with urllib.request.urlopen(req, timeout=240) as r:
                    j = json.loads(r.read().decode("utf-8", "replace"))
                if j.get("remark") and "error" in j["remark"].lower(): raise ValueError(j["remark"][:200])
                return j.get("elements", [])
            except Exception as e:
                last = f"{url} : {e}"; print(last, file=sys.stderr)
        time.sleep(20 * (attempt + 1))
    raise SystemExit(f"Overpass injoignable : {last}")


def bb(b): return f"({b[0]},{b[1]},{b[2]},{b[3]})"


def kind(t):
    if "highway" in t: return "h:" + t["highway"]
    if "railway" in t: return "r:" + t["railway"] + (":tun" if t.get("tunnel") else "")
    if "waterway" in t: return "ww:" + t["waterway"]
    if t.get("natural") == "water" or t.get("water"): return "water"
    if t.get("leisure") in ("park", "garden", "pitch", "golf_course", "recreation_ground", "sports_centre", "stadium"): return "park:" + t["leisure"]
    if t.get("landuse") in ("grass", "recreation_ground", "cemetery", "forest", "meadow", "vineyard", "allotments", "village_green"): return "green:" + t["landuse"]
    if t.get("natural") in ("wood", "scrub"): return "green:wood"
    if t.get("amenity") == "grave_yard": return "green:cemetery"
    if "building" in t: return "bld"
    return "?"


def pack(els):
    out = []
    for e in els:
        t = e.get("tags", {})
        if e["type"] == "node":
            out.append(["place:" + t.get("place", "?"), t.get("name", ""), [round(e["lon"] * 1e5), round(e["lat"] * 1e5)]])
            continue
        geoms = []
        if e["type"] == "way" and "geometry" in e: geoms = [e["geometry"]]
        elif e["type"] == "relation":
            geoms = [m["geometry"] for m in e.get("members", []) if m.get("role") == "outer" and "geometry" in m]
        k = kind(t)
        for g in geoms:
            c = []
            for p in g: c += [round(p["lon"] * 1e5), round(p["lat"] * 1e5)]
            out.append([k, t.get("name", ""), c])
    return out


HU = "motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|pedestrian|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link|service"
q_u = f"""[out:json][timeout:200][maxsize:1073741824];
(
 way["highway"~"^({HU})$"]["service"!~"."]{bb(U)};
 way["railway"~"^(rail|tram|light_rail)$"]{bb(U)};
 way["waterway"~"^(river|canal)$"]{bb(U)};
 nwr["natural"="water"]{bb(U)};
 nwr["leisure"~"^(park|garden|pitch|golf_course|recreation_ground|stadium)$"]{bb(U)};
 nwr["landuse"~"^(grass|recreation_ground|cemetery|forest|meadow|allotments|village_green)$"]{bb(U)};
 nwr["natural"~"^(wood|scrub)$"]{bb(U)};
 node["place"~"^(suburb|quarter|neighbourhood|village|town|city)$"]{bb(U)};
);
out geom qt;"""
q_w = f"""[out:json][timeout:200][maxsize:1073741824];
(
 way["highway"~"^(motorway|trunk|primary|secondary|tertiary)$"]{bb(W)};
 way["railway"="rail"]{bb(W)};
 way["waterway"~"^(river|canal)$"]{bb(W)};
 nwr["landuse"="forest"]{bb(W)};
 nwr["natural"="wood"]{bb(W)};
 node["place"~"^(village|town|city|hamlet)$"]{bb(W)};
);
out geom qt;"""
def tiles(b, n):
    la = [b[0] + (b[2] - b[0]) * i / n for i in range(n + 1)]; lo = [b[1] + (b[3] - b[1]) * i / n for i in range(n + 1)]
    return [(la[i], lo[j], la[i + 1], lo[j + 1]) for i in range(n) for j in range(n)]


def grab(qf, box, n):
    seen, out = set(), []
    for t in tiles(box, n):
        for e in run(qf(t)):
            k = (e["type"], e["id"])
            if k in seen: continue
            seen.add(k); out.append(e)
        print(" tuile", t, len(out), flush=True); time.sleep(5)
    return out


u = pack(grab(lambda t: q_u.replace(bb(U), bb(t)), U, 3)); print("urbain :", len(u))
w = pack(grab(lambda t: q_w.replace(bb(W), bb(t)), W, 2)); print("grand Reims :", len(w))
with gzip.open(os.path.join(HERE, "fond-plans.json.gz"), "wt", encoding="utf-8") as f:
    json.dump({"src": "© les contributeurs d'OpenStreetMap (ODbL)", "u": u, "w": w}, f, ensure_ascii=False, separators=(",", ":"))
