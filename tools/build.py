import json, re
from mtr import ST, LINES

R = lambda f: json.load(open(f'raw/{f}.json'))
stops, sidx, pats = [], {}, []

def add_stop(co, sid, name, lat, lng):
    k = (co, str(sid))
    if k not in sidx:
        sidx[k] = len(stops)
        stops.append([round(float(lat), 5), round(float(lng), 5), name, co, str(sid)])
    return sidx[k]

def clean(n):
    return re.sub(r'\s*\([A-Z]{1,3}\d{1,3}\)\s*', ' ', n or '').strip()

# KMB / LWB
kst = {s['stop']: s for s in R('kmb_stop')}
kroute = {(r['route'], r['bound'], r['service_type']): r for r in R('kmb_route')}
groups = {}
for x in R('kmb_routestop'):
    groups.setdefault((x['route'], x['bound'], x['service_type']), []).append(x)
for (route, bound, st), xs in groups.items():
    xs.sort(key=lambda x: int(x['seq']))
    idx = []
    for x in xs:
        s = kst.get(x['stop'])
        if s:
            idx.append(add_stop('KMB', x['stop'], clean(s['name_tc']), s['lat'], s['long']))
    r = kroute.get((route, bound, st))
    if len(idx) > 1 and r:
        pats.append({'co': 'KMB', 'r': route, 'd': r['dest_tc'], 'k': [bound, st], 's': idx})

# Citybus
cst = {s['stop']: s for s in R('ctb_stop')}
croute = {r['route']: r for r in R('ctb_route')}
for key, xs in R('ctb_routestop').items():
    route, dr = key.split('|')
    xs = sorted(xs, key=lambda x: int(x['seq']))
    idx = [add_stop('CTB', x['stop'], cst[x['stop']]['name_tc'].split(',')[0].strip(), cst[x['stop']]['lat'], cst[x['stop']]['long'])
           for x in xs if x['stop'] in cst]
    r = croute.get(route)
    if len(idx) > 1 and r:
        dest = r['dest_tc'] if dr == 'outbound' else r['orig_tc']
        pats.append({'co': 'CTB', 'r': route, 'd': dest, 'k': ['O' if dr == 'outbound' else 'I'], 's': idx})

# Green minibus
gco = R('gmb_stop')
grs = R('gmb_routestop')
for r in R('gmb_route'):
    for d in r['dirs']:
        xs = grs.get(f"{r['route_id']}|{d['seq']}", [])
        idx, seqs = [], []
        for x in xs:
            c = gco.get(str(x['stop_id']))
            if c:
                idx.append(add_stop('GMB', x['stop_id'], x['name_tc'].split(',')[0].strip(), c['latitude'], c['longitude']))
                seqs.append(x['stop_seq'])
        if len(idx) > 1:
            pats.append({'co': 'GMB', 'r': r['code'], 'd': d['dest'], 'k': [r['route_id'], d['seq'], seqs], 's': idx,
                         'x': r['desc'] if r['desc'] and r['desc'] != '正常班次' else None})

# New Lantao Bus
nrs = R('nlb_routestop')
for r in R('nlb_route'):
    xs = nrs.get(str(r['routeId']), [])
    idx = [add_stop('NLB', x['stopId'], x['stopName_c'], x['latitude'], x['longitude']) for x in xs]
    if len(idx) > 1:
        dest = r['routeName_c'].split('>')[-1].strip()
        pats.append({'co': 'NLB', 'r': r['routeNo'], 'd': dest, 'k': [r['routeId']], 's': idx})

# MTR
for code, (n, la, lo) in ST.items():
    add_stop('MTR', code, n + '站', la, lo)
for line, lname, seq in LINES:
    idx = [sidx[('MTR', c)] for c in seq]
    pats.append({'co': 'MTR', 'r': lname, 'd': ST[seq[-1]][0], 'k': [line, 'UP'], 's': idx})
    pats.append({'co': 'MTR', 'r': lname, 'd': ST[seq[0]][0], 'k': [line, 'DOWN'], 's': idx[::-1]})

# drop duplicate MTR patterns sharing trunk produce duplicates of DOWN (two TKL/EAL branches): dedupe by key+stops
seen, out = set(), []
for p in pats:
    k = json.dumps([p['co'], p['r'], p['k'], p['s']])
    if k not in seen:
        seen.add(k); out.append({k2: v for k2, v in p.items() if v is not None})
from datetime import date
data = {'v': date.today().isoformat(), 'stops': stops, 'pats': out}
json.dump(data, open('site/data.json', 'w'), ensure_ascii=False, separators=(',', ':'))
from collections import Counter
print(len(stops), 'stops', len(out), 'patterns', Counter(p['co'] for p in out))
