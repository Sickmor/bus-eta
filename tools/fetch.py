import json, os, sys, time, requests
from concurrent.futures import ThreadPoolExecutor

S = requests.Session()
CA = os.path.expanduser('~/.ccr/ca-bundle.crt')
if os.path.exists(CA):
    S.verify = CA
RAW = 'raw'

def get(url, tries=4):
    for i in range(tries):
        try:
            r = S.get(url, timeout=40)
            if r.status_code == 200:
                return r.json()
            if r.status_code in (403, 404):
                return None
        except Exception as e:
            pass
        time.sleep(1 + i * 2)
    print('FAIL', url, file=sys.stderr)
    return None

def pmap(fn, items, n=16):
    with ThreadPoolExecutor(n) as ex:
        return list(ex.map(fn, items))

def save(name, obj):
    json.dump(obj, open(f'{RAW}/{name}.json', 'w'), ensure_ascii=False)

what = sys.argv[1]

if what == 'kmb':
    B = 'https://data.etabus.gov.hk/v1/transport/kmb'
    save('kmb_route', get(B + '/route')['data'])
    save('kmb_stop', get(B + '/stop')['data'])
    save('kmb_routestop', get(B + '/route-stop')['data'])

if what == 'ctb':
    B = 'https://rt.data.gov.hk/v2/transport/citybus'
    routes = get(B + '/route/CTB')['data']
    save('ctb_route', routes)
    jobs = [(r['route'], d) for r in routes for d in ('inbound', 'outbound')]
    res = pmap(lambda j: (j, get(f'{B}/route-stop/CTB/{j[0]}/{j[1]}')), jobs)
    rs = {f'{j[0]}|{j[1]}': (x or {}).get('data', []) for j, x in res}
    save('ctb_routestop', rs)
    ids = sorted({s['stop'] for v in rs.values() for s in v})
    st = pmap(lambda i: get(f'{B}/stop/{i}'), ids)
    save('ctb_stop', [x['data'] for x in st if x and x.get('data')])

if what == 'gmb':
    B = 'https://data.etagmb.gov.hk'
    out = []
    for reg in ('HKI', 'KLN', 'NT'):
        codes = get(f'{B}/route/{reg}')['data']['routes']
        det = pmap(lambda c: get(f'{B}/route/{reg}/{c}'), codes)
        for c, d in zip(codes, det):
            for v in (d or {}).get('data', []):
                out.append({'region': reg, 'code': c, 'route_id': v['route_id'], 'desc': v.get('description_tc'),
                            'dirs': [{'seq': x['route_seq'], 'orig': x['orig_tc'], 'dest': x['dest_tc']} for x in v['directions']]})
    save('gmb_route', out)
    jobs = [(r['route_id'], d['seq']) for r in out for d in r['dirs']]
    res = pmap(lambda j: (j, get(f'{B}/route-stop/{j[0]}/{j[1]}')), jobs)
    rs = {f'{j[0]}|{j[1]}': (x or {}).get('data', {}).get('route_stops', []) for j, x in res}
    save('gmb_routestop', rs)
    ids = sorted({s['stop_id'] for v in rs.values() for s in v})
    st = pmap(lambda i: (i, get(f'{B}/stop/{i}')), ids)
    save('gmb_stop', {i: x['data']['coordinates']['wgs84'] for i, x in st if x and x.get('data')})

if what == 'nlb':
    B = 'https://rt.data.gov.hk/v2/transport/nlb'
    routes = get(B + '/route.php?action=list')['routes']
    save('nlb_route', routes)
    res = pmap(lambda r: (r['routeId'], get(f"{B}/stop.php?action=list&routeId={r['routeId']}")), routes)
    save('nlb_routestop', {str(i): (x or {}).get('stops', []) for i, x in res})

print('done', what)
