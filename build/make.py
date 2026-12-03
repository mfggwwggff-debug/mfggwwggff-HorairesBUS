"""Reconstruit index.html à partir d'un GTFS (dossier décompressé ou .zip).
Usage : python build/make.py chemin/vers/gtfs.zip
        python build/make.py --data   (sans retraiter le GTFS : réutilise build/data.json)
        python build/make.py --data --test   (version d'essai dans test/index.html, la page normale ne bouge pas)
"""
import sys, os, zipfile, tempfile, subprocess, json

here = os.path.dirname(os.path.abspath(__file__))
root = os.path.dirname(here)
args = [a for a in sys.argv[1:] if a != "--test"]
test = "--test" in sys.argv[1:]
src = args[0]
data = os.path.join(here, "data.json")
if src != "--data":
    if src.endswith(".zip"):
        tmp = tempfile.mkdtemp()
        zipfile.ZipFile(src).extractall(tmp)
        src = tmp
    subprocess.run([sys.executable, os.path.join(here, "prep.py"), src, data], check=True)

HEAD = """<meta name="theme-color" content="#ea5a14">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Horaires">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="manifest.webmanifest">
<link rel="apple-touch-icon" href="apple-touch-icon.png">
<link rel="icon" type="image/png" href="icon-192.png">"""

t = open(os.path.join(here, "template.html"), encoding="utf-8").read()
d = open(data, encoding="utf-8").read()
# #77 : correspondances à pied mesurées par les rues (pietons.json, relevé par build/pietons.py)
pf = os.path.join(root, "pietons.json")
if os.path.exists(pf):
    sys.path.insert(0, here); import pieton_fp
    D0 = json.loads(d); nfp = pieton_fp.adjust(D0, pf)
    d = json.dumps(D0, ensure_ascii=False, separators=(",", ":"))
    print(f"correspondances à pied par les rues : {nfp}", file=sys.stderr)
d = d.replace("</", "<\\/")
e = "\n".join(open(os.path.join(here, f), encoding="utf-8").read() for f in ("engine.js", "rt.js", "assets.js"))
# #28 : correspondances par position dans le tram et le BHNS (build/corres.json, tiré du tableau Corres.xlsx par build/corres.py)
cf = os.path.join(here, "corres.json")
co = json.dumps(json.load(open(cf, encoding="utf-8")), ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/") if os.path.exists(cf) else "null"
t = t.replace("/*__CORRES__*/null", co, 1)
# #76 : plan de la SUB (build/sub-plan.json) pour la SUB non planifiée
sf = os.path.join(here, "sub-plan.json")
t = t.replace("/*__SUBPLAN__*/null", json.dumps(json.load(open(sf, encoding="utf-8")), ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/") if os.path.exists(sf) else "null", 1)
t = t.replace("/*__MAP__*/", open(os.path.join(here, "map.js"), encoding="utf-8").read(), 1).replace("<!--__HEAD__-->", HEAD, 1).replace("__DATA__", d, 1).replace("/*__ENGINE__*/", e, 1)
# #39 : feux tricolores (build/feux.json, relevés dans OpenStreetMap par build/feux.py)
ff = os.path.join(here, "feux.json")
t = t.replace("/*__FEUX__*/null", open(ff, encoding="utf-8").read().strip() if os.path.exists(ff) else "null", 1)
out = os.path.join(root, "index.html")
if test:
    # même page, servie depuis test/ : les fichiers partagés sont un dossier plus haut
    for a, b in (('href="manifest.webmanifest"', 'href="../manifest.webmanifest"'), ('href="apple-touch-icon.png"', 'href="../apple-touch-icon.png"'),
                 ('"icon-192.png"', '"../icon-192.png"'), ('"info-trafic.json?v="', '"../info-trafic.json?v="'), ('"deviations.json?v="', '"../deviations.json?v="'),
                 ('"plans/', '"../plans/'), ('fetch("pietons.json")', 'fetch("../pietons.json")'), ("'plans/", "'../plans/"), ('"poles/', '"../poles/'), ('register("sw.js")', 'register("../sw.js")')):
        t = t.replace(a, b)
    t = t.replace("<title>", "<title>[TEST] ", 1)
    os.makedirs(os.path.join(root, "test"), exist_ok=True)
    out = os.path.join(root, "test", "index.html")
open(out, "w", encoding="utf-8").write(t)
feed = json.loads(open(data, encoding="utf-8").read())["feed"]
if not test:
    # #46 : liste des courses par calendrier, relue par le service d'alertes pour vérifier que le temps réel
    # correspond bien aux horaires (page admin/, alerte de panne)
    D = json.loads(open(data, encoding="utf-8").read())
    if D.get("TI"):
        by = {}
        for pi, pat in enumerate(D["PAT"]):
            for t, code in zip(pat[5], D["TI"]["t"][pi].split(" ")):
                by.setdefault(t[0], []).append(code)
        # 19 nov. : plages où des courses roulent, par calendrier, en tranches de 5 min sur 30 h (0 h → 6 h le
        # lendemain) : le service d'alertes repère un flux vide ou injoignable alors que des bus devraient rouler
        w = [bytearray(b"0" * 360) for _ in D["S"]]
        for pat in D["PAT"]:
            for tr in pat[5]:
                a0, a1 = tr[2], tr[2] + sum(tr[3:])
                for s in range(max(0, a0 // 5), min(359, a1 // 5) + 1):
                    w[tr[0]][s] = 49
        ref = {"v": feed.get("version"), "d0": D["d0"], "nd": D["nd"], "S": D["S"], "suf": D["TI"]["suf"],
               "t": [" ".join(by.get(i, [])) for i in range(len(D["S"]))], "w": [x.decode() for x in w]}
        open(os.path.join(root, "rt-ref.json"), "w", encoding="utf-8").write(json.dumps(ref, ensure_ascii=False, separators=(",", ":")))
print(os.path.relpath(out, root), "reconstruit :", feed)
