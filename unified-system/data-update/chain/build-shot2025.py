"""队名归一化 + 2025/26 赛季逐场射门拆分聚合（xGTables/Understat）。
把 Understat 短名映射到 cases 里的全名。先验证连接覆盖率。
用法：venv/bin/python build-shot2025.py
"""
import csv, json, os, re
from collections import defaultdict

_HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.path.normpath(os.path.join(_HERE, "..", "work"))
DATA = os.path.normpath(os.path.join(_HERE, "..", "data"))
BASE = WORK

# 已知的别名（cases 全名 -> 常用短名/Understat 名），按需补
ALIASES = {
    "Brighton & Hove Albion": "Brighton",
    "Wolverhampton Wanderers": "Wolverhampton",
    "West Ham United": "West Ham",
    "Tottenham Hotspur": "Tottenham",
    "Manchester United": "Manchester United",
    "Manchester City": "Manchester City",
    "Newcastle United": "Newcastle",
    "Nottingham Forest": "Nottingham Forest",
    "Leicester City": "Leicester",
    "Leeds United": "Leeds",
    "Ipswich Town": "Ipswich",
    "Norwich City": "Norwich",
    "Sheffield United": "Sheffield Utd",
    "Crystal Palace": "Crystal Palace",
    "AFC Bournemouth": "Bournemouth",
    "Brentford": "Brentford",
    "Fulham": "Fulham",
    "Everton": "Everton",
    "Chelsea": "Chelsea",
    "Arsenal": "Arsenal",
    "Aston Villa": "Aston Villa",
    "Liverpool": "Liverpool",
    "Southampton": "Southampton",
    "Coventry City": "Coventry",
    "Sunderland": "Sunderland",
    "Burnley": "Burnley",
    "RC Deportivo La Coruña": "Deportivo A Coruña",
    "Real Racing Club Santander": "Real Racing Club",
    "Stade Rennais": "Stade Rennais",
    "Olympique Marseille": "Marseille",
    "Olympique Lyonnais": "Lyon",
    "Paris Saint-Germain": "Paris Saint Germain",
    "Stade Brestois 29": "Brest",
    "巴黎FC": "Paris FC",
    "TSG 1899 Hoffenheim": "Hoffenheim",
    "1. Köln": "Cologne",
    "1. FC Köln": "Cologne",
    "RB Leipzig": "Leipzig",
    "FC St. Pauli 1910": "St. Pauli",
    "RCD Espanyol Barcelona": "Espanyol",
    "Real Sociedad Fútbol": "Real Sociedad",
    "Lille OSC": "Lille",
    "FC Bayern München": "Bayern Munich",
    "Borussia Mönchengladbach": "Gladbach",
    "AS Monaco": "Monaco",
    "OGC Nice": "Nice",
    "LOSC Lille": "Lille",
    "Stade de Reims": "Reims",
    "RC Strasbourg": "Strasbourg",
    "Toulouse FC": "Toulouse",
    "Stade Brestois": "Brest",
    "Montpellier HSC": "Montpellier",
    "FC Nantes": "Nantes",
    "AJ Auxerre": "Auxerre",
    "Angers SCO": "Angers",
    "Le Havre": "Le Havre",
    "FC Lorient": "Lorient",
    "FC Metz": "Metz",
    "RC Lens": "Lens",
    "AS Saint-Étienne": "St Etienne",
    "ES Troyes": "Troyes",
    "Club Atlético Madrid": "Atletico Madrid",
    "FC Barcelona": "Barcelona",
    "Real Madrid CF": "Real Madrid",
    "Sevilla FC": "Sevilla",
    "Real Betis Balompié": "Real Betis",
    "Valencia CF": "Valencia",
    "Athletic Club": "Athletic Bilbao",
    "Real Sociedad": "Real Sociedad",
    "Villarreal CF": "Villarreal",
    "Getafe CF": "Getafe",
    "CA Osasuna": "Osasuna",
    "RCD Mallorca": "Mallorca",
    "RC Celta": "Celta Vigo",
    "Celta Vigo": "Celta Vigo",
    "Rayo Vallecano Madrid": "Rayo Vallecano",
    "Deportivo Alavés": "Alaves",
    "Girona FC": "Girona",
    "UD Las Palmas": "Las Palmas",
    "CD Leganés": "Leganes",
    "RCD Espanyol": "Espanyol",
    "Elche": "Elche",
    "Levante UD": "Levante",
    "Real Oviedo": "Real Oviedo",
    "Bayer 04 Leverkusen": "Bayer Leverkusen",
    "Borussia Dortmund": "Dortmund",
    "Borussia Mönchengladbach": "Gladbach",
    "Eintracht Frankfurt": "Eintracht Frankfurt",
    "RB Leipzig": "Leipzig",
    "VfB Stuttgart": "Stuttgart",
    "VfL Wolfsburg": "Wolfsburg",
    "TSG Hoffenheim": "Hoffenheim",
    "SC Freiburg": "Freiburg",
    "FC Augsburg": "Augsburg",
    "1. FSV Mainz": "Mainz 05",
    "1. Köln": "Cologne",
    "1. FC Köln": "Cologne",
    "1. Union Berlin": "Union Berlin",
    "1. Heidenheim 1846": "Heidenheim",
    "FC St. Pauli": "St. Pauli",
    "SV Werder Bremen": "Werder Bremen",
    "FC Bayern München": "Bayern Munich",
    "Schalke 04": "Schalke 04",
    "Hamburger SV": "Hamburger SV",
    "AC Milan": "AC Milan",
    "Inter": "Inter Milan",
    "FC Internazionale Milano": "Inter Milan",
    "Juventus FC": "Juventus",
    "SSC Napoli": "Napoli",
    "AS Roma": "Roma",
    "SS Lazio": "Lazio",
    "Atalanta BC": "Atalanta",
    "ACF Fiorentina": "Fiorentina",
    "Torino FC": "Torino",
    "Bologna FC": "Bologna",
    "Udinese Calcio": "Udinese",
    "Cagliari": "Cagliari",
    "Genoa CFC": "Genoa",
    "Hellas Verona": "Verona",
    "US Lecce": "Lecce",
    "Empoli FC": "Empoli",
    "Parma Calcio": "Parma",
    "Como 1907": "Como",
    "AC Monza": "Monza",
    "US Sassuolo": "Sassuolo",
    "Venezia FC": "Venezia",
    "AC Pisa": "Pisa",
    "Cremonese": "Cremonese",
}

def norm(name):
    """归一化队名：去大小写/标点/常见后缀，返回可比的键。"""
    import unicodedata
    if name is None:
        return ""
    s = name.strip()
    s = ALIASES.get(s, s)
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()
    s = s.lower()
    s = s.replace("&", "and")
    s = re.sub(r"[^a-z0-9 ]", " ", s)
    stop = {"fc", "afc", "cf", "sc", "ac", "as", "rc", "us", "ss", "ud", "cd",
            "sd", "ca", "rcd", "real", "club", "athletic", "deportivo", "olympique",
            "stade", "sv", "tsg", "vfb", "vfl", "borussia", "eintracht", "bayer",
            "calcio", "balompie", "the", "1", "04", "1846", "1907", "fsv", "sg", "ogc",
            "losc", "es", "aj", "as", "sco", "hsc", "brestois", "m", "nchen", "gladbach",
            "1899", "1910", "1913", "29", "osc", "futbol", "rasenballsport",
            "1909", "sporting", "alsace", "estac", "de"}
    toks = [t for t in s.split() if t not in stop]
    joined = " ".join(toks)
    # 规范映射：不同来源的同队叫法统一
    CANON = {"cologne": "koln", "rennes": "rennais"}
    return CANON.get(joined, joined)

def load_cases():
    cases = json.load(open(f"{BASE}/five-leagues-cases-2season.json", encoding="utf-8"))["cases"]
    return cases

if __name__ == "__main__":
    cases = load_cases()
    # 2025/26 的 cases（season == '2025-26'）
    c25 = [c for c in cases if c["season"] == "2025-26"]
    print("2025-26 cases:", len(c25))
    # xGTables fixtures
    LG = {"英超": "epl", "西甲": "la-liga", "意甲": "serie-a", "德甲": "bundesliga", "法甲": "ligue-1"}
    fix_by_key = {}
    for lg, slug in LG.items():
        rows = list(csv.DictReader(open(os.path.join(DATA, "xg2025", f"{slug}-fixtures.csv"), encoding="utf-8")))
        for r in rows:
            # date 格式 2026-05-24
            key = (r["date"], lg, norm(r["home"]), norm(r["away"]))
            fix_by_key[key] = r
    print("xGTables 2025 fixtures:", len(fix_by_key))
    # 连接
    ok = 0
    miss = []
    for c in c25:
        key = (c["date"], c["league"], norm(c["homeName"]), norm(c["awayName"]))
        if key in fix_by_key:
            ok += 1
        else:
            miss.append((c["date"], c["league"], c["homeName"], c["awayName"]))
    print(f"连接成功 {ok}/{len(c25)}")
    for m in miss[:25]:
        print("  未连上：", m)
    # 队名归一化后仍对不上的队（列出 cases 队名 -> norm）
    cnames = set()
    for c in c25:
        cnames.add((c["league"], c["homeName"]))
        cnames.add((c["league"], c["awayName"]))
    fnames = set()
    for lg, slug in LG.items():
        rows = list(csv.DictReader(open(os.path.join(DATA, "xg2025", f"{slug}-fixtures.csv"), encoding="utf-8")))
        for r in rows:
            fnames.add((lg, r["home"]))
            fnames.add((lg, r["away"]))
    print("cases 队数：", len(cnames), "fixtures 队数：", len(fnames))
    # 归一化后 cases 有但 fixtures 没有的
    ckeys = {(lg, norm(n)) for lg, n in cnames}
    fkeys = {(lg, norm(n)) for lg, n in fnames}
    print("cases 有、fixtures 没有（归一化后）：", sorted(ckeys - fkeys))
    print("fixtures 有、cases 没有（归一化后）：", sorted(fkeys - ckeys))
