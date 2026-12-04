import json
D = json.load(open('/home/claude/mfggwwggff-horairesbus/build/data.json'))
def shape(i):
    f = D['SH'][i]; o = []; x = y = 0
    for k in range(0, len(f), 2):
        x += f[k]; y += f[k+1]; o.append((x/1e5, y/1e5))  # lon, lat
    return o
R = D['R']; PAT = D['PAT']; Q = D['Q']; P = D['P']
qpole = {}
for pi, p in enumerate(P):
    for q in p[3]: qpole[q] = pi
