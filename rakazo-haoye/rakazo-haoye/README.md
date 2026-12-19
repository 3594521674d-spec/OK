# 郝爷AI员工队

受 [Rakazo](https://github.com/elie222/rakazo)（Apache-2.0）启发的轻量自研版，不是 Rakazo 源码。Rakazo 本体是 pnpm/turbo 大工程；这版零依赖，一条命令跑。

成员：管家、小说、漫剧、电商、足球、蒸馏、保安。

## 跑
```bash
node server.js
# 打开 http://127.0.0.1:8790
```

## 接模型（OpenAI 兼容口，任选）
```bash
MODEL_BASE=https://你的模型口/v1 MODEL_KEY=钥匙 MODEL_NAME=模型名 node server.js
```
没配模型也能开，成员会直说没配，不假装干活。

## 接口
- `GET /api/members` 成员
- `GET /api/state` 消息和任务
- `POST /api/chat` {member,text}
- `POST /api/task` 加任务

许可：本目录代码自研；Rakazo 名字与灵感归原作者 elie222，Apache-2.0。
