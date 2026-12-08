# 足球面板更新技能（给 Codex 用）

## 面板是什么
`unified-system/panel.html` 是郝爷在手机上看的足球预测面板。面板只放一个串子和一个状态区。

## 串子怎么做
- 只做一个串子，10 场比赛串一串（10串1），不是固定 4 场。
- 选概率最大的 10 场：从能买的比赛里按模型给的概率从高到低排，取前 10 场串成一个串子。
- 只买胜平负，球队名用中文。
- 串子里的场只报比赛和买哪边，不报别的。
- 串子数据写进 `unified-system/parlays.json`（parlay1，10 场），面板从这里读。

## Codex 每次跑完要做的事
每轮跑完（数据更新 + 模型改进 + 验证通过）后，设计面板：这是一件事，不是三件，包括下面三部分，都要做：
1. 按上面“串子怎么做”更新串子：重算概率最大的 10 场，写进 `parlays.json`，面板串子区跟着更新。
2. 更新面板里的状态区，让郝爷一眼看到系统现在到什么程度了。
3. 按下面“面板外观设计技能”重新设计面板外观。

## 状态区要显示什么
- 数据更新到：最近一次数据更新的日期和时间（比如“数据已更新到 12月8日 21:00”）。
- 测试分数：当前 test 对了多少场（只报场数，比如“测试 225 场对 125 场”），不报百分比。
- 最近一次改动：这次跑改了什么（一句话，比如“加了一条强烈倾向规则”），没改就写“本次无改动”。
- 当前阶段：一句话说明系统现在的状态（比如“数据已更新，模型已改进，待下次跑”）。

## 面板外观设计技能
下面是郝爷给的 UI 设计技能包原文，直接照着做，不许自己改、不许只挑两句、不许凭感觉重写。面板是深色界面，优先用 Linear 的深色四级表面阶梯和 Apple 的 token 写法。

# UI设计技能包

来源库：VoltAgent/awesome-design-md（提交 fcc70284932276d085f01ef9f83edde90b1258cb，MIT 协议，128754 星，查时 2026-11-24）、ant-design/ant-design（提交 469bba8a737430015142ad36dd5b7e8e460244ae，MIT 协议，100358 星，查时 2026-11-24）、mui/material-ui（提交 09da8e5c19cfcee5b89cdb32d8b204e7492b728e，MIT 协议，99391 星，查时 2026-11-24）、saadeghi/daisyui（提交 43bc54e9ea25a0f26d85392c169dae6b9839d6e5，MIT 协议，42950 星，查时 2026-11-24）、onlook-dev/onlook（提交 089840c3525faec88e74347bd5f7e06c76c8b3d0，Apache-2.0 协议，27829 星，查时 2026-11-24）。
提炼范围：awesome-design-md 读了 README 加 84 个品牌 DESIGN.md 全文共 46710 行，重点精读 Apple、Linear、Figma、Stripe、Notion、Vercel、Nintendo 7 份，其余 77 份按标题与 token 表全量扫描；ant-design 读了根目录 DESIGN.md、docs/spec 设计语言 40 余份、docs/react 主题定制文档、components 74 个组件文档中 6 份精读其余按标题扫描；material-ui 读了 skills 4 份、docs/data 定制与指南 88 份；daisyui 读了 skills/daisyui 全套 66 份、35 套主题变量文件；onlook 读了 README、AGENTS.md、CODING.md、WRITING.md、ASSETS.md、GLOSSARY.md、ANTIPATTERNS.md 共 7 份。只读文档，不读代码，不运行仓库代码。
最终能力 112 条，分 5 个方向。每条能力配一条原文引用，引用为原文逐字连续子串，不超过 50 字。

## 能力索引

- 品牌设计语言与 DESIGN.md 写法：ui.01 至 ui.28，共 28 条
- Ant Design 设计语言与 token 体系：ui.29 至 ui.52，共 24 条
- MUI 主题定制与无障碍：ui.53 至 ui.72，共 20 条
- daisyUI 语义颜色与主题机制：ui.73 至 ui.100，共 28 条
- Onlook 设计转代码工作流：ui.101 至 ui.112，共 12 条

## 品牌设计语言与 DESIGN.md 写法

### ui.01 一份 DESIGN.md 写清整套设计语言

来源：awesome-design-md/README.md
能力：把设计语言写进一份纯文本文档，交给 AI 直接照着出界面，不用导出设计稿，不用配 JSON 结构，不用特殊工具，文档放进项目根目录就能用。
引用：“Copy a DESIGN.md into your project”

### ui.02 DESIGN.md 按颜色字阶布局组件禁忌五段写

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：每份品牌分析都按颜色、字阶、布局、形状、组件、禁忌、响应式、迭代指南的固定顺序写，读的人按同一顺序找得到每一项，换品牌只换数值不换结构。
引用：“never inline hex”

### ui.03 全站只用 token 引用，不写死色值

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：所有颜色、字号、圆角、间距都写成 token 引用，组件定义里只出现 token 名，换肤时只改 token 表，不用逐处改样式。
引用：“Use `{token.refs}` everywhere”

### ui.04 一个主色承载全部交互信号

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：只定一个品牌主色，所有文字链接、主按钮、焦点环都用它，不设第二个品牌色，页面上只要出现这个颜色，用户就知道这里可以点。
引用：“All text links, all blue pill CTAs”

### ui.05 深色画布配四级表面阶梯

来源：awesome-design-md/design-md/linear.app/DESIGN.md
能力：深色界面用画布加四级表面逐级提亮做层级，卡片、面板、悬停态各占一级，层级之间只差一级亮度，不跳级，配 1px 细线边框。
引用：“four-step surface ladder”

### ui.06 单色骨架加彩色块讲叙事节奏

来源：awesome-design-md/design-md/figma/DESIGN.md
能力：导航、正文、页脚、主按钮全用黑白，叙事段落改用整幅彩色块铺满一屏，彩色块本身就是分节符，黑白骨架让彩色块显得有意而不是杂乱。
引用：“Oversized pastel color-block sections”

### ui.07 渐变网格做全站氛围背景

来源：awesome-design-md/design-md/stripe/DESIGN.md
能力：每页顶部铺一条横向渐变网格做品牌氛围，奶油、橙、紫、靛蓝、品红横向晕染，正文与产品图浮在白色画布上，渐变只做背景不做按钮色。
引用：“Gradient-mesh backdrop on every marketing hero”

### ui.08 间距基数取 4 或 8，全站取倍数

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：间距基数定 4px 或 8px，结构间距只取基数的倍数，4、8、12、16、24、32、48、80、96 逐级拉开，小数值只留给字距微调。
引用：“Base unit: 8px”

### ui.09 大字号配负字距，字越大收得越紧

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：标题字距随字号放大而收紧，56px 标题收约 0.28px，80px 标题收 3px，正文保持 0 或微负，靠字距变化做出品牌的标题节奏。
引用：“negative letter-spacing at display sizes”

### ui.10 正文用 17px 而不用 16px

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：正文定 17px 而不是行业惯例的 16px，多出的 1px 让页面读起来像在阅读而不是在扫描，行高配 1.47。
引用：“Body copy at 17px, not 16px”

### ui.11 圆角三档分工：小控件、卡片、胶囊

来源：awesome-design-md/design-md/linear.app/DESIGN.md
能力：圆角只分三档，小控件 4 到 8px，卡片 12 到 16px，胶囊 9999px，每档只对应一类元素，不在档位之间另起数值。
引用：“12px corners with 1px hairline borders”

### ui.12 胶囊形只给主操作

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：全圆角胶囊只给主按钮、选项芯片、搜索框这类要用户动手的元素，卡片与面板不用胶囊，胶囊一出现就等于在说这里是动作。
引用：“The full-pill radius IS the brand action signal”

### ui.13 阴影只给产品图，不给卡片按钮

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：全站只留一个投影，用在 resting 在表面上的产品图上，卡片、按钮、文字一律不用阴影，层级靠表面颜色变化和毛玻璃来表达。
引用：“exactly one drop-shadow”

### ui.14 表面升降加细线代替阴影做层级

来源：awesome-design-md/design-md/linear.app/DESIGN.md
能力：深色界面不用投影做层级，卡片比画布亮一级，悬停再亮一级，边框用 1px 细线，焦点态用主色描边，层级全靠表面亮度阶梯。
引用：“surface ladder + hairline borders”

### ui.15 按钮三态各有变体

来源：awesome-design-md/design-md/linear.app/DESIGN.md
能力：主按钮分默认、悬停、按下三条独立定义，悬停换更亮的主色，按下换更深的主色，三态不共用同一个色值，状态变化一眼可见。
引用：“Hover state lives in button-primary-hover”

### ui.16 按下态统一缩 0.95

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：全站按钮按下时统一做缩放 0.95，不换色不加阴影，一个微交互走完全站，按下反馈靠形变而不是靠颜色。
引用：“transform: scale(0.95)”

### ui.17 焦点环用主色亮版 2px 实线

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：键盘焦点环用主色的提亮版画 2px 实线描边，焦点环颜色与主按钮同源，键盘用户不用鼠标也能一眼看到焦点落在哪。
引用：“outline: 2px solid”

### ui.18 顶部导航双层：全局黑条加霜面副栏

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：顶部导航分两层，上层是 44px 高的纯黑全局条，下层是带毛玻璃的产品副栏，左放产品名，右放链接加一个常驻主按钮，两层各司其职。
引用：“Tight two-row nav”

### ui.19 卡片三件套：图、标题、价格加链接

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：商品卡片固定四件内容，顶部是 1 比 1 产品图，中部是加粗产品名，下面是价格，最下面是一条文字链接，不加阴影，只用 1px 细线边框。
引用：“product name in body-strong”

### ui.20 选中态把边框加粗到 2px 主色

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：选项芯片选中时不换底色不换字色，只把边框从 1px 加粗到 2px 主色，形状内容完全不动，选中信号只靠边框粗细。
引用：“Border upgrades to 2px solid”

### ui.21 深色面链接用提亮版主色

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：主色在深色面上会沉下去看不清，另备一个提亮版主色专供深色面链接用，浅色面仍用原主色，两个版本各守自己的面。
引用：“would disappear against the tile background”

### ui.22 金额数字用等宽数字特性

来源：awesome-design-md/design-md/stripe/DESIGN.md
能力：一切含金额、交易额、数量的单元格都开等宽数字特性，数字纵向对齐，表格扫读时小数点不错位，这是金融类界面的 quiet 信号。
引用：“Tabular figures for money”

### ui.23 语义色只留一个成功绿

来源：awesome-design-md/design-md/linear.app/DESIGN.md
能力：营销面只留一个语义色，就是成功绿，只用在状态 pill 和成功提示上，不引第二个语义色，语义色越少，出现时越有分量。
引用：“for status pills and the rare success indicator”

### ui.24 断点六档，字号逐档缩小

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：断点定 1440、1068、833、734、640、419 六档，标题字号随档位从 56px 降到 40px 再到 34px 最后 28px，每档只降一级，不跳档。
引用：“1440px (content lock)”

### ui.25 触摸目标最小 44px

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：所有可点元素有效触摸区不小于 44px，图标按钮本身就是 44px 见方，文字链接靠行距与留白把有效区撑到 44px 以上。
引用：“Minimum 44 × 44px”

### ui.26 网格逐档收列：5 列到 1 列

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：商品网格桌面 5 列，1440px 收 4 列，1068px 收 3 列，834px 收 2 列，640px 收 1 列，每档只收一列，卡片不改尺寸只改列数。
引用：“5-col → 4-col (1440px)”

### ui.27 多品牌横向对比定换肤范式

来源：awesome-design-md/README.md
能力：换肤前先横向对比多个品牌的同类 token，同一位置看各家怎么定主色、字阶、间距、圆角，对比表定下来再挑一家的范式抄，不要凭空定数值。
引用：“including analyzed patterns, tokens, and rules”

### ui.28 迭代一次只改一个组件

来源：awesome-design-md/design-md/apple/DESIGN.md
能力：改界面一次只动一个组件，改完按它的 token 名逐项核对，新变体另起一条独立定义，不在旧定义上叠加，改完跑一遍 lint 再动下一个。
引用：“Focus on ONE component at a time”

## Ant Design 设计语言与 token 体系

### ui.29 四设计价值观定取舍标准

来源：ant-design/docs/spec/values.en-US.md
能力：做取舍前先过四条价值观，自然、确定、有意义、成长，自然管认知成本，确定管协作熵，有意义管目标达成，成长管功能可发现性，四条都过才算好设计。
引用：“nothing left to take away”

### ui.30 克制：先想清楚再下决定

来源：ant-design/docs/spec/values.en-US.md
能力：没想清楚之前不下设计决定，用最少的设计元素表达最有价值的功能，删到不能再删才算完成，克制本身就是确定性的一部分。
引用：“Keep restraint”

### ui.31 基础色板 12 色各 10 阶共 120 色

来源：ant-design/docs/spec/colors.en-US.md
能力：基础色板定 12 个主色，每个主色按明暗衍生 10 阶，一共 120 色，界面用色只从这 120 色里取，不在色板外另起颜色。
引用：“totals 120 colors”

### ui.32 品牌色取色板第 6 阶

来源：ant-design/docs/spec/colors.en-US.md
能力：品牌主色从基础色板里取，取第 6 阶那个颜色，比如蓝色第 6 阶是 1677ff，关键操作、状态、重要信息高亮都用它。
引用：“the sixth color as the main color”

### ui.33 功能色固定语义不乱改

来源：ant-design/docs/spec/colors.en-US.md
能力：成功、错误、失败、提醒、链接各有固定功能色，全站保持一致，不按页面喜好另改，功能色一改，用户的颜色认知就乱了。
引用：“success, error, failure, reminder, link”

### ui.34 中性色用透明度叠加

来源：ant-design/docs/spec/colors.en-US.md
能力：中性色不用写死的灰阶，用透明度叠加在底色上，同一套中性色在浅色底和深色底上都能用，切换主题时不用重写一遍灰阶。
引用：“based on transparency”

### ui.35 Seed Token 三层：种子、全局、组件

来源：ant-design/docs/react/customize-theme.en-US.md
能力：主题分三层，种子 token 是最小的影响单元，全局 token 由种子派生，组件 token 只管自己这个组件，改种子能动全局，改组件 token 不影响别的组件。
引用：“smallest element that affects the theme”

### ui.36 只改 colorPrimary 就能换整套派生色

来源：ant-design/docs/react/customize-theme.en-US.md
能力：换品牌色只改 colorPrimary 一个种子值，算法自动算出整套派生色，不用逐个改悬停色、背景色、边框色，种子一变，全套跟着变。
引用：“change the theme color by changing colorPrimary”

### ui.37 三预设算法：默认、暗色、紧凑

来源：ant-design/docs/react/customize-theme.en-US.md
能力：主题算法有三套预设，默认算法、暗色算法、紧凑算法，换算法就是换一整套派生规则，不用手写每个 token 的暗色值。
引用：“theme.defaultAlgorithm”

### ui.38 暗色算法一键生成暗色主题

来源：ant-design/docs/react/customize-theme.en-US.md
能力：暗色主题不用手写，把算法切到暗色算法，同一套种子 token 自动算出暗色版配色，亮暗两套主题共用同一份种子定义。
引用：“theme.darkAlgorithm”

### ui.39 组件 token 互不干扰

来源：ant-design/docs/react/customize-theme.en-US.md
能力：每个组件有自己的组件 token，改按钮的 token 不影响表格，改表格的 token 不影响弹窗，组件级定制只在组件内部生效。
引用：“different components will not affect each other”

### ui.40 嵌套主题做局部换肤

来源：ant-design/docs/react/customize-theme.en-US.md
能力：局部换肤用嵌套主题，子主题只改要改的 token，没改的继承父主题，一块区域换肤不用动全站主题。
引用：“apply local theme to some parts of your page”

### ui.41 动态换肤无需额外配置

来源：ant-design/docs/react/customize-theme.en-US.md
能力：主题切换是运行时的事，改 theme 属性随时切，不用重新打包，不用额外配置，亮暗切换、品牌切换都走同一条路。
引用：“dynamically switch themes at any time”

### ui.42 一组按钮最多一个主按钮

来源：ant-design/docs/spec/buttons.en-US.md
能力：按钮分默认、主、文本、图标四型，主按钮强调完成或推荐动作，一组里最多放一个主按钮，不确定用哪型时默认按钮永远是安全选择。
引用：“at most one primary button per a button group”

### ui.43 主次对比：强调重点或弱化其余

来源：ant-design/docs/spec/contrast.en-US.md
能力：要用户先做哪个操作，就把那个操作强调出来，强调不只靠加粗重点，也可以靠弱化其余，重点操作与次要操作必须一眼分出主次。
引用：“a more important operation”

### ui.44 表单表格弹窗抽屉空状态加载错误四态齐全

来源：ant-design/docs/spec/feedback.en-US.md
能力：后台类页面六类组件都要有四态，表单、表格、弹窗、抽屉、空状态齐全，加载、成功、错误、空数据四种状态都要有对应写法，缺一态就是缺设计。
引用：“necessary, positive and immediate feedback”

### ui.45 空状态讲清原因加下一步操作

来源：ant-design/docs/spec/research-empty.en-US.md
能力：空状态先讲清为什么是空的，再给下一步操作建议，空着不解释会让用户困惑，只放一张图不给出口等于没做空状态。
引用：“avoiding confusion and misunderstanding”

### ui.46 反馈要及时，但过度反馈是打扰

来源：ant-design/docs/spec/feedback.en-US.md
能力：每个操作都要给及时反馈，但结果一眼可见的简单操作可以省掉提示，过度反馈会打扰用户，反馈的量要按操作结果的可视程度来定。
引用：“at the results users can see immediately”

### ui.47 阴影四层：无、低、中、高

来源：ant-design/docs/spec/shadow.en-US.md
能力：阴影按高度分四层，无阴影给输入框，低层给卡片悬停，中层给下拉面板，高层给弹窗，离地越高影子越大越模糊，层级与阴影一一对应。
引用：“four UI levels: none, low, medium, and high”

### ui.48 动效三原则：自然、高效、简洁

来源：ant-design/docs/spec/motion.en-US.md
能力：动效先问合不合自然规律，再问耗时是不是最短，最后问是不是多余，企业级界面动效只服务交互本身，不为炫技加动画。
引用：“The animation should based on law of nature”

### ui.49 字阶要少，字号像音符一样拉开节奏

来源：ant-design/docs/spec/font.en-US.md
能力：全站字阶越少越好，不要用一堆字号、颜色、字重去强调对比，拉开字号差距时按字阶表跳档选，让字号之间像音符一样有节奏。
引用：“Less is more”

### ui.50 对比度按 WCAG 2.0 标准

来源：ant-design/docs/spec/colors.en-US.md
能力：中性色定义要同时考虑深色底与浅色底，按 WCAG 2.0 标准定对比度，文字与背景的对比度不够就调色，不靠加粗蒙混过关。
引用：“incorporating the WCAG 2.0 standard”

### ui.51 同一系统先建系统化字阶思维

来源：ant-design/docs/spec/font.en-US.md
能力：同一系统里先统一规划主、次、辅、标题、展示等各档字体的字阶，再按具体场景微调，先有体系再有特例，不要每页各起一套字号。
引用：“systematic design thinking”

### ui.52 设计 token 用 hook 取用

来源：ant-design/docs/react/customize-theme.en-US.md
能力：组件里要用当前主题的 token 值时，用取 token 的 hook 去拿，不要把色值写死在组件里，主题一切换，组件自动跟着变。
引用：“useToken hook to get Design Token”

## MUI 主题定制与无障碍

### ui.53 主题是单一 token 对象

来源：material-ui/skills/material-ui-theming/AGENTS.md
能力：一个主题就是一个 token 对象，配色、字阶、间距、圆角、断点、层级全放里面，建主题只调一次创建函数，包在根部，所有后代组件共用同一份 token。
引用：“single object of design tokens”

### ui.54 调色板四档：只填 main 可自动派生

来源：material-ui/docs/data/material/customization/palette/palette.md
能力：每个调色板颜色分主色、亮色、暗色、对比文字四档，只填主色就够，亮色、暗色、对比文字由主题自动算出，不用四个全手写。
引用：“Only the main token is required”

### ui.55 亮暗切换用 colorSchemes

来源：material-ui/docs/data/material/customization/dark-mode/dark-mode.md
能力：亮暗切换用 colorSchemes 节点，不要只改 palette 里的 mode，colorSchemes 自带系统跟随、跨标签同步、存储、切换时禁动效，palette 写法没有这些能力。
引用：“colorSchemes node to build an application”

### ui.56 开 cssVariables 出 mui 变量

来源：material-ui/skills/material-ui-theming/AGENTS.md
能力：主题里开 cssVariables 后，组件样式走 mui 变量，样式回调里用 theme.vars 引用，不要用 vars 当自定义属性名，它是保留的。
引用：“components use var(--mui-...) values”

### ui.57 暗色样式用 applyStyles 写

来源：material-ui/skills/material-ui-theming/AGENTS.md
能力：写暗色专属样式时用 applyStyles 标暗色分支，不要在样式里判断当前是不是暗色模式去分支，判断式分支会在切换时闪烁。
引用：“in ways that cause flicker”

### ui.58 首屏防闪烁脚本放内容前面

来源：material-ui/skills/material-ui-theming/AGENTS.md
能力：防暗色闪烁的初始化脚本放在所有渲染内容前面，应用路由放 body 内最前，页面路由放主内容前，脚本晚了首屏会先亮后暗闪一下。
引用：“prevent the initial color-scheme flash”

### ui.59 断点五档：0、600、900、1200、1536

来源：material-ui/docs/data/material/customization/breakpoints/breakpoints.md
能力：响应式断点定五档，特小 0px，小 600px，中 900px，大 1200px，特大 1536px，样式里用 up 与 down 组合写区间，不要手写媒体查询数值。
引用：“xs, extra-small: 0px”

### ui.60 间距 8px 单位

来源：material-ui/skills/material-ui-theming/AGENTS.md
能力：间距用 8px 为一单位，theme.spacing 里传倍数，样式简写共用同一套间距体系，间距不要写死 px 数。
引用：“default 8px per unit”

### ui.61 字号用 rem

来源：material-ui/docs/data/material/customization/typography/typography.md
能力：字号用 rem 单位，根字号一改全站字号跟着走，照顾用户在浏览器里调大的字号设置，字号不要写死 px。
引用：“uses rem units for the font size”

### ui.62 圆角默认 4

来源：material-ui/skills/material-ui-theming/AGENTS.md
能力：形状圆角默认值是 4，全站卡片按钮默认都走这个值，要另起圆角档位时先在主题里扩展，不要每个组件各写各的圆角。
引用：“borderRadius (default 4)”

### ui.63 层级分层表：抽屉 1200、弹窗 1300、提示 1400、气泡 1500

来源：material-ui/docs/data/material/customization/z-index/z-index.md
能力：浮层层级按表定死，移动端步进器 1000，悬浮按钮 1050，顶栏 1100，抽屉 1200，弹窗 1300，提示条 1400，气泡 1500，层级不要随手写大数字。
引用：“mobile stepper: 1000”

### ui.64 密度按组件属性调

来源：material-ui/docs/data/material/customization/density/density.md
能力：界面太空或太挤时按组件属性调密度，有的组件降间距，有的组件直接换小一号尺寸，密度调整走组件属性，不要全局改字号。
引用：“can be applied to some components via props”

### ui.65 焦点可见环用 focusVisible

来源：material-ui/docs/data/material/getting-started/accessibility/accessibility.md
能力：键盘焦点环用主题的 focusVisible 选项画，不依赖涟漪做焦点指示，涟漪关掉后焦点环还在，键盘用户始终看得见焦点。
引用：“Enable focusVisible in your theme”

### ui.66 高对比模式用 enhanceHighContrast

来源：material-ui/skills/material-ui-theming/AGENTS.md
能力：Windows 高对比模式用主题增强器处理，创建完主题后再包一层增强器，取值只用浏览器保证对比的系统色关键字，不要自己配颜色。
引用：“Windows High Contrast / Forced Colors mode”

### ui.67 默认焦点指示是涟漪或底色

来源：material-ui/docs/data/material/getting-started/accessibility/accessibility.md
能力：默认焦点指示是涟漪或背景色块，不是描边环，它的对比度没有测过，依赖涟漪做焦点指示的组件要补 focusVisible 描边环。
引用：“the keyboard focus indicator is the ripple”

### ui.68 部分默认配色对比度不足要覆盖

来源：material-ui/docs/data/material/getting-started/accessibility/accessibility.md
能力：部分默认配色达不到对比度下限，头像、按钮、开关、输入框等组件的默认色要检查一遍，不够的覆盖掉，不要直接用默认色上线。
引用：“fall short of contrast minimums”

### ui.69 动态状态变化要播报

来源：material-ui/docs/data/material/getting-started/accessibility/accessibility.md
能力：加载、报错、进度这类动态状态变化不会自动播报，要在旁边另放一个 aria-live 区域播报，读屏用户才能知道状态变了。
引用：“Dynamic state changes are not announced”

### ui.70 弹窗 Portal 移到 body 末尾要管焦点顺序

来源：material-ui/docs/data/material/getting-started/accessibility/accessibility.md
能力：弹窗类组件默认把内容移到 body 末尾，读屏顺序与焦点顺序都会变，用弹窗时要管好焦点进出，关弹窗要把焦点送回原处。
引用：“moves its children to the end of body by default”

### ui.71 响应式用 Grid 加 useMediaQuery

来源：material-ui/docs/data/material/guides/responsive-ui/responsive-ui.md
能力：响应式布局用 Grid 网格加媒体查询 hook，网格随屏幕尺寸与方向自适应，断点切换不要手写 CSS 媒体查询拼条件。
引用：“adapts to screen size and orientation”

### ui.72 自定义 token 要扩展类型

来源：material-ui/skills/material-ui-theming/AGENTS.md
能力：往主题里加品牌专属 token 时，先在主题类型上扩展声明，加完才能在样式里取到，类型不扩展，自定义 token 在代码里就是不存在的。
引用：“Add keys on the theme”

## daisyUI 语义颜色与主题机制

### ui.73 语义色名共 20 个

来源：daisyui/skills/daisyui/colors/SKILL.md
能力：颜色只用 20 个语义名，主色、次色、强调色、中性色、底色三级、信息、成功、警告、错误各一对内容色，颜色按语义取，不按色相取。
引用：“primary: The main brand color”

### ui.74 只用语义色名，不用原色名写文本

来源：daisyui/skills/daisyui/colors/SKILL.md
能力：文本颜色只用语义色名，原色名写出的文本在暗色主题下会看不清，语义色名会随主题变，原色名在所有主题下都是同一个颜色。
引用：“If possible, use only daisyUI color names”

### ui.75 主色一页只用一次

来源：daisyui/skills/daisyui/colors/SKILL.md
能力：主色只给一页上最重要的那一个元素，只用一次，主色到处用就等于没主色，次要元素用底色与中性色。
引用：“Use it only once”

### ui.76 底色三级做层级

来源：daisyui/skills/daisyui/colors/SKILL.md
能力：页面底色分三级，base-100 是页面底，base-200 深一级做抬升，base-300 再深一级做更强的抬升，层级靠底色深浅，不靠阴影。
引用：“base-200: A darker base shade that gives elevation”

### ui.77 内容色必须与底色有清晰对比

来源：daisyui/skills/daisyui/colors/SKILL.md
能力：每个内容色都要与它搭配的底色有清晰对比，写自定义主题时内容色与底色的对比度要先验一遍，对比不够的主题不能上线。
引用：“must have clear contrast with their related colors”

### ui.78 不用 dark 前缀，主题切换靠变量

来源：daisyui/skills/daisyui/colors/SKILL.md
能力：暗色不要用 dark 前缀写两套样式，颜色变量随主题变，同一套类名在亮暗主题下自动出不同颜色，前缀写法会把主题切换写死。
引用：“Do not use dark: with daisyUI color names”

### ui.79 data-theme 切换主题，可嵌套无深度限制

来源：daisyui/skills/daisyui/colors/SKILL.md
能力：换主题只改 data-theme 属性值，挂在 html 上换全站，挂在某个元素上只换这一块，嵌套多少层都行，内层主题优先于外层。
引用：“You can nest themes with no depth limit”

### ui.80 35 套内置主题直接启用

来源：daisyui/packages/daisyui/src/themes/
能力：内置 35 套主题，亮、暗、杯子蛋糕、复古、赛博朋克、森林、黑夜都在里面，启用时在配置里点名，全部启用就写 all，不用自己从零配。
引用：“to enable all built-in themes”

### ui.81 自定义主题必须写全变量

来源：daisyui/skills/daisyui/colors/SKILL.md
能力：自写主题时 20 个语义色加半径、尺寸、边框、深度、噪点变量必须全写，缺一个，缺的那个就按默认走，主题会一半自定义一半默认。
引用：“You must include all CSS variables in the example”

### ui.82 三半径 token：选择器、输入框、容器

来源：daisyui/skills/daisyui/colors/SKILL.md
能力：圆角只定三个 token，选择器类用一个半径，输入框类用一个半径，卡片弹窗类用一个半径，换圆角风格只改三个值，不用逐个组件改。
引用：“border radius of selectors”

### ui.83 两尺寸 token：选择器与输入框

来源：daisyui/skills/daisyui/colors/SKILL.md
能力：尺寸只定两个 token，选择器类与输入框类各一个基准尺寸，默认都是 0.25rem，要放大缩小只改这两个值，尺寸体系不散。
引用：“base size of selectors”

### ui.84 边框 1px、深度、噪点三开关

来源：daisyui/skills/daisyui/colors/SKILL.md
能力：边框默认 1px，深度开关只取 0 或 1，开了给组件加阴影与立体感，噪点开关只取 0 或 1，开了给组件加颗粒感，三处都是开关不是数值。
引用：“Adds a shadow and subtle 3D depth effect”

### ui.85 颜色用 OKLCH 写

来源：daisyui/skills/daisyui/colors/SKILL.md
能力：自定义主题的颜色用 OKLCH 写，亮度、色度、色相三分开调，同一亮度换色相不跳亮，亮暗主题之间调亮度就行，颜色也可以用 hex。
引用：“Colors can use OKLCH, hex, or another format”

### ui.86 改内置主题只改必要值

来源：daisyui/skills/daisyui/colors/SKILL.md
能力：改内置主题时只写要改的那几个变量值，没写的继承原主题，不要把整套变量复制一遍再改，复制全套以后原主题升级就跟不上了。
引用：“Change only the necessary values”

### ui.87 CDN 主题用选择器写法

来源：daisyui/skills/daisyui/colors/SKILL.md
能力：不用构建流程、直接用 CDN 时，自定义主题写成选择器形式，匹配 data-theme 与主题控制器，同一套变量定义，两种写法都能用。
引用：“define the same variables in a selector”

### ui.88 按钮类名五维组合

来源：daisyui/skills/daisyui/components/button.md
能力：按钮类名按五维拼，颜色、样式、行为、尺寸、修饰各取一个，轮廓、虚线、柔和、幽灵、链接是样式维，宽、块、方、圆是修饰维，一维只取一个。
引用：“on HTML elements such as button, a, and input”

### ui.89 禁用按钮加 tabindex 与 aria-disabled

来源：daisyui/skills/daisyui/components/button.md
能力：用类名禁用按钮时，要补 tabindex 为负 1、role 为 button、aria-disabled 为真三处，类名只改样子，键盘与读屏要靠这三处才知道按钮已禁用。
引用：“tabindex="-1" role="button" aria-disabled="true"”

### ui.90 卡片三件套：标题、正文、操作区

来源：daisyui/skills/daisyui/components/card.md
能力：卡片固定三件套，图在上，标题、正文、操作区在下，操作区放按钮，卡片分横排与图满铺两种变体，尺寸五档。
引用：“Use cards to group and show content”

### ui.91 弹窗用原生 dialog 加背景层点外关闭

来源：daisyui/skills/daisyui/components/modal.md
能力：弹窗优先用原生 dialog 元素，框内放 modal-box，框外放 modal-backdrop 做点外关闭，位置分上、中、下、左、右五档，弹窗不要自己写 div 模拟。
引用：“use the HTML dialog element”

### ui.92 表格斑马纹与固定行列

来源：daisyui/skills/daisyui/components/table.md
能力：数据表格用斑马纹区分行，行头与列头可固定，尺寸五档，外层包横向滚动容器，窄屏表格横着滑，不挤列宽。
引用：“Use a table to show data in rows and columns”

### ui.93 抽屉用 checkbox 驱动开关

来源：daisyui/skills/daisyui/components/drawer.md
能力：侧边抽屉不用 JS 控制开关，用一个 checkbox 做开关状态，内容区与侧边栏分两个块，侧边可放左或放右，抽屉开关就是勾选框的勾选态。
引用：“grid layout that can show and hide a sidebar”

### ui.94 主题控制器一行切换主题

来源：daisyui/skills/daisyui/components/theme-controller.md
能力：换主题不用写 JS，一个带 theme-controller 类的勾选框或单选框，value 写主题名，勾上就切到那个主题，主题切换就是表单控件的选中态。
引用：“the page uses the theme in the input value”

### ui.95 提示条九宫格定位

来源：daisyui/skills/daisyui/components/toast.md
能力：提示条定位按九宫格，左中右乘上中下共九个位置，提示条本身只负责堆叠，内容另放，位置类名只取一个。
引用：“stacks elements in a corner of the page”

### ui.96 骨架屏与六种加载动画做加载态

来源：daisyui/skills/daisyui/components/skeleton.md
能力：加载态分两种，骨架屏占位内容区，加载动画转圈，加载动画有转圈、圆点、圆环、圆球、竖条、无限六种，尺寸五档，加载态不要留白。
引用：“Use a skeleton component to show a loading state”

### ui.97 校验纯 CSS 着色

来源：daisyui/skills/daisyui/components/validator.md
能力：表单校验不用 JS 改样式，输入框加 validator 类，校验规则由输入框自身属性定，通过变成功色，不通过变错误色，错误文案放 validator-hint 里。
引用：“sets an error color or a success color”

### ui.98 提醒四色加软描边虚线样式

来源：daisyui/skills/daisyui/components/alert.md
能力：提醒分信息、成功、警告、错误四色，样式有描边、虚线、柔和三档，方向分横竖两档，移动端加响应式前缀切横向，提醒要带 role 为 alert。
引用：“give users information about an important event”

### ui.99 徽标五尺寸做状态标记

来源：daisyui/skills/daisyui/components/badge.md
能力：状态标记用徽标，颜色八档，样式有描边、虚线、柔和、幽灵四档，尺寸五档，空徽标就是一个圆点，徽标可放在文字里也可放在按钮里。
引用：“Use a badge to show the status of data”

### ui.100 默认变体优先，不点名不加主色

来源：daisyui/skills/daisyui/usage/SKILL.md
能力：用户没点名要哪个变体时用默认变体，按钮就用 btn，不要自作主张加主色，变体与颜色只在用户明确要时才加，默认就是不加修饰。
引用：“If the user does not request a variant or color”

## Onlook 设计转代码工作流

### ui.101 真实代码跑在画布上，设计即产品

来源：onlook-dev/onlook/README.md
能力：设计不在画布外另画一张图，真实应用直接跑在画布上，改的就是产品本身，设计稿与产品之间没有翻译环节，看到的就是最终跑起来的东西。
引用：“You see your real app running live on a canvas”

### ui.102 手机平板桌面三框并排预览

来源：onlook-dev/onlook/README.md
能力：同一页面同时开手机、平板、桌面三个框并排放在画布上，改一处三处同时变，响应式问题在画布上直接看出来，不用逐个尺寸切着验。
引用：“Mobile, tablet, and desktop frames side by side”

### ui.103 改动在安全副本里做，不动原文件夹

来源：onlook-dev/onlook/README.md
能力：AI 改代码前先复制一份安全副本再改，原文件夹一字不动，改坏了丢掉副本就行，设计改动与用户原代码之间永远隔着一层副本。
引用：“so your folder is never touched”

### ui.104 设计稿与代码一致，交接不用重建

来源：onlook-dev/onlook/README.md
能力：画布上改的就是真实代码，设计完成时代码已经完成，交接环节不用按设计稿重建一遍，设计稿与代码不一致的问题从根上消失。
引用：“not a mockup that someone has to rebuild later”

### ui.105 提交前跑全部检查

来源：onlook-dev/onlook/AGENTS.md
能力：提改动前先跑全部校验，密钥扫描、类型检查、单元测试、文案检查、导入检查、构建全过才提，主分支动了要合进来再跑一遍，两次各过不等于合起来也过。
引用：“Run bun run verify before opening a PR”

### ui.106 组件独立渲染，不依赖应用上下文

来源：onlook-dev/onlook/CODING.md
能力：每个组件只靠传入的属性就能单独渲染，拿掉应用上下文也能跑，跑不起来就修导入不修组件，组件状态不要藏在组件内部，要拿到外面。
引用：“Every component renders on its own, from props”

### ui.107 文案进翻译目录，一句一个 key

来源：onlook-dev/onlook/CODING.md
能力：界面上所有文案进翻译目录，按 key 前缀分文件，一个 key 只管一句话，key 删掉时跟着最后一次引用一起删，文案不要散在代码里。
引用：“one JSON file per key prefix”

### ui.108 一句文案一个 key，禁用拼接

来源：onlook-dev/onlook/ANTIPATTERNS.md
能力：一行界面文案只用一个 key，名字、链接、数字、动词全做占位符放进 key 里，不要把几个 key 拼成一句，拼出来的句子翻译后语序会乱。
引用：“with every piece as a placeholder”

### ui.109 长注释禁写，代码说内容，提交说原因

来源：onlook-dev/onlook/WRITING.md
能力：默认不写注释，代码说什么，提交记录为什么，跟踪单记历史，超过两行的解释性注释要删掉，注释只在能防住一个很可能犯的错时写一行。
引用：“the code says what, the commit says why”

### ui.110 校验本地与 CI 跑同一套

来源：onlook-dev/onlook/CODING.md
能力：所有检查本地与 CI 跑同一套，本地过了 CI 才能过，本地没跑过的检查不要指望 CI 兜底，校验是提交门不是事后补救。
引用：“Every check runs locally as well as in CI”

### ui.111 图标与品牌资产注意授权，不可直接复用

来源：onlook-dev/onlook/ASSETS.md
能力：界面图标与品牌资产可能不在开源协议覆盖范围内，拿别人仓库的图标用之前先看授权页，没授权就换一套开源图标，不要直接复用。
引用：“swap in an openly licensed set”

### ui.112 导出自包含文件做交付

来源：onlook-dev/onlook/README.md
能力：设计成果导出成自包含的 HTML、PNG、JPEG、PDF 交出去，交出去的文件自己能打开，不依赖原工程，不依赖在线服务，交付物就是最终物。
引用：“as self-contained HTML, PNG, JPEG, or PDF”

## 怎么做
- 改 `panel.html` 里的状态区和串子区，串子区按 `parlays.json` 的 10 场显示。
- 状态区放在串子上面或下面都行。
- 改完用浏览器或简单的办法确认页面能正常打开、状态区和串子显示对了，再提交。
- 面板只放串子和状态，别加别的东西（不加交手历史、不加屏蔽了的场、不加平局场）。
- 报数只报场数，不报百分比、不算除法。

## 不能做的事
- 串子只做一个、只做 10 场，不能做多个串子、不能改成别的场数。
- 不能往面板里加别的内容：不能改成仪表盘、不能加一堆图表、不能加交手历史、不能加屏蔽了的场、不能加平局场。面板只放一个串子和一个状态区。
- 不能加别的玩法（只买胜平负）。
