import sys, os, asyncio
from playwright.async_api import async_playwright
HERE = os.path.dirname(os.path.abspath(__file__))
FF = "node_modules/@fontsource"
CSS = "".join(f"@font-face{{font-family:'{fam}';font-weight:{w};src:url('{FF}/{d}/files/{d}-latin-{w}-normal.woff2')}}"
              for fam, d, w in [("Nunito", "nunito", 600), ("Nunito", "nunito", 700), ("Nunito", "nunito", 800), ("Nunito", "nunito", 900),
                                ("Barlow Condensed", "barlow-condensed", 500)])
CSS += "@font-face{font-family:'Nunito';font-weight:900;font-style:italic;src:url('node_modules/@fontsource/nunito/files/nunito-latin-900-italic.woff2')}"
async def main(files):
    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path="/usr/bin/google-chrome")
        for f in files:
            svg = open(f).read()
            import re
            W, H = map(int, re.search(r'width="(\d+)" height="(\d+)"', svg).groups())
            html = os.path.join(HERE, "_tmp.html")
            open(html, "w").write(f"<html><head><meta charset='utf-8'><style>{CSS} body{{margin:0}}</style></head><body>{svg}</body></html>")
            pg = await b.new_page(viewport={"width": W, "height": H})
            await pg.goto("file://" + html); await pg.evaluate("document.fonts.ready"); await pg.wait_for_timeout(300)
            out = f[:-4] + "-1.jpg"
            await pg.screenshot(path=out, type="jpeg", quality=82, full_page=False)
            await pg.close()
            from PIL import Image
            im = Image.open(out); im.thumbnail((520, 520)); im.save(f[:-4] + "-vignette.jpg", quality=78)
            print("ok", out)
        await b.close()
asyncio.run(main(sys.argv[1:]))
