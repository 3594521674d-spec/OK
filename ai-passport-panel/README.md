# 足球预测面板（AI Passport 玩法）

把 GitHub 上跑的那套足球预测系统搬到 FoloToy AI Passport 挂件上。
上电连 Wi-Fi，拉 GitHub Pages 上的 `parlays.json`，三个键翻页看串子。

## 数据源

```
https://3594521674d-spec.github.io/OK/unified-system/parlays.json
```

公开访问，不用 key。上游每轮 Actions 跑完会自动更新这个文件。

## 怎么用

这是**叠加到官方 ai-passport 固件上**的补丁，不是独立工程：

1. 先克隆官方仓库：`git clone https://github.com/FoloToy/ai-passport`
2. 把本目录的文件覆盖上去：
   - `main/demo_football.c` → `main/demo_football.c`（新增）
   - `main/demo.h` → `main/demo.h`（加了声明）
   - `main/main.c` → `main/main.c`（菜单加了 Football 一项）
   - `main/CMakeLists.txt` → `main/CMakeLists.txt`（加了源文件和依赖）
   - `sdkconfig.defaults` → `sdkconfig.defaults`（开了中文字体）
3. 填 Wi-Fi：在 `main.c` 里调用 `demo_football_set_wifi("你家WiFi", "密码")`，
   或者在 `demo_football.c` 顶部把 `s_wifi_ssid` / `s_wifi_pass` 的初值改掉。
4. 编译：`idf.py set-target esp32c3 && idf.py build`
5. 刷机：`idf.py -p <串口> flash`

## 界面

240×320 竖屏，一场比赛一屏：

```
  串一  第 1/4 场  西甲
      皇马
       vs
    奥萨苏纳
   ───────────────
   买主胜  78.7%
      重点
  实测 86%（7场） 西甲51%
```

按键：上/下翻页，确定键重新拉数据，长按确定回菜单。

## 还没做的

- **Wi-Fi 配网**：现在要在编译期把账号密码写死。官方有 BLUFI 蓝牙配网
  （`docs/development/engineering/wifi-provisioning.md`），后续可以接上，
  那样换网络不用重刷固件。
- **编译验证**：这些代码没在真机上编过。ESP-IDF 工具链要几个 G，
  写代码的环境装不下，得在电脑或者 GitHub Actions 上编。
- **字体**：用的是内置的思源黑体 16 子集。队名里如果有生僻字可能显示方块，
  到时候得自己生成字体子集（见官方文档 lvgl-chinese-fonts.md）。

## 数据格式

`parlays.json` 里用到的字段：

```json
{
  "meta": {"window": "...", "generated_at": "..."},
  "parlay1": [
    {"no": 1, "date": "2026-12-13", "league": "西甲",
     "home": "皇马", "away": "奥萨苏纳",
     "pick": "主胜", "prob": 0.7866, "tier": "重点",
     "ev_team": {"rate": 0.857, "n": 7, "kind": "主场"},
     "ev_league": {"rate": 0.51, "n": 151}}
  ],
  "parlay2": [...]
}
```
