# feishu-bridge —— 夜间进度

更新时间：2026-11-25 夜间（自治区间）
当前状态：**地基完成，未接真飞书**（按夜间边界，今夜一律 mock）。

## 已完成

| 段 | 内容 | 验证 |
|---|---|---|
| 包与清单 | `package.json` / `cordis.patch.yml` / `.gitignore` | — |
| 通道 | `lib/channel.js` NDJSON，15s 超时、`ipc-closed`、`onDown` | `defaults.test.mjs`、`smoke.mjs` |
| 状态文件 | `lib/jsonstore.js` 原子写 + `.bak`；`absent`/`corrupt`/`recovered` 三态分开 | `lib.test.mjs` |
| 去重 | `lib/seen.js`，`[[id,ms]]` 格式、**先落盘再投递**、时间窗保留 + 硬上限、损坏不静默 | `lib.test.mjs`、`smoke.mjs` |
| 路由表 | `lib/groups.js`，`version`+`groups`+`byChat`、双向一致校验、未知版本拒启动 | `lib.test.mjs`、`plugin.test.mjs` |
| 卡片层 | `lib/cards.js` 2.0-only、`sanitizeForCard`、字节截断、代码围栏补齐、form/checker 多选、200 元素/30KB 守卫 | `cards.test.mjs` |
| 限流 | `lib/ratelimit.js` 每群令牌桶（新消息 + patch 同一桶） | `cards.test.mjs` |
| 卡模型 | `lib/cardmodel.js` `SessionEvent` → 卡片字段，行/面板有界 | `cards.test.mjs` |
| relay | 长连接、白名单在事件入口、去重、路由、命令、进度卡原地 patch、提问卡、附件、`stale-event-dropped` | `smoke.mjs` 16 项 |
| 插件主体 | `index.js`：单实例（命名管道）、spawn、可重试退出码表、`prepend` 应答器、投递、迁移、启动对账 | `plugin.test.mjs` 22 项 |
| 两个桩 | `bridge/host.mock.mjs`、`bridge/feishu.mjs` 的 mock 实现 | `smoke.mjs` |

命令与结果：

```
node --test test/lib.test.mjs test/cards.test.mjs test/plugin.test.mjs test/defaults.test.mjs
  → 68 tests, 68 pass, exit 0
node test/smoke.mjs        (FEISHU_BRIDGE_STATE=<temp>)
  → 19/19 checks passed, exit 0
```

## 与 PLAN/FEISHU-API 六条硬约束的对应

| 约束 | 落点 | 测试 |
|---|---|---|
| 3 秒墙（回调） | `onCardAction` 同步分派，`await` 全在返回之后 | `cards.test.mjs`、代码审阅 |
| 3 秒墙（长连接） | `onInbound` 同步去重落盘后立刻返回，`dispatch` 不 await | `smoke.mjs` |
| 去重用 `message_id` | `SeenStore`，全路径一致 | `lib.test.mjs` |
| 卡片消毒 | `sanitizeForCard`：图片改文字、围栏顶格 | `cards.test.mjs`（含整卡失败场景） |
| 2.0 不许 1.0 字段 | `FORBIDDEN_KEYS`/`FORBIDDEN_TAGS` 全树扫描 | `cards.test.mjs` |
| 150KB/30KB 是字节 | `byteLength` 全线使用 | `lib.test.mjs`、`cards.test.mjs` |
| 切分不切断代码块 | `splitForText` / `splitForCards` 补围栏 | `cards.test.mjs` |
| 单群 5 QPS | `ChatRateLimiter`，新消息与 patch 同桶 | `cards.test.mjs` |
| 多选 = form 根层 + checker + submit | `questionCard` 的 `multiSelect` 分支 | `cards.test.mjs`（断言 form 在根层、panel 内无 form、checker 有 name） |
| 200 元素 / 5 表 / 30KB | `serialize` 守卫、`MAX_CARD_ELEMENTS` | `cards.test.mjs` |
| 附件大小上限 | sendFileToChat 里先 statSync 再比 30 MB，超了报实际大小 | 代码审阅（mock 未造 30 MB 样本）；超限话术已改成「要我切成 N 段再发吗」，`relay.test.mjs` 用 33 MB 稀疏文件钉住 |

## 待决（我自己拿不准，不阻塞的部分已继续）

1. **附件上传/下载的大小校验**：手册给了图片 10 MB / 文件 30 MB / 下载 100 MB，但 DSH 侧「超限时该回一句什么人话」没定。倾向：先按手册如实拒绝并报出实际大小（「这个文件 45 MB，超过飞书 30 MB 上限」），不做自动压缩。
2. **合并转发（`im.v1.message.get` 取 children）**：按统筹裁决做保守实现 + 降级，但**未实测**，也没在 mock 里造样本。倾向：等真环境联调时补，代码先留 TODO 不做假实现。
3. **`ctx.on(event, listener, prepend)` 第三参**：源码与 README 都表明 `prepend: true` 存在，但本插件没有真机验证过「桌面浏览器开着时问题只出现在飞书」。`listen()` 里做了三失败回两参并写日志。倾向：真环境第一件事就是验这条。
4. ~~**`probeDeliver` 的判据**~~ → **0.1.4 已裁：这个判据测不出东西，已降级为「只答是，不答否」**。宿主的 `claim()` 在 `preStep` 第一行就把 inbox 行移出队列，而 probe 只在 IPC 超时 15 秒后才被调用——**真正送到的路径上它必然看不到那行**，旧实现返回 `present:false` 等于把「已送达」报成「丢了」，用户会重发、同一指令跑两遍。现在 `probeDeliver` 只在**还留在队列里**时回 `present:true`，其余一律 `present:null` + `reason`，relay **不再用它判回执**（0.1.4 起 `CheckMark` 只由宿主 `deliver` 的 `ok:true` 触发，`CrossMark` 只由确认的失败触发，问不到就什么都不挂）。顺带修了 `JSON.stringify(content).includes(text)` 的假阴性：多行/带引号的正文以前永远匹配不到，现在按块的可见文本比对。**现在它是没人调用的死代码**；下一步若要做「超时也能正面确认」，需要宿主侧投递账本（见 `decisions.md` E4）。
5. **群名与飞书群改名**：`/rename` 只改映射里的显示名，不改飞书群名（要 `im:chat:update` 权限）。倾向：一期不申请该权限。

## 已知未做（清单 A 里还没落地的）

- 附件双向：收已实现（图片/文件/视频/动图 + 音频固定拒绝），**发文件（`sendFile`）只实现了客户端方法，没有 `/send` 命令**；
- 模型/上下文卡（`/status` 只有连接态与用量，没有模型名与上下文百分比）；
- 合并转发展开（决定：一期不做，见 `decisions.md` E5-4）；
- 额度用完提示（只有 `quota_warn` 计数，没有到阈值时的主动提醒）；
- 群生命周期里的「机器人被移出群」检测（`chatAlive` 有，但没在发送失败时标 `dead`）。

## 下一步（按开工令顺序）

1. 真飞书 SDK 接线实测（`--feishu=real`，需统筹放行）；
2. 上面「已知未做」逐条补；
3. `compat-check` 断言（6 条）+ 运行时形状自检已写在 `index.js`（`api-shape-mismatch`），但哨兵表尚未加入 `scripts/compat-check.mjs`——**需要与插件同一次提交**，否则哨兵自己 STALE。

## 收工补齐（统筹 23:05 指出的 4 个缺口）

| 缺口 | 状态 | 落点 / 证据 |
|---|---|---|
| >150KB 转 .md 附件 | **已补** | `relay.mjs` `sendLongResultAsFile`；`smoke.mjs` 断言 `result-as-file` + mock 收到 file + 预览文本 |
| `sendFile` 无调用方 | **已补**，接一次覆盖两个场景 | ① 超大结果走 `sendLongResultAsFile`；② agent 调 `present` 时 `index.js` `forwardPresentedFiles` 把文件送进群（`plugin.test.mjs` 两条用例） |
| 重启后旧进度卡未标失效 | **已补** | `reconcile` 改发 `card/expire`；relay `expireCard` 把卡 patch 成「这张卡已失效」并从内存删条目（下一轮新开一张）。不再用 `card/resume` 续命 |
| 「已连接」问候语 | **已补** | `index.js` `announce()`：通道 `ping` 通后，给每个已绑定群发一次「桥已上线（pid / 时间）」，每进程一次（`plugin.test.mjs` 断不重复） |

`/stop` 的 `feishu-stop` 终止原因一直在（`index.js` 的 `cancelTurn`），未返工。

## 安全审查（S1/S2/S4/S5）修复 —— v0.1.1

| 项 | 处置 | 落点 / 证据 |
|---|---|---|
| **S1 `present` 可外发任意本机文件** | **已修**：路径白名单（工作区根 + 会话 cwd 子树），先 `realpath` 再判断；叠加硬拒清单 `~/.ssh` `~/.aws` `~/.claude` `~/.dsh` `~/.gnupg` `~/.config` + 桥自己的 `config.json`；拒绝时日志 `file-send-denied` + 群里一句人话。**没有加确认弹窗**（用户不看审批，弹了也不会点） | `lib/fileguard.js`；`test/fileguard.test.mjs` 9 条（工作区内放行 / 区外拒绝 / **symlink 逃逸拒绝** / 敏感目录即便在工作区内也拒绝 / 目录 / 缺失 / 空路径 / 显式额外拒绝项 / 前缀不误判）；`plugin.test.mjs` 断言群消息与文件转发 |
| S2 投递文本无来源标记 | **已修**：插件侧在用户文本前加不可伪造的一行 `[飞书群消息 <open_id> @ <chat_id>]`；前缀由 Host 加，用户输入无法伪造 | `index.js::deliver`；`plugin.test.mjs` 断言前缀存在且正文保留 |
| S4 一次 `/bind` 覆写未知版本表 | **已修**：`refuseGroupRouting` 接上（`resolveChat` 返回 `unusable`、`bindSession` 拒绝、`persistGroups` 拒绝）；`.bak` 轮转保 **5 代** | `index.js`、`lib/jsonstore.js`（`BACKUP_GENERATIONS`）、`lib/groups.js`；`lib.test.mjs` 断言 5 代都在 |
| S5 主文件损坏静默退回旧绑定 | **已修**：`readState({recover:false})`，`groups.json` 损坏即拒绝路由并大声报错（群里提示怎么恢复），**不再**用 `.bak` 顶上 | 同上；`lib.test.mjs` 与 `plugin.test.mjs` 各一条 |
| 死配置键 `paused` | **已删**（实际零减速带，留着比没有更坏） | `bridge/relay.mjs` |

验证：`node --test test/{lib,cards,fileguard,plugin,defaults}.test.mjs` → **81 tests, 81 pass, exit 0**；`node test/smoke.mjs` → **19/19, exit 0**。

备注：S1 的拒绝话术按 reason 分四种（敏感目录 / 不是文件 / 找不到 / 不在工作区），每条都带实际路径，避免「被拒了但不知道为什么」。
## 0.1.4 —— 真机验收后修的五条（2026-11-26）

来源：`acceptance.md`（真机报告，四条 FAIL + 一条顺带）。每条都在本地复现过再改。

| 缺陷 | 根因 | 修法 | 钉住它的测试 |
|---|---|---|---|
| F1 `/status`、`/diag` 群里零回复 | `relay.mjs` 向宿主请求 `usage`，宿主 `handlers()` 里没有这个方法 → `unsupported-method` → `dispatch()` 抛错 → 只留一行 `dispatch-failed` | 两个命令改用 **relay 自己的计数器**（`this.usage` / `this.count()`），不再向宿主借；并且 `dispatch-failed` 现在会在群里回一句「这条没处理成功：<detail>」 | `relay.test.mjs` 的 `/status`、`/diag`、`a command that throws still answers the group` |
| F2 一个回合两张卡，多出那张永久僵尸 | `entry.messageId === undefined` 当「第一张卡」的哨兵，但 `await sendCard` 之后才回写，往返里第二条 update 会再建一张 | in-flight 门闩：`entry.creating` 存住创建中的 promise，第二次 update 只置 `dirty` 并等同一个 promise，创建完成后补一次 patch | `relay.test.mjs` 的两条并发用例（2 次 / 3 次并发各只建 1 张卡） |
| F3 `probeDeliver` 会说反话 | 判据查 `agent.inbox`，而宿主 `claim()` 在 `preStep` 第一行就移走该行；probe 在 15 秒后才跑 → 已送达必然报「没送到」 | 见「待决」第 4 条：改成只答 `true`、否则 `null`，relay 不再用它判回执 | `plugin.test.mjs` 的 `probeDeliver: a confident yes when queued, never a lying "no"` 与多行正文用例 |
| F4 被丢弃的消息零提示 | 五条丢弃路径都只有日志 | 三态 emoji 回执（`Typing` → `CheckMark` / `CrossMark`）+ 拒绝类一句原因，`lib/receipt.js` 纯函数决定，`relay.ack()` 执行；**回执永不阻塞、永不抛出** | `receipt.test.mjs` 十条矩阵 + `relay.test.mjs` 的四条回执用例 |
| F5 `deliver-accepted` 会撒谎 | `relay.mjs` 把宿主 `deliver` 的返回值丢了，`{ok:false}` 是**正常返回**不是抛错 | 接住返回值：`ok !== true` → `deliver-rejected` + 群里一句「投递失败：<code>」+ `CrossMark` | `relay.test.mjs` 的 `a host-side {ok:false} is a rejection` |

**回执的判据边界（写死在这里，别改回去）**：
- `CheckMark` **只**由「宿主确认收下」触发（`deliver` 返回 `ok:true`）；
- `CrossMark` **只**由「确认失败」触发（宿主 `ok:false`、或群未绑定/会话已关闭/内容为空这类确定性拒绝）；
- **任何「问不到」的情形都不挂任何标记**（15 秒 IPC 超时 → 把 `Typing` 取下来，留白，不写「没送进去」）；
- 陌生人在**群里**回一句「发送者不在白名单」，在**私聊**保持完全静默（不能让人探出桥存在）；
- 平台重推（`dup-dropped`）与过期事件（`stale-event-dropped`）**不给回执**，否则重试风暴会变成表情风暴。

**仍然是已知盲点**：回执依赖 `im.message.reaction.create/delete`（tenant token 足够，权限不用改）。真机上只验过一次「加/删各一次 code=0」（见 card-plan §0.6.1），**没有在长跑里验过频控**（官方 1000 次/分、50 次/秒）；单人使用远低于上限，但没有实测数据。

## 0.1.5 —— 回答进卡 + 卡面去噪（2026-11-26）

来源：`card-plan.md`（提案）§0.5/§3/§4/§5。两个提交：`tidyMd`/`mendEmphasis` 单独一次（先落渲染正确性），其余一次。

| 改动 | 之前的症状 | 修法 | 钉住它的测试 |
|---|---|---|---|
| 回答走 `msg_type: text` | `**粗体**`、`|表格|`、``` ``` ``` 在手机上全是原字符——因为 text 消息**不渲染 markdown**（官方 §1.4） | `sendResult` 改发 `resultCards()`：标题＝回答第一句（`gistOf` ≤40 字）、表格转 `table` 组件、卡不是 text。**硬兜底**：第一张卡失败就整段回退文本分片；后段失败只补一句「第 N 段没发出去」 | `relay.test.mjs` 四条（发卡 / 表格组件 / 兜底 / 后段失败不重复） |
| 卡内加粗不渲染 | 飞书要求加粗语法**前后有空格**，中文 `**通了**：` 紧贴汉字 → 显示裸星号 | `tidyMd()`：整行粗体→`###`、行内粗体两侧补空格、两空格缩进→四空格、`---`→`<hr>`；围栏内不动。**代价**：`**重点**，` → `**重点** ，`（公司版同样取舍） | `cards.test.mjs` 四条 tidyMd 用例 |
| 切块切断强调标记 | `splitForCards` 只记围栏；实测跨行粗体被切成 `1,1,0` 个 `**` | `mendEmphasis()`：切点落在 `**`/`__` 中间就块尾补齐、下块重开（围栏内的 `**` 算字面量） | `cards.test.mjs` 三条切块用例（修复后 `2,2,0`） |
| 卡面塞满噪音 | 「▶ 第 100 轮开始」「第 N 步」「✓ 回复 1240 字」「■ 结束：completed」+ footer「对话 X · 第 N 轮」，全是正文同字号 | 四类整行删除；footer 删；标题改 `运行中 · 3 步 · 12 秒` / `已完成 · 3 步 · 用时 12 秒`，会话名挪进 `header.subtitle`；**出错/中断原因必须上标题** | `cards.test.mjs` 三条（标题格式 / 噪音不进卡面 / 失败原因上标题） |
| 运行中卡越长越像日志 | 最多 4 个输出面板直接摊在卡上，元素数随工具数变 | 运行中只留最后 8 行、**零面板**（元素数恒定，patch 不重排）；结束时全部收进 1 个默认收起的「过程」面板 | `cards.test.mjs` 两条（折叠 / 元素数恒定） |
| 每步一次 patch | `step/start` 每次都触发一次 `card/update` | 返回 `null`：一步不产生可见变化就不花 patch 预算（一轮 patch 次数约减半） | `cards.test.mjs` 的 `a step on its own wakes nobody`（30 步+30 工具 → 30 次更新，非 60） |
| 配色过重 | 运行中 `blue` 是深色实底，比"在跑"这个语义重 | `running: blue → wathet`（浅蓝）；灰字加 `text_size: 'notation'`（12px 辅助字号）；结束卡保持绿色 | `cards.test.mjs` 的 `every state maps to its own template`、`grey small text uses the notation size` |

验证：`npm test`（8 个文件）→ **141 tests, 141 pass, exit 0**；`node test/smoke.mjs` → **19/19, exit 0**；`node scripts/compat-check.mjs` → **70 PASS / 0 FAIL / 0 STALE**。

**待真机确认（本地无法自证）**：
- `text_size: 'notation'` 与折叠面板默认收起：只过了单测。若发卡报 `230099`，删 `subtle()` 里的 `text_size` 即回滚。
- 回答卡的观感（标题取第一句是否够贴切、表格组件在手机上的宽度、多段回答的 `（1/2）` 后缀）。
- 时长文案（`12 秒` / `1 分 5 秒`）在真机上的位置——它在标题里，实际是给"这轮跑了多久"一个数。

## 0.1.6 —— 附件线路、合并转发、dead 状态、回执表情（2026-11-26）

来源：`decisions.md` §执行清单（E1 / E2 / E5-1 / E6-0）+ 真机上撞到的两条。

| 项 | 根因 | 修法 | 钉住它的测试 |
|---|---|---|---|
| 附件超限只会说「没发」 | 30 MiB 硬上限 + 一句拒绝就断 | 保留 30 MiB（飞书硬限制，**不做配置**），话术改成「要我切成 N 段（每段 ≤20 MB）再发吗？」；切不切由用户回一句决定 | `relay.test.mjs` 的 `a 33 MB file is offered as two pieces instead of just refused`（33 MB 稀疏文件） |
| 合并转发只剩 `[merge_forward]` | `normalizeInbound` 的兜底把类型名丢给模型 | `merge_forward` 单独一支，回一句「读不到里面的内容，请逐条转发或复制文字」。**不做展开**（要 `im:message.group_msg` 权限，子消息附件永远读不到 234043） | `feishu.test.mjs` 的 `a merged-forward message says what it is`（只断言前缀） |
| `dead` 从不出现 | `DEAD` 常量与 `setState` 都在，生产代码从不调用 → 移出机器人后仍在往死群发卡 | 新增宿主通道方法 `markChatDead`；relay 的**发送失败 catch（`sendFileToChat` / 结果卡 / 结果文本 / 结果文件 / `sendNotice` / `flushPatch`）** 与 `/bind` 的 `chat-gone` 分支各接一行，**只在飞书确认「群没了」的码上**标（限流/抖动不标）；只标带 `sessionId` 的调用点（不带的是可接受降级） | `relay.test.mjs` 三条（gone 码 → 标；限流 → 不标；无 sessionId → 不标）+ `plugin.test.mjs` 的 `markChatDead closes the row and persists it` |
| 群里的图片下载必然失败 | relay 向宿主请求 `downloadResource`，而宿主 `handlers()` 里从来没有这个方法 → NDJSON 回 `unsupported-method`，被写成「可能缺 im:resource 权限」 | **下载改由桥自己的飞书客户端做**（`relay.downloadAttachment` → `feishu.downloadResource` → 落盘到 `files().inbox`）。错误文案去掉权限猜测，只报真实原因 | `relay.test.mjs` 两条（图片进 inbox 且**不再请求宿主方法**；失败文案不含 `unsupported-method` / `im:resource`） |
| 「收到」的表情不好看 | `OnIt` 是戴眼镜的怪表情 | 换成 **`Typing`**（语义就是「正在处理」，不是人脸）。**真凭据实测**：`Typing` create/delete 均 `code=0`，`Eyes` 回 `231001`，`OK` 可用（记为备选） | `receipt.test.mjs` 的白名单用例 + `feishu.test.mjs` 的拼写拒绝用例 |

**为什么附件那条只有图片出问题、文件没事**：文件走的是**出站**（`present` → `file/send` → `relay.sendFileToChat` → `feishu.sendFile`），全程只在桥这一侧；而**入站**图片/文件走的是 relay→宿主的 IPC 请求，那条线上宿主少了方法。方向写反了，不是权限问题。

**`im:resource` 的实测结论**：用租户 token 打两个故意写错的资源地址——`GET /im/v1/messages/:id/resources/no_such_key` 回 `234003 File not in msg.`、`GET /im/v1/images/no_such_image_key` 回 `234001 Invalid request param.`。**都是参数校验错，不是权限错**（权限不足会是 99991672 一类），所以 scope 在，旧文案「可能缺 im:resource 权限」是误导，已删。

## 0.1.8 —— 收图真的能落盘了 + `/rename` 改群名（2026-11-26）

### 收图：流被当成 Buffer 写盘

真机第二次报错：`The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received an instance of IncomingMessage`。

- **根因**：`feishu.downloadResource` 里 `const buffer = await response.getReadableStream()` —— SDK 的 `getReadableStream()` 给的是 **HTTP 响应对象**（`IncomingMessage`），名字里带 "Stream" 但不是字节；上一版把它当 Buffer 直接 `writeFileSync`。
- **修法**：新增 `resourceBuffer()`（`bridge/feishu.mjs`），接受 Buffer / TypedArray / ArrayBuffer / 带 `arrayBuffer()`/`buffer()` 的对象 / 可读流（`for await` 逐块收），统一成**一个** Buffer；**先抽干再落盘**，所以中途断流不会在 `inbox` 里留半个文件。`content-length` 与实际字节数不一致时记 `resource-length-mismatch`。
- **一个自己踩的坑（测试抓到）**：`result.buffer` 想当"payload 字段"，但 Buffer/TypedArray 自带 `.buffer`（它的底层 ArrayBuffer）——先读它会拿到整个 8 KB 池而不是内容。现在**先判字节类型再看字段**。
- **为什么不用 SDK 自带的 `r.writeFile(path)`**：它确实存在（`types/index.d.ts` 里有），但用它就等于生产走一条单测验不到的路——0.1.6 那个 bug 正是"只在真机上走的那条路"没被覆盖。这里保持**一条路径**：我们自己抽干。
- **mock 也改成返回流**（两段 chunk + `headers`），所以这条路径现在有单测；入站**文件/视频**与图片走同一个 `downloadAttachment`，一处修好全覆盖。
- 测试：`a stream response is drained into a buffer before it is written`、`a stream that breaks halfway leaves no file behind`、`a broken download reads as a failure with a reason in the chat`、`an inbound file takes the same drain path as an image`、`resourceBuffer: every shape…`、`a content-length that disagrees…`、两条客户端 `download` 用例。

### `/rename` 真改群名

- **权限实测**（只读 config、没打印 secret）：`GET /im/v1/chats/oc_5cf4e20a…` → `code=0 name="DSH · 统筹"`；`PUT` 同一个名字 → **`code=0`**；再 `GET` 名字没变。**现有 `im:chat` 就够，不用申请 `im:chat:update`**。
- 行为：名字先 `.trim().slice(0, 60)`（飞书建议 ≤60）；**先写映射**（`renameBinding`，失败就停，不碰群名），再 `PUT` 群名；成功/失败分别回一句人话，失败按 `232002`/`232016`（不是管理员）、`230027`（缺 scope，开完要发版）、其它（带错误码）分流。
- 文案：`/rename` 用法串与 `/help` 表里那句自相矛盾的"只改映射显示名"已改成"改飞书群名与映射显示名"。
- 卡片跟名：`renameBinding` 顺带把该会话 `CardModel` 的 `sessionName` 写掉（`snapshot()` 每次渲染都读它）。**已发出的那张卡不会立刻变**，要等下一轮第一个事件 patch——这句写进了 README。
- 测试：`relay.test.mjs` 六条（双改、非管理员、缺 scope、其它码、映射失败不碰群名、70 字截到 60）+ `feishu.test.mjs` 两条（real 只传 name、mock 改名与 232006）+ `plugin.test.mjs` 一条（CardModel 跟名）。

**仍未验**：真机上「`/rename` 之后飞书群名确实变了」这一步——我是用同一对凭据对**真群**做了一次 no-op PUT 拿到 `code=0`，没有真的改用户群的名字；`232002`/`230027` 两条分支也只有单测，没有真机样本。

**发布口径**：`v0.1.7` 与 `v0.1.8` 是两个会话并行撞号，`c829fe8` 内已是 0.1.8，故 `v0.1.7` tag 已删除（本地与远端），发布口径以 `v0.1.8` 为准。

## 0.1.9 —— 落盘扩展名按内容定 + 启动问候说"已重启"（2026-11-26）

- **扩展名**：真机发现下载成功但文件名写死 `.png`，而飞书给的是 WebP（`RIFF....WEBP`），下游按扩展名判断格式的工具直接拒收。`attachmentName()` 现在按 **magic bytes → `content-type` → `.bin`** 定扩展名（magic 优先：宁可信字节，不信声明），消息自带的扩展名只作参照，不一致时记 `extension-mismatch`。入站**文件**与图片同一条路径，一处修好两处受益。测试：四种字节各一条 + 「magic 与 content-type 冲突」+ 「不一致要记日志」+ 纯函数用例若干。
- **启动问候**：`groups` 表里已有行的群，问候改成 `桥已重启 · feishu-bridge <版本> · 接的是会话「…」。接着发指令就行，/help 看命令。`，版本从 `package.json` 读（不写死）；新绑定仍是原来的语义。每群每次启动一条（`greeted` 门闩没动），`dead` 的群不发，发送失败走既有的 `sendNotice` → `noteSendFailure` 路径。测试：已绑定群 → 含「已重启」+ 版本；未绑定 → 不含；`dead` → 不发。

### 0.1.11 —— 扩展名规则收敛（0.1.9 那条的修正）

- 规则改成：**magic 认得出 → 按内容纠正；认不出 → 保留发送方原名；原名没有扩展名 → `.bin`**。`content-type` 退出命名、只留日志（它把 WebP 标成 `image/png` 那次已经证明不可靠）。
- 理由：用户的扩展名在这里**不是安全边界**（`fileguard.js` 按路径判定），把 `notes.txt` 改成 `notes.bin` 不会更安全、只会让别的工具不认；改名不是拒绝。
- `extension-mismatch` 保留并加宽（同时记 `contentType` 与 `headerAgrees`），只作记录、不影响落盘名。
- 测试：`notes.txt`（无 magic、`text/plain`）→ 仍 `.txt`；`photo.png` 实际是 JPEG → `.jpg` 且 `mismatched`；无名文件 → `.bin`；relay 侧五种组合各一条。

## 0.2.0 —— 改名 `dsh-feishu-bridge` → `dsh-feishu`（2026-11-26）

- **包名**：`package.json` `name` 改为 `dsh-feishu`，版本 `0.2.0`（改名算破坏性变更，不走 0.1.x）。`exports` / `files` / `dsh.bundle` 未动。
- **patch**：`cordis.patch.yml` 的 `name` 改成 `dsh-feishu`，**`id` 仍是 `feishu-bridge`**（改 id 会在 profile 里留一条孤儿条目）。
- **状态目录**迁移：`%LOCALAPPDATA%\cc-feishu-dsh` → `%LOCALAPPDATA%\dsh-feishu`。`lib/paths.js` 新增 `migrateState()`，在 `apply()` 最前面调用：新目录不存在且旧目录存在 → **整目录 rename**（不复制，所以不会半途停在一半，ACL 跟着对象走），记 `state-migrated {from,to}`；两个目录都在 → 不动、记 `state-migration-skipped`；`FEISHU_BRIDGE_STATE` 覆盖时完全不迁移。
- **实例锁名前缀 `cc-feishu-dsh-<digest>` 故意没改**：升级窗口里若新旧两个进程用不同锁名，会各连一条长连接、把飞书事件拆成两份。锁名属于内部标识，不该跟着包名走。
- 本机实测：真实旧目录已迁移（`migrated: true`），`groups.json` 里「统筹」那条绑定（`oc_5cf4e20a…` / `live`）在，`seen.json` 仍是 11 条，`icacls` 复核 `config.json` 只剩 `517NA\ruike:(R,W)`。
- 测试：`a legacy directory is moved once, contents and all`、`two directories are left alone rather than merged`、`an explicit FEISHU_BRIDGE_STATE never migrates anything`。

## 0.2.1 —— 审批回传（2026-11-26）

`approval/request` 仍用 `prepend` 抢答（和提问同一条路），但不再硬返回 `allowed-once`，改成问人：

- **卡片**：工具名 + 参数摘要（插件从 `tool/call` 事件按 `callId` 记住的预览）+ 理由 + 会话，按钮「允许一次」/「取消」，文字兜底 `1` / `2`。**不提供「始终允许」**，`allowed-once` 是唯一会放行的裁决。
- **超时 = 取消**：`approvalTimeoutMs`（默认 120s），到点回 `cancelled` 并让群里说一句「超时未答，已按取消处理」——沉默不等于拒绝，但也不放行。信号 abort 同样走 `cancelled`。
- **失败即关闸**：未绑定、`dead` 群、通道断开一律 `cancelled` 并记 `approval-cancelled`，不再静默放行。
- **整卡重建**：答完整张卡被 `noticeCard` 覆盖成「已允许一次」/「已取消」；超时覆盖成「超时未答，已按取消处理」。复用 `questions` 那套 `pending`/patch 机制，没有第二套状态。
- `auto_allow_approval: false` 仍表示「桥不接管，交给宿主其它 answerer」。
- 测试：插件侧 6 条（未绑定/dead/无通道 → cancelled、opt-out 交回 next、卡片载荷含工具与参数、超时 → cancelled + closed 事件），relay 侧 6 条（卡片两按钮与文案、点允许、点取消、文字 1/2、超时通知、无群可发时立即取消）。

### 0.2.2 —— 问候里的旧名字（2026-11-26）

- 0.2.0 改名漏了一处：重启问候硬编码 `feishu-bridge 0.2.1`。现在**名字和版本都从本插件 `package.json` 读**（`bridgeIdentity()`，一次读取缓存），`greetingText()` 用 `packageName` 入参，测试钉住「含 manifest 的 name 与 version，且不含字面量 `feishu-bridge`」。
- `export const name` 从 `'feishu-bridge'` 改成 `'dsh-feishu'`，与包名对齐；`cordis.patch.yml` 的 **`id: feishu-bridge` 不动**（改 id 会在 profile 里留孤儿条目）。
- 顺手把 mock 宿主的示例文案里那处 `feishu-bridge` 也改了；`lib.test.mjs` 里临时目录前缀那种测试产物名字留着（不可见、不影响任何断言）。

## 0.2.3 —— 两份文档（+ 目录改名未落地）
（2026-11-26）
- **`AGENTS.md`（本目录）**：给「替你装/改/排障的 Agent」的合同 —— 装配边界、8 条不变量、五步验证清单、误诊手册（每条都真机撞过）。
- **`NOTES-COMPETITORS.md`**：六个同类插件的调研结论，只留「为什么这么设计」与「还有哪些坑没人踩过」；已经落地到代码里的条目（审批回传、名称/版本读 manifest、重启问候、附件扩展名、粗体降级…）**不写进去**，代码里有就是有。
- **目录改名 `plugins/feishu-bridge` → `plugins/dsh-feishu` 未落地**：`git mv` 之后 `plugin_manager set_plugin` 返回 `application:"restart-required"`、`restartReason:"package-moved"` —— 在线重载不吃「包目录被移动」这件事。按既定纪律**立刻回滚目录名与 profile link**，桥随后 reload 恢复（`ready` + `announced`）。改名要等一次 DSH 重启窗口再做。

## 0.3.0 —— 投递账本 + `/compact`（2026-11-26）

- **投递账本**（`lib/deliverylog.js` + `index.js` + `relay.mjs`）：宿主 `deliver` 成交记 `delivered`、明确失败记 `failed`、IPC 超时由 relay 补记 `uncertain`；落 `delivery.json`（原子写、有界 500、同 id 覆盖）。`/delivery` 列最近 10 条，`/delivery retry <id> [--force]` 只重放文字、绝不重跑工具，`uncertain` 必须 `--force`。表情回执仍按 0.1.4 的口径（`delivered`→`CheckMark`、`failed`→`CrossMark`、`uncertain`→撤掉留白）。
- **`probeDeliver` 已删除**（连同两条测试）：账本接管了「确认」这件事，那个只会答「是」的方法没有存在理由。
- **`/compact`**：`index.js` 新增 `runHostCommand()` → `ctx.commands.execute(agent, '/compact', [], signal)`（`resolveAgent` 拿绑定会话的 agent，和 deliver/steer 同一条路）。relay 把结果翻成人话：`Compacted 37 history items (~12000 tokens).` →「压完了，收掉 37 条历史（约 12k tokens）」；`undefined` →「这台 DSH 没有 /compact」；六个 `ManualCompactionError` 码各自一句；**`busy` 是常态不是错误**（「正忙，等它停下来再压」），不重试不排队。已加进 `COMMANDS` 白名单与 `/help`。
- **Linux 前置**：实例锁在非 Windows 走 unix socket（带 stale 探测），`lib/paths.js` 在非 Windows 用 `XDG_STATE_HOME` / `~/.local/state`。CI workflow 还没建（统筹裁定后补）。

### CI 主动放弃（2026-11-26，用户裁定）

`0.3.1` 时曾把 `.github/workflows/ci.yml` 写好（两 job、node 24、九份单测 + smoke + compat，compat 在 `cannot locate app.asar` 时 skip 而不是 fail），但 **push 被 GitHub 拒了——OAuth token 缺 `workflow` scope**（`gh auth status` 只有 `gist, read:org, repo`）。

随后用户明确否掉整件事：**「不浪费人家的服务器资源，暂时只给自己用」**。所以：

- `.github/` 整个目录**已移入回收站**，仓库里没有未跟踪的 workflow 文件，token 的事也不再碰；
- **不做双平台门禁**——单人自用、主力是 Windows，两个 runner 的收益撑不起这个成本；
- **Linux/macOS 的代码路径保留**（用户说以后可能上 macOS）：实例锁的 unix socket 分支、`lib/paths.js` 的三分支都留着，它们是给「以后真在 mac 上跑服务」用的，不是给 CI 用的。

这条记在这里，是为了下一次有人问「为什么没有 CI」时不用重新考古。

## 0.4.0 —— 谁最后说话谁回答 + 敏感路径名单 + 侧栏徽标（2026-11-26）

三件事一次发：一个**真机撞出来的 bug**（用户被迫重启 DSH）、调研清单里的 ③ 与 ④。

### 一、提问只发手机 → 桌面永远空白（优先修）

**现象**：用户坐在电脑前，web 侧调 `ask_user_question`，桌面端只转圈；用户以为工具卡死，重启了 DSH。

**证据**（`bridge.log`）：`question-claimed rid=q1` → `question-opened`（卡片已发到飞书）→ 1 分 59 秒后 `question-handed-back rid=q1`（重启 dispose → 通道 down → `next()`）。`pending.json.bak.1` 里有 q1 的完整内容，说明 claim 本身是成功的。

**根因**：`index.js` 的 `onUserQuestion` 用 `prepend` 抢下 `user-questions/request` 后**只发给飞书**，桌面端永远拿不到。这不是超时，是**单边独占**，所以「桌面像卡死」是必然而不是偶发。

**修法（统筹定案，照做）**：**谁最后说话，谁回答问题。**

- `index.js` 新增 `origins`（`sessionId → {origin, at}`，**只在内存里**）：`deliver()`/`steer()` 成交记 `feishu`；`session/event` 的 `user/message` 事件按文本认来源——带 `[飞书群消息 …]` 前缀（`deliver` 加的，用户伪造不了）算 `feishu`，其余算 `desktop`；`/steer` 没有发送者所以没有前缀，靠 `injected` 记住那一行文本。
- `onUserQuestion` 增加前置判断：**来源不是 feishu / 距上次飞书输入超过 10 分钟 / 没有记录（刚重启）→ `return next()`**，让桌面自己弹。`config.auto_answer_user_questions === false` 这个总开关语义不变。
- 新日志 **`question-deferred-to-desktop`**（`sessionId` + `reason` = `desktop` / `stale` / `no-record` + `ageSeconds`）——以后判断「为什么到/没到手机」只看这一行。
- **明确不做**「等 N 秒没人答就交给桌面」：那会让桌面和手机同时能答同一个问题，比现在更糟；问题发出去就必须有唯一归属。
- 测试 5 条：桌面来源 → `next()` 且没有 `question/request`；**无记录**（重启后）→ 不抢；5 分钟前来自飞书 → 抢并答回；30 分钟前 → 不抢；来源由消息文本判定（前缀 / 普通文本 / 非 user 事件不改变）。

**没做到的**：真机上「用户在桌面打字 → 提问不再跑飞书」这一步我没法自证——需要一次真实的桌面提问。桌面来源的识别靠 `user/message` 事件，这个事件的存在与载荷在宿主源码里核实过（`SessionEventMap['user/message']: UserMessage`），但**没有真机样本**。

### 二、③ 敏感路径名单（`lib/fileguard.js`）

名单抄、机制不抄（调研结论）：我们本来就是**根级 `isInside`**，比「任一段命中即拒」准。

- `DEFAULT_DENIED_NAMES` 从 6 个扩到 **17 个**：`.ssh .gnupg .aws .azure .kube .gcloud .docker .password-store .terraform.d .config .claude .dsh` + 单文件 `.netrc .npmrc .credentials .git-credentials .pgpass`（被拒的条目匹配自身，所以文件也能进这张表）。
- 新增 `DEFAULT_DENIED_FILE_NAMES` + `isDeniedFileName()`：**文件名精确匹配** `id_rsa id_ed25519 id_ecdsa id_dsa .env .npmrc .netrc .credentials shadow passwd`，**工作区里也拒**。理由：工作区里叫 `id_rsa` 的文件没有正当用途，而它一进聊天就收不回来。
- 新拒绝原因 `denied-name` + 一句人话（「这个文件名是凭据类文件（…），我没发。」）。
- 已知误伤（有意接受）：工作区里真有一个叫 `passwd`/`shadow` 的文件会被拒。反过来「任一目录段命中即拒」会连 `passwd/` 目录下的正常文件一起拒，所以还是选了文件名级。
- 测试 4 组：17 个根目录逐个被拒（含放在工作区里的情形）、10 个敏感文件名在工作区里被拒、`id_rsa.example` / `notes-passwd.md` / `.env.local` / `shadow-box.png` **不误伤**、`passwd/` 目录下的普通文件放行、大小写（`.ENV`）一致拒。

### 三、④ 侧栏徽标（`client.js` + `index.js` 的 `/dsh-feishu/bound`）

目的：`/list` 只给文字，给不出「哪条会话在手机上」。给**每个能被飞书群触达的会话**在侧栏行尾挂一个青色 `IM` 徽标。

- **宿主半边**：`index.js` 用 `ctx.get('webServer').register({ kind: 'exact', path: '/dsh-feishu/bound', resource })` 注册一条只读路由；resource **先调 `connection.requestRejection({ headers })`**——DSH 的具名路由先应答、后检查，不自鉴权就是任何网页都能读到的 session id 泄露面。拒绝时 `new Response(null, { status })`（无 body），成功时 `application/json` + `cache-control: no-store` + `nosniff`。
- **不进 `inject` 列表**：`inject` 是整插件的闸门，一个徽标不该让整个桥在无 web carrier 的部署里不加载。没有 `webServer` 时记一行 `indicator-route-skipped`，桥照常送消息。
- **客户端半边**：新增 `client.js`（`window.__ModuleLoader__.load` 格式，`dsh.client = { platform:'web', immediately:true, inject:['@deepseek-ai/dsh-client-ui-workspace'] }`），`ctx.slots.inject('sidebar.session.row.trailing', …)` 注册 `id: 'dsh-feishu-bound'`、`order: 100`，组件是**不可点**的 `span`（`pointerEvents:'none'`），只在该行的 `sessionId` 命中绑定表时才画。
- **一个共享轮询**（5 秒；`document.hidden` 时 60 秒一次；失败退避到 60 秒封顶），不是每行一个定时器；**失败保留上一次结果**（一次掉线不该让所有徽标闪一下又消失）；`useSyncExternalStore` 只在 id 集合真变时才通知，避免每 5 秒重渲染整个侧栏。
- **偏离原方案一处**：原案是「relay 落盘 `{activeSessionId}`，宿主读文件」。改成了**宿主直接读自己的内存表**——同一个进程里 `groups` 就是唯一真相，落盘只会多一个会和表不一致的文件。仍是「宿主自鉴权路由 + 官方 slot + 不可交互 span」，没有多出来的权限。要回退成文件版是三行的事。
- **payload 也比原案宽一点**：`{ v:1, activeSessionId, boundSessionIds, at }`。`activeSessionId` 按原案在（最近使用的那条），但一个群一条会话，这个桥**能绑多条**，只照一个 id 画会让另外几条该亮的行不亮。

**没做到的**：`client.js` 属于**浏览器构建产物**，DSH 的 boot manifest 只在启动时收集一次，所以**徽标要等一次 DSH 重启才会出现**；本轮只能保证 `compat-check` 对 slot 与两个 API 的断言、单测、以及路由本身。

**路由的「验到哪一步」**（写清楚，别让下一个人以为验到底了）：`set_plugin` 开关后 `bridge.log` 有 `indicator-route-registered path:"/dsh-feishu/bound"`，`announced chats:1 version:"0.4.0"`，`ready credential:"verified"`——即 `register()` 没抛、插件在跑。**未鉴权的 `curl` 拿不到证据**：这里所有路径（`/`、随便一个不存在的路径、这条路由）都回同一个 `403 + cache-control: no-store`，因为未鉴权的请求在**路由之前**就被 Connection 统一拒了，所以状态码分不出「我的路由说的」和「SPA fallback 说的」。为此路由在**成功与拒绝两种响应上都加了 `x-dsh-feishu-route: bound`**；实测裸 curl 里**没有**这个头 = 它确实停在 Connection 那一层，没有被我的 handler 应答（这是预期行为，不是故障）。**要真正验到「带凭据能拿到 `{"v":1,…}`」需要用浏览器打开那个路径**，这一步我没做。

### 四、macOS 路径

`lib/paths.js` 改成三分支：Windows → `%LOCALAPPDATA%`；macOS（`process.platform === 'darwin'`）→ `~/Library/Application Support/dsh-feishu`；其余 → `$XDG_STATE_HOME` 或 `~/.local/state`。**macOS 不认 XDG**，所以那一支不读它。
为了能在非 Mac 上测这支，判断抽成纯函数 `stateBaseFor(platform, env)`（`process.platform` 打不了桩，参数可以），`localAppData` 退化成一行调用。

### 五、门禁

单测 **249/249**（十份文件）、冒烟 **19/19**、`node scripts/compat-check.mjs` **73 PASS / 0 FAIL / 0 STALE**（新增 A71 `webServer.register` + `WebResource`、A72 `connection.requestRejection` + `ConnectionRequestRejection`、A73 `sidebar.session.row.trailing` 席位与 `sessionId` 座位）。

**发布口径**：`package.json` 0.4.0，tag `dsh-feishu/v0.4.0`。0.4.0 是本会话的版本号；另一个会话在 `NOTES-COMPETITORS.md` 上还有未提交的改动，**没有一起提交**。
