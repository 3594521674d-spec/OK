# 拉 football-data.org 五大联赛近 14 天已完赛数据，写进
# football-oss/data/fd-org-matches.json（相对仓库根目录）。
# 密钥只从环境变量 FD_KEY 读，不写进文件、不打印。
# 本地测试：cd 到仓库根目录的镜像（football-oss-pages），FD_KEY=... python3 football-oss/tools/fetch-fd-org.py
import json
import os
import urllib.request
from datetime import date, datetime, timedelta, timezone

KEY = os.environ['FD_KEY']
LEAGUES = ['PL', 'PD', 'BL1', 'SA', 'FL1']
OUT = 'football-oss/data/fd-org-matches.json'


def main():
    to = date.today()
    frm = to - timedelta(days=14)
    out = []
    seen = set()
    for code in LEAGUES:
        url = ('https://api.football-data.org/v4/competitions/%s/matches'
               '?status=FINISHED&dateFrom=%s&dateTo=%s' % (code, frm, to))
        req = urllib.request.Request(url, headers={'X-Auth-Token': KEY})
        try:
            d = json.load(urllib.request.urlopen(req, timeout=30))
        except Exception as e:
            print(code, 'fail', e)
            continue
        for m in d.get('matches', []):
            ft = (m.get('score') or {}).get('fullTime') or {}
            hs, aw = ft.get('home'), ft.get('away')
            if hs is None or aw is None:
                continue
            row = {
                'date': (m.get('utcDate') or '')[:10],
                'home': (m.get('homeTeam') or {}).get('name') or '',
                'away': (m.get('awayTeam') or {}).get('name') or '',
                'home_goals': hs, 'away_goals': aw,
                'tournament': (m.get('competition') or {}).get('name') or code,
                'league': code, 'source': 'football-data.org', 'neutral': False,
            }
            if not row['date'] or not row['home'] or not row['away']:
                continue
            k = row['date'] + '|' + row['home'] + '|' + row['away'] + '|' + code
            if k in seen:
                continue
            seen.add(k)
            out.append(row)
        print(code, 'ok, total', len(out))
    out.sort(key=lambda r: r['date'])
    doc = {'updated_at': datetime.now(timezone.utc).isoformat(),
           'count': len(out), 'matches': out}
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w') as f:
        json.dump(doc, f, indent=1, ensure_ascii=False)
    print('wrote', len(out))


if __name__ == '__main__':
    main()
