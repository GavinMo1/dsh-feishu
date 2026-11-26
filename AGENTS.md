# AGENTS.md —— 装这个插件的 Agent 的合同

这份文件写给**动手装、改、排障的 Agent**，不是写给用户的。用户看 `README.md`；「为什么这么设计、被否掉了什么、已知边界的回来条件」在 `DESIGN.md`（本文件只写规则，不重复论证）。
**验证清单没过，不许说「装好了」。「飞书没反应」在确认过第 3 节之前，不算一次结论。**

## 1. 它怎么装配的

一句话：**宿主插件 + relay 子进程，NDJSON 划界**。
`index.js` 是唯一持有 `ctx` 的那半（`ctx.on('session/event')`、`agents`/`sessions`/`sessionController`、两个 waterfall 的认领位），它 spawn `bridge/relay.mjs` 并把 stdio 当请求/事件通道；relay 是唯一说飞书的那半（长连接、卡片、表情、上传下载），它**不持有 `ctx`**。
边界因此是硬的：**凭证不出宿主进程**（relay 只从 `FEISHU_BRIDGE_CONFIG` 读路径，不读 token），**状态只落一个目录**（`%LOCALAPPDATA%\dsh-feishu`，`FEISHU_BRIDGE_STATE` 可覆盖）。

### 文件地图（改哪儿之前先知道哪半是哪半）

| 文件 | 属于 | 里面有什么 |
|---|---|---|
| `index.js` | 宿主 | 单实例锁、spawn relay、`handlers()`（relay 能调的每一个方法都在这儿）、两个 waterfall 应答器、`deliver`、投递账本、文件门策略、`/dsh-feishu/bound` 路由、`apply()` |
| `client.js` | 浏览器 | 唯一入口：侧栏徽标（`sidebar.session.row.trailing` 座位 + 共享轮询）与桌面提问面板（composer dock），两件事共用一个 `__ModuleLoader__` 注册 |
| `bridge/relay.mjs` | relay | 长连接、事件入口白名单、去重、路由、命令、卡片 patch、提问/审批卡、表情回执、附件上下行 |
| `bridge/feishu.mjs` | relay | 飞书 SDK 的真实客户端（唯一 import SDK 的地方）+ `resourceBuffer()` |
| `bridge/host.mock.mjs` | 测试 | 假宿主，只给 `test/` 用，不进生产路径 |
| `lib/questiondesk.js` | 纯逻辑 | 提问的唯一裁决所：谁先答、谁被告知 `closed`、超时常量的唯一定义。无 `ctx`、无 IO、时钟可注入 |
| `lib/*.js` 其余 | 纯逻辑 | 除 `lib/paths.js` 外全是无 IO 的纯函数（状态文件、去重、路由表、卡面、限流、回执、投递账本、文件门） |
| `test/*.test.mjs` | 测试 | 一份文件一个面（`lib`/`cards`/`fileguard`/`receipt`/`deliverylog`/`feishu`/`relay`/`plugin`/`indicator`/`questiondesk`/`questionpanel`/`defaults`）；权威清单是 `package.json` 的 `test` 脚本 |
| `cordis.patch.yml` | 装配 | `id: feishu-bridge`（profile 条目标识，**别跟着包名改**） |
| `package.json` | 装配 | 包名 `dsh-feishu`、`dsh.bundle.patch`、`dsh.client`（浏览器半边的入口声明） |
| `README.md` / `DESIGN.md` | 文档 | 用户视角 / 为什么这样设计，两份各管一摊 |

进度账与竞品笔记属维护侧材料，**不在本仓**——发布树只放代码、测试、三份文档、`LICENSE`、`cordis.patch.yml`、`package.json`。

## 2. 不变量（改代码前先读这一节）

1. **`CheckMark` 只由宿主确认触发**，`CrossMark` 只由确认的失败触发；**问不到就什么都不挂**。`probeDeliver` 只可能答「是 / 不知道」，`null` 永远不代表失败。
2. **超时按取消，不按拒绝**。同一句立场原本只用在提问上（`a cancelled question is not a refusal`），审批同规：沉默 = 这件事没发生，不是「用户说不」。
3. **只有 `allowed-once` 会放行**。`allowed-always` 永不发送——一次点击不该变成永久授权。
4. **白名单先于一切**：`allowed_open_ids` 在事件入口、卡片回调入口各查一次。未绑定群、`dead` 群、通道断开 → **按取消处理**，绝不静默放行。
5. **状态目录不可手改、不可 git 化**：`config.json` 里有 app secret，`groups.json` 是路由的唯一真相。改路由走工具，不编辑文件。
6. **一轮一张进度卡**：创建有 in-flight 门闩（并发两次 update 也只建一张），patch 遵守 `card_patch_min_interval_ms`。
7. **`cordis.patch.yml` 的 `id` 与包名是两件事**：`id: feishu-bridge` 是 profile 条目标识，**改名会留孤儿条目**；包名是 `dsh-feishu`。
8. **`bridge/` 与 `lib/` 只许 `node:` 内置**（`@larksuiteoapi/node-sdk` 是唯一运行时依赖，且它不是内置的例外——它就在 `dependencies` 里）。
9. **谁最后说话，谁回答问题**：`user-questions/request` 只在「该会话最近一次输入来自飞书且在 10 分钟内」时才抢。来源只记在内存里，重启后是「未知」，未知就不抢。**没有「等 N 秒没人答就交给桌面」的兜底**——一个问题只能有一个归属，否则两边能同时答。来源判定有两条硬规矩（0.4.5 因此出过真机 bug）：**① 只有 `source.kind === 'user'` 的 `user/message` 才算「人说的话」**——宿主把 `time-context` / `runtime-context` / `agent-instructions` / 对端 `agent-message` 也投影成 `user/message`，它们与「谁在键盘前」无关；空文本同样不算。**② 3 秒回音窗内 `desktop` 不得覆盖 `feishu`**（投递与它引发的事件相差毫秒级，人打字是秒级）。
10. **指示灯路由必须自鉴权**：DSH 的具名路由**先应答、后检查**，`/dsh-feishu/bound` 里那句 `connection.requestRejection` 是它唯一的门。拿不到 verdict 就 403，**永不退化成「不鉴权也回答」**。
11. **一条提问只能被答一次**：群卡与桌面面板都经 `lib/questiondesk.js` 交答案（文字回复与超时同路），entry 只离开一次，另一边被告知 `closed` 与 `by`。**不要在 `index.js` 或 `client.js` 里另存一份「这问题还开着吗」**——那就是第二个真相。

## 3. 验证清单（装完 / 改完 / 升级后，五步 + 一条徽标）

1. **进程活着**：`<状态目录>\bridge.log`（Windows 是 `%LOCALAPPDATA%\dsh-feishu\`）里依次出现
   `{"side":"plugin","event":"..."}`（插件启动）→ `{"side":"relay","event":"state-loaded",...}` → **`{"event":"ready","feishu":"real","credential":"verified"}`** → **`{"event":"announced","chats":N,"version":"x.y.z"}`**。
   看不到 `ready` ＝ 桥没连上；`credential` 不是 `verified` ＝ 凭据问题（见 4.5）。
2. **宿主这侧通**：群里发 `/diag`。要点：`宿主：通`（NDJSON 往返活）、`飞书：real`、`调用：{...}`（本进程计数）。回「这条没处理成功：…」说明宿主方法抛错，把那行原文贴出来。
3. **投递真的通**：群里发一句普通文字。**该看到**三件事：自己那条消息被贴上 `Typing` → 变 `CheckMark`（或失败变 `CrossMark` + 一句原因）；进度卡出现并**原地刷新**（不是每条新消息）；回合结束后回答以卡片形式回来。
4. **失败路径能出声**：把某个群 `/unbind` 后再发一句 → 必须收到 `CrossMark` + 「这个群还没接到 DSH 会话」。**收不到就是回执链路断了**，别继续验别的。
5. **单测**：`node --test test/*.test.mjs` 全绿（或 `npm test`）。**宿主接口哨兵不在本仓**——`compat-check` 读的是 DSH 安装目录里 `app.asar` 的宿主源码，跟着 DSH 版本走，留在主仓；本仓的检查只有单测与冒烟。
6. **侧栏徽标（0.4.0 起）**：绑定的会话在侧栏行尾该有一个青色 `IM` 徽标。没有先看 `bridge.log` 有没有 `indicator-route-registered`；然后**用浏览器**打开 `http://127.0.0.1:<GUI 端口>/dsh-feishu/bound`（页面里自带凭据），该看到 `{"v":1,...}`。**裸 curl 一定是 403，而且那个 403 证明不了任何事**——见第 4 节第一行。

## 4. 误诊手册（每条都真机撞过）

**先看这一条：它是最容易把「它明明在跑」误判成插件坏了的情形。**

| | |
|---|---|
| **症状** | 日志有 `ready` 与 `credential:"verified"`，群里发消息却没反应；换一台机器、或把另一台关掉，立刻恢复 |
| **真因** | 一个飞书应用同时只允许**一条**长连接：后连上的踢掉先连上的，被踢的一侧 SDK 自己重连（`autoReconnect: true`、`reconnectInterval: 120000`、`reconnectCount: -1`），于是两边互踢、消息随机落一边。**桥不监听长连接关闭**，所以本地日志里没有任何「断了」的行；`/status` 的「飞书连接：已连（长连接）」只按 `feishu.mode` 拼字符串，不代表链路活着 |
| **自查** | `grep -c '"event":"ready"'` 之后看**是不是还有第二个进程**在跑（另一台机器 / 另一个 DSH / 另一个 profile 装了同一份）。全停到只剩一个，看群里是否立刻恢复。长期要两台都用 → 建两个自建应用（各 App ID / Secret） |

其余：

| 你看到的 | 真因 | 怎么办 |
|---|---|---|
| `curl /dsh-feishu/bound` 回 403，你据此判断「路由没挂上」 | **未鉴权的请求在路由之前就被 Connection 统一拒了**：`/`、任意不存在的路径、这条路由，三者回的都是同一个 `403 + cache-control: no-store`。状态码分不出「我的路由说的」和「SPA fallback 说的」 | 看响应头有没有 **`x-dsh-feishu-route: bound`**（拒绝与成功都带），或者直接用浏览器打开。**没有这个头 = 请求根本没到这条路由**，与插件是否加载无关 |
| 日志第一行是 `{"event":"api-shape-mismatch","missing":[...]}` | 宿主接口变了（`sessionController.resolveAgent` / `agents.withoutInitiator` / `sessions.flush` / `sessionController.list` 里缺了一个）：插件**主动不启动**，什么都不做 | 看 `missing` 列的是哪个方法；这是版本不匹配，改配置与重启都没用。验过的宿主版本写在 `README.md` 的排障一节 |
| 每个群都收到「这条没处理成功：…」，日志 `deliver-flush-failed` 或抛错里带 `@deepseek-ai/dsh-llm` | `hostRequire('@deepseek-ai/dsh-llm')` 取不到（`profileContext.installAnchor` 没给出来）。`llm()` 没有兜底，所以它抛在**第一条消息**上，而不是启动时 | 与上一行同源：宿主版本/装载方式不对，先换回验过的版本。别去改 `config.json` |
| `[image 下载失败：unsupported-method…]` | **NDJSON 通道的错**：relay 向宿主请求了一个 `handlers()` 里没有的方法。**跟飞书权限无关** | 查 `index.js` 的 `handlers()` 有没有那个方法；缺就补，或者把活挪到桥这一侧（下载就是这么修的） |
| `The "data" argument … Received an instance of IncomingMessage` | 把 **HTTP 响应对象**当字节了。`getReadableStream()` 回的是流 | 先抽干成 Buffer 再落盘（`resourceBuffer()`），别直接 `writeFileSync` |
| 群里出现字面 `**粗体**` | 飞书 2.0 markdown 对 `**` 与文本的**空格规则**很挑 | 粗体两侧外侧补空格（`lib/cards.js` 的 `tidyMd`/`mendEmphasis`），别在卡外再拼字符串 |
| 卡片能发出去，按了按钮没反应 | 后台的**卡片回调**没配成长连接，或漏了 `card.action.trigger`（这是控制台的一步，不是代码问题） | 按 `README.md`「在飞书后台把机器人建出来」第 7 步补上并重新发版 |
| 表情接口回 `231001` | **emoji key 拼错**（枚举大小写混用），不是没权限 | 只许 `Typing` / `CheckMark` / `CrossMark`，白名单在 `lib/receipt.js`，客户端会在发请求前拒掉 |
| 所有飞书调用一起报错、像权限问题 | 免费租户配额烧完（`99991403`） | 看 `/diag` 的调用计数；别在这时候改权限设置 |
| `config-invalid`（`allowed_open_ids is empty`）+ 退出码 2 | 空白名单不是「谁都行」，是**直接停下不重试**。群里会毫无反应，只有这一行日志 | 填上自己的 `open_id`：先随便发一句让日志打 `{"event":"denied","openId":"ou_…"}`，抄那串 |
| `fatal credential-invalid` + 退出码 3 | 凭据被飞书**拒绝**（不是网络） | 改 `config.json` 的 `app_secret`；重启治不了它，所以插件不会重启循环 |
| `credential-unreachable` + 退出码 1 | 探测没得到答复（网络/DNS） | 等退避重试，别改配置 |
| 桥「看着在跑」但群里没反应 | 群没绑定 / `dead` / 白名单没含这个人 | 先 `/status` 看绑定态；白名单是 `allowed_open_ids` |
| 改了代码没生效 | 插件走 junction，`dsh-hmr` 不跟 junction；**包目录被移动过时需要重启** | `plugin_manager set_plugin` 开关一次（`target` 填 `entryId`）；`restart-required` 就只能重启 |

## 5. 改动前的自检顺序

1. `node --check index.js client.js bridge/relay.mjs bridge/feishu.mjs lib/paths.js`
2. `node --test test/*.test.mjs`（或直接 `npm test`，那份清单在 `package.json` 里，加新测试文件时同步改它）
3. `node test/smoke.mjs`（mock 端到端，19 项）
4. `node scripts/compat-check.mjs` —— **本仓没有这个脚本**（它读宿主 `app.asar` 源码，留在主仓）。要跑就去主仓跑；在本仓只需接受「单测+冒烟绿」这个下限。
5. 真机：第 3 节六步。

**别做的三件事**：别为了变绿放宽断言；别手改 `%LOCALAPPDATA%\dsh-feishu` 里的状态；别把 `--feishu=mock` 以外的假客户端路径带上生产（`FEISHU_BRIDGE_FEISHU_MODE` 只给测试）。

**新写的测试别直接 `fs.mkdtempSync(path.join(os.tmpdir(), …))`**：用 `test/tmp.mjs` 的 `mkdtemp(prefix)`，它在进程退出时自己删。不然一轮 `npm test` 会在 `%TEMP%` 里留下上百个 `feishu*` 目录（2026-11-26 手工清了 1065 个）。临时文件同理 —— 放进 `mkdtemp()` 给的目录里，别裸写 `os.tmpdir()`。`test/smoke.mjs` 用固定名 `feishu-smoke`，它自己删；但调用方用 `FEISHU_BRIDGE_STATE` 指定了目录时**不删**（那是你的，不是它的）。

## 6. 危险操作边界

这些是「做了会出事、而且事后很难查」的操作。左边是动作，右边是**为什么**——不是纪律宣示。

| 别做 | 为什么 | 该怎么做 |
|---|---|---|
| 手改状态目录里的文件（`config.json` / `groups.json` / `seen.json`） | 那是运行中进程的唯一真相，进程里还留着一份内存副本；手改之后两者不一致，症状是「改完没生效」或路由跳错会话。`config.json` 里还有 app secret | 改路由走群里的命令；改配置走 `<状态目录>\config.json` 之后**重启 DSH**（不是热改） |
| 在 `plugins/` 下 `rm` / `del` / `Remove-Item` | 回收站是唯一能反悔的删除 | `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')` |
| 手改 `%USERPROFILE%\.dsh\profiles\<name>\` 而不备份 | 那是真机 profile，改坏了 DSH 起不来；主仓的接线脚本会备份，手改不会 | 只改 `dependencies` 里那一行 `link:…`，改前把这份 `package.json` 复制一份；改完 `pnpm install` 再看 `ready` |
| 单方面重启 DSH | 重启会中断正在跑的回合、重建所有进度卡（卡会先失效再重开） | 走 `plugin_manager set_plugin` 开关；`restart-required` 时把人叫来 |
| 为了装新代码 `git mv` 插件目录 | 在线重载不吃「包目录被移动」（`restart-required` + `package-moved`），且 profile 里的 `link:` 会指空 | 目录改名只在一次重启窗口里做，改完立刻验 `ready` + `announced` |
| 只改 `package.json` 的 `version` 而不建 tag | 机器之间靠 `dsh-feishu/v*` tag 同步，版本只是注释 | 建 tag 后**立刻 push**（仓库开了 `fetch.pruneTags`） |
| 用 `git add -A` / `git add .` | 同一棵树里常有别的会话的未提交产物（文档、临时脚本、别人的新文件都出现过） | 按路径 add，提交前先 `git status` |
| 改 `cordis.patch.yml` 的 `id` | 那是 profile 条目标识，改了会留一条孤儿条目 | 只改包名，`id` 保持 `feishu-bridge` |

## 7. 交给下一个 agent 的一句话

**先读第 2 节，再改代码；改完按第 5 节的四条命令跑一遍；第 3 节的真机清单没过之前别说「好了」。** 遇到「为什么是这样」的问题，去 `DESIGN.md` 找那一节，别在这里加论证。
