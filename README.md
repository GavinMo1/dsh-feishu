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

状态目录：`%LOCALAPPDATA%\cc-feishu-dsh\`

```powershell
$dir = "$env:LOCALAPPDATA\cc-feishu-dsh"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
wsl -d Debian -u root -- cat /root/.claude/channels/feishu/config.json > "$dir\config.json"
icacls "$dir\config.json" /inheritance:r /grant:r "$env:USERNAME:(R,W)"
```

`config.json` 字段：`app_id`、`app_secret`、`allowed_open_ids`、`owner_open_id`、`default_workspace`、`card_patch_min_interval_ms`（默认 3000）、`quota_warn`、`seen_max`（默认 2000）、`auto_answer_user_questions`、`auto_allow_approval`。

> **凭据有两份**（Windows 侧 `%LOCALAPPDATA%\cc-feishu-dsh\config.json`、WSL 侧 `/root/.claude/channels/feishu/config.json`）。在飞书开放平台重置 `app_secret` 后，**两边都要改**：Windows 侧改完重启 DSH；WSL 侧改完 `systemctl --user restart feishu-relay.service`。只改一边 = 另一边静默连不上。

> **`ready` 之前先验凭据**（0.1.3 起）：长连接握手本身**不校验** `app_id`/`app_secret`——飞书对伪造的 app_id 一样完成握手，所以旧版本会对着无效凭据宣布 `ready`，直到第一条消息才暴露。现在宣告 `ready` 前先用 `tenant_access_token/internal` 探一次：被飞书拒绝 → `fatal credential-invalid` + 退出码 3（不可重试，凭据错了重启没用）；只是探不通（网络/DNS）→ `credential-unreachable` + 退出码 1（可重试，走插件退避）。

> **群还在不在是三态**（0.1.3 起）：只认 `232006`/`232011`/`99992356` 与 `chat_status === 'dissolved'` 为「群没了」；限流、权限、网络抖动一律返回「未知」——不解绑、不重建群，只发一条说明。

> **回执挂在你自己那条消息上**（0.1.4 起）：桥收到 → `OnIt`（马上办）；确认投进会话 → `CheckMark`；确认失败或被拒 → `CrossMark` + 一句原因。**问不到结果时不挂任何标记**（把 `OnIt` 取下来留白），绝不猜一个「没送进去」让你重发。平台重推与过期事件不给回执，免得重试风暴变成表情风暴。陌生人在群里会收到一句「发送者不在白名单」，私聊则完全静默。

## 用

私聊机器人：

```
/bind 统筹       把一个会话绑到一个新群（已存在就复用）
/new <标题>      新建会话 + 群
/list            列会话与绑定
/unbind          解除本群绑定（群不删）
```

群里：直接发文字就是下指令；丢图片/文件/视频进群就是给材料；`/stop` 停当前回合；`/steer <一句话>` 插进当前回合的下一步；`/status` 看连接态与用量；`/help` 看全表。

模型要你选的时候，群里出卡片：单选直接点按钮，多选勾选后点「提交」。也可以回文字：`1.1`、`1.1+1.3`、`#1 自由回答`。

## 边界（有意为之）

- **不做权限审批**。默认 `danger-full-access` 下审批根本不会发生；`approval/request` 上挂的自动放行是**防挂死**，不是放权，每次都会在群里留一行痕迹。
- **语音不做**。收到语音回一句固定话术，不假装听懂了。
- **不代敲命令、不读屏、不模拟按键**。DSH 有结构化事件，这些都不需要。
- **群永不自动解散**。会话结束后群留在那里，用 `/rebind` 接着用或自己删。

## 测试

```powershell
npm test                    # 68 个单测：状态文件、去重、路由、卡片、限流、插件
node test/smoke.mjs         # 19 项端到端：假宿主 + 假飞书，走真实 NDJSON
```

`--feishu=mock` 的启动日志里会有醒目的 `MOCK-MODE`；**不传 flag 一定是真飞书**，有测试盯着这条。

两个假对手（`bridge/host.mock.mjs`、`bridge/feishu.mjs` 的 mock）只在测试里用，不进生产路径。

## 排障

日志：`%LOCALAPPDATA%\cc-feishu-dsh\bridge.log`（NDJSON，一行一件事）。

| 症状 | 先看 |
|---|---|
| 消息时有时无 | 长连接被别人抢了。跑切换 SOP：`D:\project\cc-feishu-channels\docs\SWITCH-SOP.md` |
| 发不出消息、日志有 `auth-failed` | `app_secret` 可能被重置，两侧都要改 |
| 卡片不更新 | 单群 5 QPS 被占满，看 `usage` |
| 群里出现「这条没送进去」 | IPC 超时且核对未落地，重发一次 |
