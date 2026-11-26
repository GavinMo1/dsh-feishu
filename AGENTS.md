# AGENTS.md —— 装这个插件的 Agent 的合同

这份文件写给**动手装、改、排障的 Agent**，不是写给用户的。用户看 `README.md`。
**验证清单没过，不许说「装好了」。「飞书没反应」在确认过第 3 节之前，不算一次结论。**

## 1. 它怎么装配的

一句话：**宿主插件 + relay 子进程，NDJSON 划界**。
`index.js` 是唯一持有 `ctx` 的那半（`ctx.on('session/event')`、`agents`/`sessions`/`sessionController`、两个 waterfall 的认领位），它 spawn `bridge/relay.mjs` 并把 stdio 当请求/事件通道；relay 是唯一说飞书的那半（长连接、卡片、表情、上传下载），它**不持有 `ctx`**。
边界因此是硬的：**凭证不出宿主进程**（relay 只从 `FEISHU_BRIDGE_CONFIG` 读路径，不读 token），**状态只落一个目录**（`%LOCALAPPDATA%\dsh-feishu`，`FEISHU_BRIDGE_STATE` 可覆盖）。

## 2. 不变量（改代码前先读这一节）

1. **`CheckMark` 只由宿主确认触发**，`CrossMark` 只由确认的失败触发；**问不到就什么都不挂**。`probeDeliver` 只可能答「是 / 不知道」，`null` 永远不代表失败。
2. **超时按取消，不按拒绝**。同一句立场原本只用在提问上（`a cancelled question is not a refusal`），审批同规：沉默 = 这件事没发生，不是「用户说不」。
3. **只有 `allowed-once` 会放行**。`allowed-always` 永不发送——一次点击不该变成永久授权。
4. **白名单先于一切**：`allowed_open_ids` 在事件入口、卡片回调入口各查一次。未绑定群、`dead` 群、通道断开 → **按取消处理**，绝不静默放行。
5. **状态目录不可手改、不可 git 化**：`config.json` 里有 app secret，`groups.json` 是路由的唯一真相。改路由走工具，不编辑文件。
6. **一轮一张进度卡**：创建有 in-flight 门闩（并发两次 update 也只建一张），patch 遵守 `card_patch_min_interval_ms`。
7. **`cordis.patch.yml` 的 `id` 与包名是两件事**：`id: feishu-bridge` 是 profile 条目标识，**改名会留孤儿条目**；包名是 `dsh-feishu`。
8. **`bridge/` 与 `lib/` 只许 `node:` 内置**（`@larksuiteoapi/node-sdk` 是唯一运行时依赖，且它不是内置的例外——它就在 `dependencies` 里）。
9. **谁最后说话，谁回答问题**：`user-questions/request` 只在「该会话最近一次输入来自飞书且在 10 分钟内」时才抢。来源只记在内存里，重启后是「未知」，未知就不抢。**没有「等 N 秒没人答就交给桌面」的兜底**——一个问题只能有一个归属，否则两边能同时答。
10. **指示灯路由必须自鉴权**：DSH 的具名路由**先应答、后检查**，`/dsh-feishu/bound` 里那句 `connection.requestRejection` 是它唯一的门。拿不到 verdict 就 403，**永不退化成「不鉴权也回答」**。

## 3. 验证清单（装完 / 改完 / 升级后，五步 + 一条徽标）

1. **进程活着**：`%LOCALAPPDATA%\dsh-feishu\bridge.log` 里依次出现
   `{"side":"plugin","event":"..."}`（插件启动）→ `{"side":"relay","event":"state-loaded",...}` → **`{"event":"ready","feishu":"real","credential":"verified"}`** → **`{"event":"announced","chats":N,"version":"x.y.z"}`**。
   看不到 `ready` ＝ 桥没连上；`credential` 不是 `verified` ＝ 凭据问题（见 4.5）。
2. **宿主这侧通**：群里发 `/diag`。要点：`宿主：通`（NDJSON 往返活）、`飞书：real`、`调用：{...}`（本进程计数）。回「这条没处理成功：…」说明宿主方法抛错，把那行原文贴出来。
3. **投递真的通**：群里发一句普通文字。**该看到**三件事：自己那条消息被贴上 `Typing` → 变 `CheckMark`（或失败变 `CrossMark` + 一句原因）；进度卡出现并**原地刷新**（不是每条新消息）；回合结束后回答以卡片形式回来。
4. **失败路径能出声**：把某个群 `/unbind` 后再发一句 → 必须收到 `CrossMark` + 「这个群还没接到 DSH 会话」。**收不到就是回执链路断了**，别继续验别的。
5. **单测与哨兵**：`node --test test/*.test.mjs` 全绿；`node scripts/compat-check.mjs`（monorepo 根）**73 PASS / 0 FAIL / 0 STALE**。STALE 不是 DSH 变了，是这张表的 `sites` 过期了。
6. **侧栏徽标（0.4.0 起）**：绑定的会话在侧栏行尾该有一个青色 `IM` 徽标。没有先看 `bridge.log` 有没有 `indicator-route-registered`；然后**用浏览器**打开 `http://127.0.0.1:<GUI 端口>/dsh-feishu/bound`（页面里自带凭据），该看到 `{"v":1,...}`。**裸 curl 一定是 403，而且那个 403 证明不了任何事**——见第 4 节第一行。

## 4. 误诊手册（每条都真机撞过）

| 你看到的 | 真因 | 怎么办 |
|---|---|---|
| `curl /dsh-feishu/bound` 回 403，你据此判断「路由没挂上」 | **未鉴权的请求在路由之前就被 Connection 统一拒了**：`/`、任意不存在的路径、这条路由，三者回的都是同一个 `403 + cache-control: no-store`。状态码分不出「我的路由说的」和「SPA fallback 说的」 | 看响应头有没有 **`x-dsh-feishu-route: bound`**（拒绝与成功都带），或者直接用浏览器打开。**没有这个头 = 请求根本没到这条路由**，与插件是否加载无关 |
| `[image 下载失败：unsupported-method…]` | **NDJSON 通道的错**：relay 向宿主请求了一个 `handlers()` 里没有的方法。**跟飞书权限无关** | 查 `index.js` 的 `handlers()` 有没有那个方法；缺就补，或者把活挪到桥这一侧（下载就是这么修的） |
| `The "data" argument … Received an instance of IncomingMessage` | 把 **HTTP 响应对象**当字节了。`getReadableStream()` 回的是流 | 先抽干成 Buffer 再落盘（`resourceBuffer()`），别直接 `writeFileSync` |
| 群里出现字面 `**粗体**` | 飞书 2.0 markdown 对 `**` 与文本的**空格规则**很挑 | 粗体两侧外侧补空格（`lib/cards.js` 的 `tidyMd`/`mendEmphasis`），别在卡外再拼字符串 |
| 表情接口回 `231001` | **emoji key 拼错**（枚举大小写混用），不是没权限 | 只许 `Typing` / `CheckMark` / `CrossMark`，白名单在 `lib/receipt.js`，客户端会在发请求前拒掉 |
| 所有飞书调用一起报错、像权限问题 | 免费租户配额烧完（`99991403`） | 看 `/diag` 的调用计数；别在这时候改权限设置 |
| `fatal credential-invalid` + 退出码 3 | 凭据被飞书**拒绝**（不是网络） | 改 `config.json` 的 `app_secret`；重启治不了它，所以插件不会重启循环 |
| `credential-unreachable` + 退出码 1 | 探测没得到答复（网络/DNS） | 等退避重试，别改配置 |
| 桥「看着在跑」但群里没反应 | 群没绑定 / `dead` / 白名单没含这个人 | 先 `/status` 看绑定态；白名单是 `allowed_open_ids` |
| 改了代码没生效 | 插件走 junction，`dsh-hmr` 不跟 junction；**包目录被移动过时需要重启** | `plugin_manager set_plugin` 开关一次（`target` 填 `entryId`）；`restart-required` 就只能重启 |

## 5. 改动前的自检顺序

1. `node --check index.js client.js bridge/relay.mjs bridge/feishu.mjs lib/paths.js`
2. `node --test test/lib.test.mjs test/cards.test.mjs test/fileguard.test.mjs test/receipt.test.mjs test/deliverylog.test.mjs test/feishu.test.mjs test/relay.test.mjs test/plugin.test.mjs test/indicator.test.mjs test/defaults.test.mjs`
3. `node test/smoke.mjs`（mock 端到端，19 项）
4. `node scripts/compat-check.mjs`（宿主接口哨兵，73 条）
5. 真机：第 3 节六步。

**别做的三件事**：别为了变绿放宽断言；别手改 `%LOCALAPPDATA%\dsh-feishu` 里的状态；别把 `--feishu=mock` 以外的假客户端路径带上生产（`FEISHU_BRIDGE_FEISHU_MODE` 只给测试）。
