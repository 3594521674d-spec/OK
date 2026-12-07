/**
 * 网关层共享的轮转上限。
 *
 * ## 为什么单独一个文件
 *
 * `server.ts`（对话换号）与 `media.ts`（生图换号）都用它，且口径
 * 必须一致（最多换 3 个号）。若它留在 `server.ts`，`media.ts` 就要从
 * `server.ts` import 一个**值**，容易成环；按 `http.ts` 的先例抽到这里。
 *
 * 按 `http.ts` 的先例（“单独一个文件是为了避免循环 import”），共享值
 * 抽到这里：`server.ts` 与 `media.ts` 都从这里 import，图是 DAG。
 */
export const MAX_ROTATE = 3
