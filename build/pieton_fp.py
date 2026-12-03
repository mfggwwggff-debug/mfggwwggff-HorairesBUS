"""#77 : temps de marche des correspondances entre quais (FP de data.json) recalculés par les rues.

prep.py les estime à vol d'oiseau × 1,25 ; si pietons.json (build/pietons.py) est là, make.py les remplace par
la distance réelle à pied (même allure de 70 m/min et même minute de marge qu'avant).
"""
import heapq, json, math, os

WALK = 70
KY = 111195
KX = KY * math.cos(math.radians(49.25))


def load(path):
    d = json.load(open(path, encoding="utf-8"))
    n = d["n"]; N = []
    a = b = 0
    for i in range(0, len(n), 2):
        a += n[i]; b += n[i + 1]; N.append((a / 1e5, b / 1e5))
    E, e, i = [], d["e"], 0
    while i < len(e):
        A, B, k = e[i], e[i] + e[i + 1], e[i + 2]; i += 3
        la, lo = round(N[A][0] * 1e5), round(N[A][1] * 1e5); pts = [N[A]]
        for _ in range(k):
            la += e[i]; lo += e[i + 1]; i += 2; pts.append((la / 1e5, lo / 1e5))
        pts.append(N[B]); E.append((A, B, pts))
    adj = [[] for _ in N]
    L = []
    for k, (A, B, pts) in enumerate(E):
        s = sum(math.hypot((pts[j + 1][0] - pts[j][0]) * KY, (pts[j + 1][1] - pts[j][1]) * KX) for j in range(len(pts) - 1))
        L.append(s); adj[A].append((B, s)); adj[B].append((A, s))
    grid = {}
    for k, (A, B, pts) in enumerate(E):
        for j in range(len(pts) - 1):
            for ci in range(math.floor(min(pts[j][0], pts[j + 1][0]) / 0.002), math.floor(max(pts[j][0], pts[j + 1][0]) / 0.002) + 1):
                for cj in range(math.floor(min(pts[j][1], pts[j + 1][1]) / 0.003), math.floor(max(pts[j][1], pts[j + 1][1]) / 0.003) + 1):
                    grid.setdefault((ci, cj), set()).add(k)
    return N, E, L, adj, grid


def snap(G, la, lo):
    N, E, L, adj, grid = G
    ci, cj = math.floor(la / 0.002), math.floor(lo / 0.003)
    best = None
    for i in range(ci - 1, ci + 2):
        for j in range(cj - 1, cj + 2):
            for k in grid.get((i, j), ()):
                pts, acc = E[k][2], 0
                for m in range(len(pts) - 1):
                    ax, ay = (pts[m][1] - lo) * KX, (pts[m][0] - la) * KY
                    bx, by = (pts[m + 1][1] - lo) * KX, (pts[m + 1][0] - la) * KY
                    dx, dy = bx - ax, by - ay; L2 = dx * dx + dy * dy; sl = math.sqrt(L2)
                    u = max(0, min(1, -(ax * dx + ay * dy) / L2)) if L2 else 0
                    dd = math.hypot(ax + u * dx, ay + u * dy)
                    if best is None or dd < best[2]: best = (k, acc + u * sl, dd)
                    acc += sl
    return best if best and best[2] <= 250 else None


def adjust(D, path):
    G = load(path)
    N, E, L, adj, grid = G
    Q = D["Q"]
    S = [snap(G, q[1], q[2]) for q in Q]
    n = 0
    for i, row in enumerate(D["FP"]):
        s = S[i]
        if not s: continue
        dist = {}
        h = [(s[1], E[s[0]][0]), (L[s[0]] - s[1], E[s[0]][1])]
        heapq.heapify(h)
        while h:
            d, x = heapq.heappop(h)
            if x in dist or d > 1500: continue
            dist[x] = d
            for y, l in adj[x]:
                if y not in dist: heapq.heappush(h, (d + l, y))
        for k in range(0, len(row), 2):
            t = S[row[k]]
            if not t: continue
            A, B, _ = E[t[0]]
            c = [abs(t[1] - s[1])] if t[0] == s[0] else []
            if A in dist: c.append(dist[A] + t[1])
            if B in dist: c.append(dist[B] + L[t[0]] - t[1])
            if not c: continue
            w = s[2] + min(c) + t[2]
            row[k + 1] = max(2, math.ceil(w / WALK) + 1); n += 1
    return n
