# feishu-bridge —— 在飞书里指挥 DSH

手机上的飞书群就是 DSH 会话的聊天窗口：发一句话它就干活，进度在同一张卡上原地刷新，需要你选的时候卡片上出按钮，结果直接回群。

电脑开着就行。不开端口、不要公网 IP、不要第三方云。

## 怎么分工

```
飞书长连接 ──> relay.mjs（子进程）──NDJSON over stdio──> index.js（Host 插件）──ctx.*──> DSH 会话
                    ↑                                          ↑
              唯一连飞书、唯一持 app_secret                唯一持 ctx、唯一能投递/订阅/应答
```

外发进程**拿不到 `ctx`，也不需要**；插件**不碰飞书**。两者只走 stdio 上的 NDJSON，所以不开端口、不发 token、不走 `/connect`。

## 装

见仓库根的 `README.md`（`link:` 安装 + 重载）。本插件依赖 `@larksuiteoapi/node-sdk`：

```powershell
cd plugins/feishu-bridge
npm i @larksuiteoapi/node-sdk
```

## 配

状态目录：Windows `%LOCALAPPDATA%\dsh-feishu\`；macOS `~/Library/Application Support/dsh-feishu/`；其它平台 `$XDG_STATE_HOME` 或 `~/.local/state` 下的 `dsh-feishu/`（0.4.0 起三支分开，macOS 不读 XDG）。`FEISHU_BRIDGE_STATE` 可以覆盖到任意位置。

> **0.2.0 改名时自动迁移**：插件从 `dsh-feishu-bridge` 改名为 `dsh-feishu`，状态目录也从 `cc-feishu-dsh` 改成 `dsh-feishu`。首次启动时若新目录不存在、旧目录存在，就**整目录移动**过去（含 `config.json` / `groups.json` / `seen.json` / `cards.json`，ACL 跟着对象走，`config.json` 仍然只有本账号可读），并记一条 `state-migrated`；**两个目录都存在时不动**（不合并、不覆盖），记一条 `state-migration-skipped`。`FEISHU_BRIDGE_STATE` / `FEISHU_BRIDGE_CONFIG` 覆盖照旧生效，设了就完全不迁移。

```powershell
$dir = "$env:LOCALAPPDATA\dsh-feishu"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
wsl -d Debian -u root -- cat /root/.claude/channels/feishu/config.json > "$dir\config.json"
icacls "$dir\config.json" /inheritance:r /grant:r "$env:USERNAME:(R,W)"
```

`config.json` 字段：`app_id`、`app_secret`、`allowed_open_ids`、`owner_open_id`、`default_workspace`、`card_patch_min_interval_ms`（默认 3000）、`quota_warn`、`seen_max`（默认 2000）、`auto_answer_user_questions`、`auto_allow_approval`。

> **凭据有两份**（Windows 侧 `%LOCALAPPDATA%\dsh-feishu\config.json`、WSL 侧 `/root/.claude/channels/feishu/config.json`）。在飞书开放平台重置 `app_secret` 后，**两边都要改**：Windows 侧改完重启 DSH；WSL 侧改完 `systemctl --user restart feishu-relay.service`。只改一边 = 另一边静默连不上。

> **`ready` 之前先验凭据**（0.1.3 起）：长连接握手本身**不校验** `app_id`/`app_secret`——飞书对伪造的 app_id 一样完成握手，所以旧版本会对着无效凭据宣布 `ready`，直到第一条消息才暴露。现在宣告 `ready` 前先用 `tenant_access_token/internal` 探一次：被飞书拒绝 → `fatal credential-invalid` + 退出码 3（不可重试，凭据错了重启没用）；只是探不通（网络/DNS）→ `credential-unreachable` + 退出码 1（可重试，走插件退避）。

> **群还在不在是三态**（0.1.3 起）：只认 `232006`/`232011`/`99992356` 与 `chat_status === 'dissolved'` 为「群没了」；限流、权限、网络抖动一律返回「未知」——不解绑、不重建群，只发一条说明。

> **回执挂在你自己那条消息上**（0.1.4 起）：桥收到 → `Typing`（马上办）；确认投进会话 → `CheckMark`；确认失败或被拒 → `CrossMark` + 一句原因。**问不到结果时不挂任何标记**（把 `Typing` 取下来留白），绝不猜一个「没送进去」让你重发。平台重推与过期事件不给回执，免得重试风暴变成表情风暴。陌生人在群里会收到一句「发送者不在白名单」，私聊则完全静默。

## 用

私聊机器人：

```
/bind 统筹       把一个会话绑到一个新群（已存在就复用）
/new <标题>      新建会话 + 群
/list            列会话与绑定
/unbind          解除本群绑定（群不删）
```

群里：直接发文字就是下指令；丢图片/文件/视频进群就是给材料；`/stop` 停当前回合；`/steer <一句话>` 插进当前回合的下一步；`/rename <新名>` 同时改飞书群名与映射里的显示名（≤60 字）；`/status` 看连接态与用量；`/help` 看全表。

> **`/rename` 改两处，顺序是先映射后群名**（0.1.8 起）：映射里的显示名先写（卡片、提示、路由都用它），写成功后再 `PUT /im/v1/chats/:id` 改飞书群名；群名没改成会把原因说清（`232002`/`232016` = 机器人不是群管理员，`230027` = 应用缺 `im:chat:update`，后台开完还要发版才生效，其它码照原样报），映射名不回退。**已经发出去的那张卡不会立刻改名**——它在下一轮第一个 `session/event` 触发 patch 时才带新名字。

> **入站附件（图片/文件/视频）走桥自己的飞书客户端**（0.1.8 起）：响应是**流**，落盘前先抽干成一个 Buffer 再写，写一半断掉不会在 `inbox` 里留半个文件；`content-length` 与实际字节数不一致会记 `resource-length-mismatch`。

模型要你选的时候，群里出卡片：单选直接点按钮，多选勾选后点「提交」。也可以回文字：`1.1`、`1.1+1.3`、`#1 自由回答`。

## 卡片长什么样（0.1.5 起）

一轮一张进度卡 + 一条回答卡，各管一件事：

| 卡 | 头部 | 正文 |
|---|---|---|
| 进度·运行中 | 浅蓝 `wathet`，`运行中 · 3 步 · 12 秒`；副标题 `统筹 · 11:27 开始` | 最近 8 条工具行（一个 markdown 元素）。**不显示工具输出** |
| 进度·结束 | 绿 `已完成 · 3 步 · 用时 12 秒`；红 `出错 · error:xxx · 12 秒`；灰 `已中断 · aborted:…` | 一个**默认收起**的「过程 · 3 步 · 用时 12 秒」面板：工具行 + 输出 + 字数 + 轮次 |
| 回答 | 绿色，标题＝回答第一句（≤20 字、剥掉 markdown；**短回答不给标题**，没有有意义的短句时退成 `已完成 · 会话名`） | 回答本体，markdown **真的会渲染**（表格转 `table` 组件、代码块保留、粗体只在配对外侧补空格；**粗体包行内代码降级成代码本身**——飞书渲染不了这种嵌套） |

**卡面只回答一个问题：「它现在在干什么」。** 轮次、步号、字数、结束原因都不在卡面上（出错/中断的原因进标题），要查全量过程就展开那个面板。回答单独发一张卡，是因为 `msg_type: text` **不渲染 markdown**（`**粗体**`、`|表格|`、``` ``` ``` 全是原字符），而回答恰恰是唯一真要被读的东西；标题取第一句，是为了手机的通知和会话列表能一眼看到结论。

回答发卡失败会**退回原来的纯文本分片**（日志 `result-card-failed`），一个字都不会丢；多段回答里只有后段失败时，群里只补一句「第 N 段没发出去」，不重复已经发出去的部分。超过 150 KB 仍走 `.md` 文件 + 预览的老路。

## 边界（有意为之）

- **不做权限审批**。默认 `danger-full-access` 下审批根本不会发生；`approval/request` 上挂的自动放行是**防挂死**，不是放权，每次都会在群里留一行痕迹。
- **语音不做**。收到语音回一句固定话术，不假装听懂了。
- **不代敲命令、不读屏、不模拟按键**。DSH 有结构化事件，这些都不需要。
- **群永不自动解散**。会话结束后群留在那里，用 `/rebind` 接着用或自己删。
- **卡片排版待真机确认（0.1.5）**：`text_size: 'notation'`（灰字小字，官方 12px 辅助字号）与折叠面板的默认收起状态只过了单测，没在真飞书上看过。万一卡片发送报 `230099`，把 `lib/cards.js` 的 `subtle()` 里 `text_size` 这一个字段删掉即可回滚，其余排版不受影响。运行中的卡不再显示工具输出（要看就等结束展开「过程」面板）也是有意的取舍。

## 测试

```powershell
npm test                    # 249 个单测：状态文件、去重、路由、卡片、回执、限流、投递账本、文件门、插件、指示灯
node test/smoke.mjs         # 19 项端到端：假宿主 + 假飞书，走真实 NDJSON
```

`--feishu=mock` 的启动日志里会有醒目的 `MOCK-MODE`；**不传 flag 一定是真飞书**，有测试盯着这条。

两个假对手（`bridge/host.mock.mjs`、`bridge/feishu.mjs` 的 mock）只在测试里用，不进生产路径。

## 排障

日志：`%LOCALAPPDATA%\dsh-feishu\bridge.log`（NDJSON，一行一件事）。

| 症状 | 先看 |
|---|---|
| 消息时有时无 | 长连接被别人抢了。跑切换 SOP：`D:\project\cc-feishu-channels\docs\SWITCH-SOP.md` |
| 发不出消息、日志有 `auth-failed` | `app_secret` 可能被重置，两侧都要改 |
| 卡片不更新 | 单群 5 QPS 被占满，看 `usage` |
| 群里出现「这条没送进去」 | IPC 超时且核对未落地，重发一次 |

> **落盘扩展名按内容定**（0.1.9 起，0.1.11 收敛）：看文件头 magic bytes（PNG/JPEG/GIF/WebP/PDF/ZIP）——认得出就按内容纠正（手机拍的 WebP 常被叫 `.png`，下游按扩展名判断格式的工具会拒收）；**认不出就保留发送方给的原名**（`notes.txt` 仍是 `.txt`），只有原名根本没有扩展名才补 `.bin`。`content-type` 只记日志、不参与命名（飞书把 WebP 标成 `image/png` 就是它不可靠的证据），名字与内容不一致时记一条 `extension-mismatch`。扩展名在这里**不是安全边界**——能不能发出去由 `fileguard.js` 按路径判定。

> **启动问候会说"已重启"并带版本**（0.1.9 起）：群在 `groups` 表里已有行 → `桥已重启 · feishu-bridge <版本> · 接的是会话「…」。接着发指令就行`；新绑定走的是另一句。每群每次启动只发一条，`dead` 的群不发。

> **审批要你点头**（0.2.1 起）：agent 申请权限时，群里出一张卡 —— 工具名 + 参数摘要 + 理由，两个按钮「允许一次」/「取消」（也可以回文字 `1` / `2`）。**只有「允许一次」会放行**，桥永远不发「始终允许」：一次点击不该变成永久授权。**超时按取消处理，不是拒绝**——沉默等于这件事没发生，群里会明说「超时未答，已按取消处理」。群没绑定、群标记为 `dead`、通道断了，一律按取消（宁可让 agent 停下，也不会静默放行）。

> **投递账本**（0.3.0 起）：每条进群的消息都记一行 `delivered / failed / uncertain`，落在 `<状态目录>\delivery.json`（有界 500 条）。`uncertain` 是**承认确认不了**，它**不会被自动重试**——重试一条可能已经送达的消息等于让同一件事跑两遍。`/delivery` 看最近 10 条；`/delivery retry <id>` 只重发**文字**、不重跑工具；`uncertain` 的条目要加 `--force`。

> **`/compact` 走宿主命令**（0.3.0 起）：群里发 `/compact`，桥会把**绑定会话的 agent** 交给宿主的命令注册表（`ctx.commands.execute`）去压，而不是把 `/compact` 当提示词投进去——投进去只会变成一句用户消息。这台 DSH 没有该命令、会话正忙、以及宿主的六个失败码，各自翻成一句人话。**不接受参数**（宿主版本也不接受）。

> **谁最后说话，谁回答问题**（0.4.0 起）：模型的提问只在「这个会话最近一次输入来自飞书、且在 10 分钟内」时才发到群里；你正在电脑前打字，问题就留在桌面弹。来源只记在内存里，重启后算「未知」，未知也留给桌面——**宁可桌面弹，也不要没人能答**。没有「等 N 秒没人答就交给桌面」的兜底：一个问题只能有一个归属。判断依据是日志里那行 `question-deferred-to-desktop`（带 `reason` 与距上次飞书输入的秒数）。

> **侧栏会告诉你哪条会话在手机上**（0.4.0 起）：能被飞书群触达的会话，在侧栏行尾有一个青色 `IM` 徽标（不可点，纯提示）。它读的是宿主自己的一条只读路由 `/dsh-feishu/bound`，**这条路由自己鉴权**（`connection.requestRejection`）——DSH 的具名路由先应答、后检查，不自鉴权的插件路由等于任何网页都能读到你的 session id。没登录的请求得到 403 且**没有响应体**。侧栏的行尾席位在鼠标悬停/键盘聚焦时会隐藏（宿主行为），所以悬停时看不到徽标是正常的。
>
> **徽标要一次 DSH 重启才出现**：客户端半边（`client.js`）属于浏览器产物，宿主的 boot manifest 只在启动时收集一次。

> **能发出去的本地文件更少了**（0.4.0 起）：除工作区/会话 cwd 白名单外，`~` 下 17 个凭据位置永不外发（`.ssh .gnupg .aws .azure .kube .gcloud .docker .password-store .terraform.d .config .claude .dsh` + 单文件 `.netrc .npmrc .credentials .git-credentials .pgpass`），并且**文件名精确命中** `id_rsa id_ed25519 id_ecdsa id_dsa .env .npmrc .netrc .credentials shadow passwd` 时，即使在正常工作区里也拒发。误伤面：工作区里真叫 `passwd`/`shadow` 的文件发不出去——这是有意的取舍，那种名字的文件一进聊天就收不回。
