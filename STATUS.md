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
| 附件大小上限 | sendFileToChat 里先 statSync 再比 30 MB，超了报实际大小 | 代码审阅（mock 未造 30 MB 样本） |

## 待决（我自己拿不准，不阻塞的部分已继续）

1. **附件上传/下载的大小校验**：手册给了图片 10 MB / 文件 30 MB / 下载 100 MB，但 DSH 侧「超限时该回一句什么人话」没定。倾向：先按手册如实拒绝并报出实际大小（「这个文件 45 MB，超过飞书 30 MB 上限」），不做自动压缩。
2. **合并转发（`im.v1.message.get` 取 children）**：按统筹裁决做保守实现 + 降级，但**未实测**，也没在 mock 里造样本。倾向：等真环境联调时补，代码先留 TODO 不做假实现。
3. **`ctx.on(event, listener, prepend)` 第三参**：源码与 README 都表明 `prepend: true` 存在，但本插件没有真机验证过「桌面浏览器开着时问题只出现在飞书」。`listen()` 里做了三失败回两参并写日志。倾向：真环境第一件事就是验这条。
4. **`probeDeliver` 的判据**：目前查 `agent.inbox.nextTurn/nextStep` 的 JSON 里是否含该文本。若宿主改了 inbox 形状会静默失效（返回 present:false → 误报「没送进去」）。倾向：真环境跑一次「故意让 IPC 超时」的实验确认。
5. **群名与飞书群改名**：`/rename` 只改映射里的显示名，不改飞书群名（要 `im:chat:update` 权限）。倾向：一期不申请该权限。

## 已知未做（清单 A 里还没落地的）

- 附件双向：收已实现（图片/文件/视频/动图 + 音频固定拒绝），**发文件（`sendFile`）只实现了客户端方法，没有 `/send` 命令**；
- 模型/上下文卡（`/status` 只有连接态与用量，没有模型名与上下文百分比）；
- 合并转发展开；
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