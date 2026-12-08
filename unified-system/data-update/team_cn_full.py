#!/usr/bin/env python3
"""team_cn_full.py — 队名英文 → 中文全量映射，直接改数据文件"""
import pickle

CN = {
# 英超
"Arsenal":"阿森纳","Aston Villa":"阿斯顿维拉","AFC Bournemouth":"伯恩茅斯","Brentford":"布伦特福德",
"Brighton & Hove Albion":"布莱顿","Burnley":"伯恩利","Chelsea":"切尔西","Coventry":"考文垂",
"Coventry City":"考文垂","Crystal Palace":"水晶宫","Everton":"埃弗顿","Fulham":"富勒姆",
"Hull":"赫尔城","Hull City":"赫尔城","Ipswich":"伊普斯维奇","Ipswich Town":"伊普斯维奇",
"Leeds United":"利兹联","Leicester":"莱斯特城","Leicester City":"莱斯特城","Liverpool":"利物浦",
"Luton":"卢顿","Luton Town":"卢顿","Manchester City":"曼城","Manchester United":"曼联",
"Newcastle United":"纽卡斯尔","Nottingham Forest":"诺丁汉森林","Sheffield United":"谢菲联",
"Southampton":"南安普顿","Sunderland":"桑德兰","Tottenham Hotspur":"热刺",
"West Ham United":"西汉姆联","Wolverhampton Wanderers":"狼队",
# 西甲
"Alaves":"阿拉维斯","Almeria":"阿尔梅里亚","Ath Bilbao":"毕尔巴鄂竞技","Athletic Club":"毕尔巴鄂竞技",
"Atlético Madrid":"马竞","Barcelona":"巴萨","Betis":"贝蒂斯","Real Betis":"贝蒂斯","Cadiz":"加的斯",
"Celta":"塞尔塔","Elche":"埃尔切","Espanyol":"西班牙人","Getafe":"赫塔菲","Girona":"赫罗纳",
"Granada":"格拉纳达","La Coruna":"拉科","Las Palmas":"拉斯帕尔马斯","Leganes":"莱加内斯",
"Levante":"莱万特","Malaga":"马拉加","Mallorca":"马洛卡","Osasuna":"奥萨苏纳","Oviedo":"皇家奥维耶多",
"Real Madrid":"皇马","Real Sociedad":"皇家社会","Real Sociedad Fútbol":"皇家社会",
"Santander":"桑坦德竞技","Sevilla":"塞维利亚","Valencia":"瓦伦西亚","Valladolid":"巴利亚多利德",
"Vallecano":"巴列卡诺","Villarreal":"比利亚雷亚尔",
# 意甲
"AC Milan":"AC米兰","Atalanta":"亚特兰大","Bologna":"博洛尼亚","Cagliari":"卡利亚里",
"Como":"科莫","Cremonese":"克雷莫纳","Empoli":"恩波利","Fiorentina":"佛罗伦萨","Frosinone":"弗洛西诺内",
"Genoa":"热那亚","Inter":"国际米兰","Internazionale":"国际米兰","FC Internazionale Milano":"国际米兰",
"Juventus":"尤文图斯","Lecce":"莱切","Monza":"蒙扎","Napoli":"那不勒斯","Parma":"帕尔马",
"Pisa":"比萨","Roma":"罗马","AS Roma":"罗马","Salernitana":"萨勒尼塔纳","Sampdoria":"桑普多利亚",
"Sassuolo":"萨索洛","Spezia":"斯佩齐亚","Torino":"都灵","Udinese":"乌迪内斯","Venezia":"威尼斯",
"Verona":"维罗纳","SS Lazio":"拉齐奥","Lazio":"拉齐奥",
# 德甲
"1. FC Heidenheim 1846":"海登海姆","1. FSV Mainz":"美因茨","1. Köln":"科隆","FC Koln":"科隆",
"1. Union Berlin":"柏林联合","Union Berlin":"柏林联合","Bayer 04 Leverkusen":"勒沃库森",
"Bayer Leverkusen":"勒沃库森","Bayern Munich":"拜仁慕尼黑","FC Bayern München":"拜仁慕尼黑",
"Borussia Dortmund":"多特蒙德","Borussia Monchengladbach":"门兴","Mönchengladbach":"门兴",
"Borussia Mönchengladbach":"门兴","Darmstadt":"达姆施塔特","SV Darmstadt 98":"达姆施塔特",
"Eintracht Frankfurt":"法兰克福","Elversberg":"埃尔弗斯贝格","SV 07 Elversberg":"埃尔弗斯贝格",
"FC Augsburg":"奥格斯堡","Augsburg":"奥格斯堡","FC Schalke 04":"沙尔克04","Schalke 04":"沙尔克04",
"FC St. Pauli":"圣保利","St Pauli":"圣保利","Hamburg":"汉堡","Hamburger SV":"汉堡",
"Hertha":"柏林赫塔","Hertha BSC":"柏林赫塔","Holstein Kiel":"基尔","RB Leipzig":"莱比锡红牛",
"SC Freiburg":"弗赖堡","Freiburg":"弗赖堡","SC Paderborn 07":"帕德博恩","Paderborn":"帕德博恩",
"SV Werder Bremen":"云达不莱梅","Werder Bremen":"云达不莱梅","TSG Hoffenheim":"霍芬海姆",
"Hoffenheim":"霍芬海姆","VfB Stuttgart":"斯图加特","Stuttgart":"斯图加特",
"VfL Bochum":"波鸿","Bochum":"波鸿","VfL Wolfsburg":"沃尔夫斯堡","Wolfsburg":"沃尔夫斯堡",
# 法甲
"Ajaccio":"阿雅克肖","Angers":"昂热","Auxerre":"欧塞尔","Brest":"布雷斯特",
"Stade Brestois 29":"布雷斯特","Clermont":"克莱蒙","Le Havre":"勒阿弗尔","Le Mans":"勒芒",
"Lille":"里尔","Lille OSC":"里尔","Lorient":"洛里昂","Lyon":"里昂","Marseille":"马赛",
"Olympique Marseille":"马赛","Olympique de Marseille":"马赛","Metz":"梅斯","Monaco":"摩纳哥",
"AS Monaco FC":"摩纳哥","Montpellier":"蒙彼利埃","Nantes":"南特","Nice":"尼斯",
"PARIS_FC":"巴黎FC","Paris FC":"巴黎FC","Paris SG":"巴黎圣日耳曼",
"Paris Saint-Germain FC":"巴黎圣日耳曼","RC Lens":"朗斯","Racing Club Lens":"朗斯",
"Racing Club de Lens":"朗斯","Reims":"兰斯","Rennes":"雷恩","Stade Rennais FC 1901":"雷恩",
"Saint-Étienne":"圣埃蒂安","St Etienne":"圣埃蒂安","Strasbourg":"斯特拉斯堡",
"RC Strasbourg Alsace":"斯特拉斯堡","Toulouse":"图卢兹","Troyes":"特鲁瓦",
"ESTAC Troyes":"特鲁瓦",
# 荷甲
"ADO Den Haag":"海牙","AFC Ajax":"阿贾克斯","AZ":"阿尔克马尔","FC Groningen":"格罗宁根",
"FC Twente '65":"特温特","FC Utrecht":"乌德勒支","FC Volendam":"福伦丹",
"Feyenoord Rotterdam":"费耶诺德","Fortuna Sittard":"锡塔德幸运","Go Ahead Eagles":"前进之鹰",
"Heracles Almelo":"赫拉克勒斯","NAC Breda":"布雷达","NEC":"奈梅亨","PEC Zwolle":"兹沃勒",
"PSV":"埃因霍温","SBV Excelsior":"埃克塞尔西奥","SC Cambuur-Leeuwarden":"坎布尔",
"SC Heerenveen":"海伦芬","Sparta Rotterdam":"鹿特丹斯巴达","Telstar 1963":"特尔斯达",
"Willem II Tilburg":"威廉二世",
# 葡超
"AVS":"阿维什","Académico de Viseu FC":"维塞乌","CD Nacional":"国民","CD Santa Clara":"圣克拉拉",
"CD Tondela":"通德拉","CF Estrela da Amadora":"阿马多拉","CS Marítimo":"马里迪莫",
"Casa Pia AC":"卡萨皮亚","FC Alverca":"阿尔韦卡","FC Arouca":"阿罗卡","FC Famalicão":"法马利康",
"FC Porto":"波尔图","GD Estoril Praia":"埃斯托里尔","Gil Vicente FC":"吉维森特",
"Moreirense FC":"摩雷伦斯","Rio Ave FC":"里奥阿维","SL Benfica":"本菲卡",
"Sport Lisboa e Benfica":"本菲卡","Sporting CP":"里斯本",
"Sporting Clube de Portugal":"里斯本","Sporting Clube de Braga":"布拉加",
"Vitória Guimarães":"吉马良斯",
# 巴甲
"Botafogo FR":"博塔弗戈","CA Mineiro":"米内罗竞技","CA Paranaense":"巴拉那竞技",
"CR Flamengo":"弗拉门戈","CR Vasco da Gama":"瓦斯科达伽马","Ceará SC":"塞阿拉",
"Chapecoense AF":"沙佩科恩斯","Clube do Remo":"雷莫","Coritiba FBC":"科里蒂巴",
"Cruzeiro EC":"克鲁塞罗","EC Bahia":"巴伊亚","EC Juventude":"尤文图德","EC Vitória":"维多利亚",
"Fluminense FC":"弗鲁米嫩塞","Fortaleza EC":"福塔莱萨","Grêmio FBPA":"格雷米奥",
"Mirassol FC":"米拉索尔","RB Bragantino":"布拉甘蒂诺","SC Corinthians Paulista":"科林蒂安",
"SC Internacional":"巴西国际","SC Recife":"累西腓体育","SE Palmeiras":"帕尔梅拉斯",
"Santos FC":"桑托斯","São Paulo FC":"圣保罗",
# 欧冠常见外队
"AC Sparta Praha":"布拉格斯巴达","BSC Young Boys":"年轻人","Celtic FC":"凯尔特人",
"Club Brugge KV":"布鲁日","Dinamo Zagreb":"萨格勒布迪纳摩","GNK Dinamo Zagreb":"萨格勒布迪纳摩",
"FC København":"哥本哈根","FC Red Bull Salzburg":"萨尔茨堡","RB Salzburg":"萨尔茨堡",
"FK Bodø/Glimt":"博多格林特","FK Crvena Zvezda":"贝尔格莱德红星","FK Kairat":"凯拉特",
"FK Shakhtar Donetsk":"顿涅茨克矿工","Shakhtar Donetsk":"顿涅茨克矿工",
"Galatasaray SK":"加拉塔萨雷","Maccabi Haifa":"海法马卡比","PAE Olympiakos SFP":"奥林匹亚科斯",
"Paphos FC":"帕福斯","Qarabağ Ağdam FK":"卡拉巴赫","Rangers FC":"流浪者",
"Royal Antwerp FC":"安特卫普","SK Slavia Praha":"布拉格斯拉维亚","SK Sturm Graz":"格拉茨风暴",
"Union Saint-Gilloise":"圣吉尔联","Viktoria Plzeň":"比尔森胜利",
"ŠK Slovan Bratislava":"布拉迪斯拉发",
}

def main():
    D = pickle.load(open("/var/minis/workspace/football_data.pkl", "rb"))
    miss = set()
    for m in D:
        for f in ("home", "away"):
            m[f] = CN.get(m[f], m[f])
            if not any('\u4e00' <= c <= '\u9fff' for c in m[f]):
                miss.add(m[f])
    idx = {}
    for m in D:
        idx[(m["date"], m["home"], m["away"])] = m
    out = sorted(idx.values(), key=lambda x: (x.get("date") or ""))
    pickle.dump(out, open("/var/minis/workspace/football_data.pkl", "wb"))
    pickle.dump(out, open("/var/minis/workspace/football_history_backup.pkl", "wb"))
    print(f"映射 {len(CN)} 个，剩 {len(out)} 场")
    if miss:
        print(f"还没映射的 {len(miss)} 个：{sorted(miss)[:20]}")


if __name__ == "__main__":
    main()
