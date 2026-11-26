#!/usr/bin/env node
// The Feishu half of the bridge: the only process that talks to Feishu.
//
// It holds no DSH authority — every session operation is a request on the NDJSON
// channel to the Host plugin, which owns `ctx`. That split is what lets the
// outbound side live outside the Host process without inventing a token.
//
// Invariants this file exists to keep:
//  * a long-connection event is acknowledged fast; the dedupe record is written
//    to disk before any slow work starts, so a Feishu retry cannot double-deliver
//    and a crash cannot silently swallow the user's message;
//  * the only inbound routing key is the chat id;
//  * the progress card is patched in place, never re-sent.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { createReader, encode } from '../lib/ndjson.js'
import { SeenStore } from '../lib/seen.js'
import { files } from '../lib/paths.js'
import { progressCard, questionCard, approvalCard, noticeCard, resultCards, gistOf, serialize, splitForText, truncateBytes, TEXT_BYTE_LIMIT } from '../lib/cards.js'
import { ChatRateLimiter } from '../lib/ratelimit.js'
import { parseInbound, parseAnswerText, applyClick } from '../lib/commands.js'
import { createFeishu, credentialStopVerdict, chatAliveVerdict, feishuErrorCode, resourceBuffer, attachmentName, normalizeInbound, normalizeCardAction } from './feishu.mjs'
import { receiptFor } from '../lib/receipt.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const EXIT_CONFIG = 2
const EXIT_AUTH = 3
/** Feishu's upload ceiling for `im/v1/files`; checked before the call, not after. */
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024
/** How much of an oversized result still travels as readable text beside the file. */
const RESULT_FILE_PREVIEW_BYTES = 20 * 1024

const flags = new Map(process.argv.slice(2).map((raw) => {
  const [key, value] = raw.split('=')
  return [key.replace(/^--/, ''), value ?? 'true']
}))

function log(event, detail = {}) {
  process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), side: 'relay', event, ...detail })}\n`)
}

function fail(code, reason, detail = {}) {
  log('fatal', { reason, ...detail })
  process.exit(code)
}

/**
 * The eight characters a human can read off a session list. Ids are
 * `session-6e7ce218-...`, so `id.slice(0, 8)` is the literal string "session-"
 * for every session — which is what made "/bind" print a list where every row
 * looked identical.
 * @param {unknown} value a session id string, or a row carrying `shortId`/`sessionId`.
 * @returns {string} a short, distinguishing fragment.
 */
function short(value) {
  const candidate = value !== null && typeof value === 'object' ? (value.shortId ?? value.sessionId) : value
  const full = String(candidate ?? '')
  const body = full.startsWith('session-') ? full.slice('session-'.length) : full
  return body.slice(0, 8)
}

/** `/bind` may offer a list; several hundred rows is not a message, it is a wall. */
const CHOICE_LIST_LIMIT = 20

/**
 * `label（8位id）`, with the id appended only when the label does not already
 * carry it — so the eight characters appear EXACTLY once in the line. This is
 * the single place that decides it: `/bind`, `/rebind`, `/list` and `/status` all
 * come through here.
 *
 * The "already contains it" branch is not decoration. A binding stored by an
 * older build has the id inside its group name (the old fallback title was
 * `工作区名 · id`, and the group was named after that title), and a user may name
 * a session after an id fragment; printing `（id）` again is the duplicate the
 * user complained about.
 * @param {unknown} label the row's own name for the session.
 * @param {{shortId?: unknown, sessionId?: unknown}|string} session the row, or its id.
 * @returns {string} always something readable.
 */
function labelWithId(label, session) {
  const text = typeof label === 'string' && label.trim() !== '' ? label.trim() : '未命名'
  const id = short(session)
  if (id === '' || text.includes(id)) return text
  return `${text}（${id}）`
}

/**
 * The label a row shows: its title, or the workspace directory's name when the
 * host had no title for it.
 *
 * The host stopped putting the id inside the fallback title (0.4.7): it used to
 * send `default-workspace · 81f1d14b` while this side appended `（81f1d14b）`, so
 * every cold row read `- default-workspace · 81f1d14b（81f1d14b）`. The id belongs
 * to the renderer, once.
 * @param {{title?: unknown, cwd?: unknown}} session one row.
 * @returns {string} always something readable.
 */
function rowLabel(session) {
  const title = typeof session?.title === 'string' ? session.title.trim() : ''
  if (title !== '') return title
  const cwd = typeof session?.cwd === 'string' ? session.cwd.trim() : ''
  if (cwd === '') return '未命名'
  // Trailing separators would make `basename` return '' — drop them first.
  return path.basename(cwd.replace(/[\\/]+$/, '')) || cwd
}

/**
 * One `/bind`-style row: `- 标题（8位id）`.
 * @param {{title?: unknown, cwd?: unknown, shortId?: unknown, sessionId?: unknown}} session one row.
 * @param {string} [suffix] trailing text for the row (`/list` adds its mark).
 * @returns {string} the bullet line.
 */
function choiceLine(session, suffix = '') {
  return `- ${labelWithId(rowLabel(session), session)}${suffix}`
}

/**
 * Render a session list, truncated so the message stays readable.
 * @param {Array<{title?: string}>} sessions rows to render.
 * @param {string} [empty] what to say when there are none.
 * @returns {string} one bullet per row, plus a count when truncated.
 */
function renderChoices(sessions, empty = '这台机器上还没有会话。') {
  if (!Array.isArray(sessions) || sessions.length === 0) return empty
  const shown = sessions.slice(0, CHOICE_LIST_LIMIT)
  const lines = shown.map((session) => choiceLine(session))
  if (sessions.length > shown.length) {
    lines.push(`…还有 ${sessions.length - shown.length} 个没列出来。先发点关键词（标题或 id 片段）缩小范围，再用 /bind。`)
  }
  return lines.join('\n')
}

/** A clock time a human can compare against `bridge.log` without doing arithmetic. */
function hhmmss(ts) {
  const date = new Date(Number(ts))
  if (!Number.isFinite(date.getTime())) return '未知时间'
  return date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/**
 * One line about the long connection, for `/status`.
 *
 * "已连（长连接）" was a string assembled from `mode`, and the SDK reconnects on its
 * own forever — so two processes sharing an App ID kick each other every two
 * minutes, both keep answering messages, and a user reading `/status` sees a healthy
 * link that is in fact flapping. The reconnect count and the last drop are the only
 * visible trace of that, and they are cheap to print.
 * @param {{mode?: string, linkState?: () => any}} feishu the client in use.
 */
function linkLine(feishu) {
  if (feishu === undefined || feishu === null) return '未知（客户端没交上来）'
  if (feishu.mode === 'mock') return 'mock（桩）'
  const state = typeof feishu.linkState === 'function' ? feishu.linkState() : undefined
  if (state === undefined || state === null) return '未知（这个客户端不上报连接状态）'
  const dropped = state.disconnectedAt > 0 ? ` · 最后一次断开 ${hhmmss(state.disconnectedAt)}` : ''
  if (state.connected !== true) {
    if (state.everConnected !== true) return '未连上 · 还没成功握过手（看 bridge.log 的 ws-error）'
    return `断开${dropped} · 已重连 ${state.reconnects} 次（SDK 每 2 分钟自动重连）`
  }
  return `已连（长连接）${dropped} · 已重连 ${state.reconnects} 次`
}

/** A size a human can act on, used in refusal messages. */
function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

// ---------------------------------------------------------------- configuration

function loadConfig() {
  const target = process.env.FEISHU_BRIDGE_CONFIG ?? files().config
  let raw
  try {
    raw = fs.readFileSync(target, 'utf8')
  } catch {
    fail(EXIT_CONFIG, 'config-missing', { path: target })
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    fail(EXIT_CONFIG, 'config-invalid', { path: target, detail: String(error && error.message) })
  }
  const appId = parsed.app_id
  const appSecret = parsed.app_secret
  if (typeof appId !== 'string' || appId === '' || typeof appSecret !== 'string' || appSecret === '') {
    fail(EXIT_CONFIG, 'config-invalid', { path: target, detail: 'app_id / app_secret missing' })
  }
  const allowed = Array.isArray(parsed.allowed_open_ids) ? parsed.allowed_open_ids.filter((id) => typeof id === 'string' && id !== '') : []
  if (allowed.length === 0) {
    // Exit 2 with no retry: an empty allowlist is a configuration mistake, and this
    // is the one place the user can be told WHERE the missing open_id shows up —
    // the `denied` line that already recorded it when their message was refused.
    fail(EXIT_CONFIG, 'config-invalid', {
      path: target,
      detail: 'allowed_open_ids is empty',
      hint: '把 allowed_open_ids 填上至少一个 ou_ 开头的 open_id。不知道自己的？在状态目录的 bridge.log 里找 {"event":"denied","openId":"ou_…"} 那一行，openId 就是它。',
    })
  }
  return {
    appId,
    appSecret,
    allowedOpenIds: allowed,
    ownerOpenId: typeof parsed.owner_open_id === 'string' && parsed.owner_open_id !== '' ? parsed.owner_open_id : allowed[0],
    cardPatchMinIntervalMs: Number(parsed.card_patch_min_interval_ms ?? 3000),
    quotaWarn: Number(parsed.quota_warn ?? 8000),
    seenMax: Number(parsed.seen_max ?? 2000),
  }
}

// ---------------------------------------------------------------------- channel

/**
 * The NDJSON channel. One implementation for "talk to the Host plugin over my own
 * stdio" and "talk to the mock host over a child's stdio" — the framing is
 * identical, so the transport is exercised in both directions.
 */
class Channel {
  constructor({ input, output }) {
    this.pending = new Map()
    this.nextId = 1
    this.requests = new Map()
    this.events = []
    this.output = output
    this.closed = false
    this.read = createReader((frame) => this.dispatch(frame), (problem) => log('bad-frame', problem))
    input.setEncoding('utf8')
    input.on('data', this.read)
    input.on('end', () => {
      this.closed = true
      for (const [, entry] of this.pending) entry.reject(new Error('ipc-closed'))
      this.pending.clear()
    })
  }

  onRequest(handler) {
    this.requests.set(handler.name, handler.fn)
  }

  onEvent(handler) {
    this.events.push(handler)
  }

  dispatch(frame) {
    if (frame.t === 'test') {
      // Debug hook: lets a driver inject an inbound event or ask the Host stub to
      // act, without opening a port or adding a second control channel.
      this.onTest?.(frame)
      return
    }
    if (frame.t === 'res') {
      const entry = this.pending.get(frame.id)
      if (entry === undefined) return
      this.pending.delete(frame.id)
      clearTimeout(entry.timer)
      if (frame.ok === true) entry.resolve(frame.result)
      else entry.reject(new Error(String(frame.error ?? 'ipc-error')))
      return
    }
    if (frame.t === 'evt') {
      for (const handler of this.events) {
        try {
          handler(frame.name, frame.data ?? {})
        } catch (error) {
          log('event-handler-failed', { name: frame.name, detail: String(error && error.message) })
        }
      }
      return
    }
    if (frame.t === 'req') {
      const handler = this.requests.get(frame.method)
      if (handler === undefined) {
        this.write({ t: 'res', id: frame.id, ok: false, error: 'unsupported-method' })
        return
      }
      Promise.resolve()
        .then(() => handler(frame.params ?? {}))
        .then((result) => this.write({ t: 'res', id: frame.id, ok: true, result }))
        .catch((error) => this.write({ t: 'res', id: frame.id, ok: false, error: String(error && error.message) }))
    }
  }

  write(frame) {
    if (this.closed) return
    this.output.write(encode(frame))
  }

  /**
   * Send one request and await its answer.
   * @param {string} method protocol method name.
   * @param {object} params payload.
   * @param {number} [timeoutMs] answer window; a timeout is an UNKNOWN outcome, never "failed".
   */
  request(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('ipc-timeout'))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.write({ t: 'req', id, method, params })
    })
  }

  notify(name, data = {}) {
    this.write({ t: 'evt', name, data })
  }
}

// ------------------------------------------------------------------- the bridge

class Relay {
  constructor({ config, feishu, channel }) {
    this.config = config
    this.feishu = feishu
    this.channel = channel
    this.allowed = new Set(config.allowedOpenIds)
    const state = files()
    this.seen = new SeenStore(state.seen, { maxEntries: config.seenMax })
    // sessionId -> { messageId, card, lastPatchAt, timer, dirty }
    this.cards = new Map()
    // rid -> { sessionId, questions, chatId, messageId, clicks, settle }
    this.questions = new Map()
    // rid -> { sessionId, chatId, messageId, toolName, answered } for pending approvals
    this.approvals = new Map()
    // chatId -> last timestamp a non-routing hint was sent (one per 10 minutes)
    this.hints = new Map()
    this.usage = { calls: 0 }
    this.staleDropped = 0
    this.stopping = false
    // messageId -> { emoji, reactionId } for the acknowledgement we put on the
    // user's own message, so `Typing` can be taken off before `CheckMark` goes on.
    this.reactions = new Map()
    // New messages and patches share ONE budget per chat: the ceiling is 5 QPS
    // per conversation, not per endpoint.
    this.limiter = new ChatRateLimiter({ qps: 4 })
    // Where debug-hook replies go. With a real plugin the channel's output IS
    // our stdout; with a mock host it is that child's stdin, so the override in
    // main() points this at our own stdout instead.
    this.control = (frame) => this.channel.write(frame)
  }

  async start() {
    const loaded = this.seen.load()
    if (this.seen.corrupt) {
      log('state-corrupt', { file: 'seen.json', detail: this.seen.loadDetail, policy: 'treat unknown ids as new' })
    } else {
      log('state-loaded', { file: 'seen.json', kind: loaded, entries: this.seen.size })
    }

    for (const [name, fn] of Object.entries(this.outboundHandlers())) {
      this.channel.onRequest({ name, fn })
    }
    this.channel.onEvent((name, data) => this.onHostEvent(name, data))
    this.channel.onTest = (frame) => this.handleTest(frame)

    this.feishu.__setListeners?.({
      onMessage: (data) => this.onInbound(data),
      onCardAction: (data) => this.onCardAction(data),
    })
    await this.feishu.start()
    // A long-connection handshake proves nothing: Feishu completes it for a
    // fabricated app_id, so before announcing `ready` the credential is proven by
    // one light authenticated call. Rejected -> fatal and non-retryable (a restart
    // cannot fix a wrong secret); unreachable -> exit 1, which the plugin's
    // restart loop backs off on (a network blip is not a verdict).
    const credential = typeof this.feishu.verifyCredentials === 'function' ? await this.feishu.verifyCredentials() : undefined
    const stop = credentialStopVerdict(credential)
    if (stop !== undefined) fail(stop.auth ? EXIT_AUTH : 1, stop.reason, { detail: credential.detail })
    log('ready', { feishu: this.feishu.mode, allowed: this.allowed.size, credential: credential?.kind ?? 'unverified' })
    if (this.feishu.mode === 'mock') log('MOCK-MODE', { note: '假飞书：没有真的连飞书，发出的消息只在本地记录' })
  }

  // ---- plugin -> relay requests

  outboundHandlers() {
    return {
      sendText: async ({ chatId, text }) => {
        this.count('sendText')
        return this.feishu.sendText(chatId, text)
      },
      sendCard: async ({ chatId, card }) => {
        this.count('sendCard')
        return this.feishu.sendCard(chatId, card)
      },
      patchCard: async ({ messageId, card }) => {
        this.count('patchCard')
        await this.feishu.patchCard(messageId, card)
        return { ok: true }
      },
      createChat: async ({ name, ownerOpenId }) => {
        this.count('createChat')
        return this.feishu.createChat({ name, ownerOpenId: ownerOpenId ?? this.config.ownerOpenId })
      },
      listChats: async () => {
        this.count('listChats')
        return this.feishu.listChats()
      },
      chatAlive: async ({ chatId }) => ({ alive: await this.feishu.chatAlive(chatId) }),
      downloadResource: async ({ messageId, fileKey, type, name }) => {
        this.count('downloadResource')
        const result = await this.feishu.downloadResource({ messageId, fileKey, type, name })
        if (result.buffer !== undefined) {
          const dir = files().inbox
          fs.mkdirSync(dir, { recursive: true })
          const target = path.join(dir, `${messageId}_${String(name).replace(/[^\w.-]/g, '_')}`)
          fs.writeFileSync(target, result.buffer)
          return { path: target }
        }
        return { path: result.path }
      },
      sendFile: async ({ chatId, filePath, name }) => {
        this.count('sendFile')
        return this.feishu.sendFile(chatId, filePath, name)
      },
      usage: async () => ({ ...this.usage, warnAt: this.config.quotaWarn }),
    }
  }

  count(kind) {
    this.usage.calls += 1
    this.usage[kind] = (this.usage[kind] ?? 0) + 1
  }

  // ---- plugin -> relay events

  // ---- debug hook

  handleTest(frame) {
    const payload = frame.payload ?? {}
    if (frame.name === 'feishu-message') {
      this.feishu.inject({ event: 'im.message.receive_v1', value: payload })
      return
    }
    if (frame.name === 'feishu-card') {
      this.feishu.inject({ event: 'card.action.trigger', value: payload })
      return
    }
    if (frame.name === 'host') {
      this.channel.write({ t: 'test', name: payload.name, payload: payload.payload })
      return
    }
    if (frame.name === 'result') {
      // Drive the result path directly: an oversized answer must become a file,
      // and that is cheaper to assert here than to fake a 200 KB model reply.
      void this.sendResult({
        sessionId: payload.sessionId ?? 'sess-tongchou',
        chatId: payload.chatId,
        text: 'A'.repeat(Number(payload.bytes ?? 200_000)),
      })
      return
    }
    if (frame.name === 'state') {
      this.control({
        t: 'evt',
        name: 'test/state',
        data: {
          cards: [...this.cards.entries()].map(([sessionId, entry]) => ({
            sessionId, messageId: entry.messageId, patches: entry.lastPatchAt, dirty: entry.dirty,
          })),
          questions: [...this.questions.keys()],
          seen: this.seen.size,
          usage: this.usage,
        },
      })
    }
  }

  onHostEvent(name, data) {
    if (name === 'card/update') void this.applyCardUpdate(data)
    else if (name === 'result') void this.sendResult(data)
    else if (name === 'notice') void this.sendNotice(data)
    else if (name === 'question/request') void this.openQuestion(data)
    else if (name === 'approval/request') void this.openApproval(data)
    else if (name === 'approval/closed') void this.closeApproval(data)
    else if (name === 'approval/autoallowed') void this.traceApproval(data)
    else if (name === 'question/closed') void this.closeQuestion(data)
    else if (name === 'card/resume') void this.resumeCard(data)
    else if (name === 'card/expire') void this.expireCard(data)
    else if (name === 'file/send') void this.sendFileToChat(data)
    else log('unknown-event', { name })
  }

  /**
   * Adopt a progress card that survived a bridge restart instead of posting a new
   * one: the same message id keeps the group from filling with half-finished cards.
   */
  async resumeCard({ sessionId, chatId, messageId, note }) {
    if (typeof messageId !== 'string' || messageId === '') return
    const entry = this.cards.get(sessionId) ?? { messageId, lastPatchAt: 0, dirty: false }
    entry.messageId = messageId
    entry.chatId = chatId ?? entry.chatId
    entry.card = {
      state: 'idle',
      title: '已重连',
      summary: String(note ?? '（桥重启过）'),
      lines: [],
      panels: [],
      footer: '等这个会话下一次动作就会继续更新',
    }
    entry.dirty = true
    this.cards.set(sessionId, entry)
    await this.flushPatch(sessionId)
    log('card-resumed', { sessionId, messageId })
  }

  /**
   * Close a card that will never be updated again.
   *
   * A card left saying "运行中" after a restart is worse than no card: the user
   * reads it as an in-flight job and waits. The entry is dropped, so the session's
   * next turn starts a fresh card instead of resurrecting this one.
   */
  async expireCard({ sessionId, chatId, messageId }) {
    this.cards.delete(sessionId)
    if (typeof messageId !== 'string' || messageId === '') return
    try {
      await this.patchCardQuiet(messageId, noticeCard({
        title: '这张卡已失效',
        body: '桥在它运行期间重启过，所以这张卡不会再更新了。这个会话下次动起来会新开一张。',
        state: 'idle',
      }))
      log('card-expired', { sessionId, messageId, chatId })
    } catch (error) {
      log('card-expire-failed', { sessionId, detail: String(error && error.message) })
    }
  }

  /** Send one file into a chat (the agent's `present` output, or an oversized result). */
  async sendFileToChat({ sessionId, chatId, filePath, name }) {
    const target = chatId ?? this.cards.get(sessionId)?.chatId
    if (target === undefined) {
      log('file-no-chat', { sessionId, filePath })
      return
    }
    try {
      const stat = fs.statSync(filePath)
      if (stat.size > MAX_UPLOAD_BYTES) {
        // 30 MB is Feishu's own ceiling for im/v1/files and there is no chunked
        // upload on the IM side, so the only way through is several messages.
        // 20 MB leaves room under the limit and needs no explanation.
        const parts = Math.ceil(stat.size / (20 * 1024 * 1024))
        await this.sendNotice({ chatId: target, text: `这个文件 ${formatSize(stat.size)}，超过飞书 30 MB 上限，没发。要我切成 ${parts} 段（每段 ≤20 MB）再发吗？` })
        return
      }
      await this.limiter.take(target)
      this.count('sendFile')
      await this.feishu.sendFile(target, filePath, name ?? path.basename(filePath))
      log('file-sent', { sessionId, filePath, bytes: stat.size })
    } catch (error) {
      log('file-send-failed', { sessionId, filePath, detail: String(error && error.message) })
      await this.noteSendFailure(sessionId, error)
      await this.sendNotice({ chatId: target, text: `文件没发出去：${String(error && error.message)}` })
    }
  }

  /**
   * A send failure only closes the binding when Feishu said the chat ITSELF is
   * gone. A rate limit or a blip must not mark a live group dead.
   */
  async noteSendFailure(sessionId, error) {
    if (sessionId === undefined || sessionId === null) return
    if (chatAliveVerdict({ error }) !== false) return
    await this.channel.request('markChatDead', { sessionId, reason: 'send-failed' }).catch(() => {})
  }

  async applyCardUpdate(data) {
    const { sessionId, card, final } = data
    const entry = this.cards.get(sessionId) ?? { messageId: undefined, card: undefined, lastPatchAt: 0, timer: undefined, dirty: false, chatId: data.chatId, creating: undefined }
    entry.card = card
    entry.chatId = data.chatId ?? entry.chatId
    this.cards.set(sessionId, entry)
    if (entry.messageId === undefined) {
      // One create per session, ever. `messageId === undefined` was used as the
      // "first card" latch, but it is only written back AFTER the send round-trip,
      // so any update landing inside that window started a second create — and
      // the first card then stayed a permanently frozen "运行中" in the chat,
      // because the map keeps one entry and reconcile only expires that one.
      if (entry.creating !== undefined) {
        // A create is already in flight: bank this newer card and let the create
        // finish render it, instead of sending a second card.
        entry.dirty = true
        await entry.creating
        return
      }
      entry.creating = this.createCard(sessionId, entry, final === true)
      try {
        await entry.creating
      } finally {
        entry.creating = undefined
      }
      return
    }
    this.schedulePatch(sessionId, final === true)
  }

  async createCard(sessionId, entry, immediate) {
    const built = progressCard(entry.card)
    const sent = await this.feishu.sendCard(entry.chatId, built)
    entry.messageId = sent.messageId
    entry.lastPatchAt = Date.now()
    this.count('sendCard')
    log('card-created', { sessionId, messageId: entry.messageId })
    this.channel.notify('card/message', { sessionId, messageId: entry.messageId, chatId: entry.chatId })
    // A newer card arrived while the create was in flight; it was folded into
    // entry.card, so one patch brings the fresh card up to date.
    if (entry.dirty === true) this.schedulePatch(sessionId, immediate)
  }

  schedulePatch(sessionId, immediate) {
    const entry = this.cards.get(sessionId)
    if (entry === undefined || entry.messageId === undefined) return
    const interval = this.config.cardPatchMinIntervalMs
    const wait = immediate ? 0 : Math.max(0, interval - (Date.now() - entry.lastPatchAt))
    entry.dirty = true
    if (entry.timer !== undefined) {
      if (!immediate) return
      clearTimeout(entry.timer)
    }
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      void this.flushPatch(sessionId)
    }, wait)
  }

  async flushPatch(sessionId) {
    const entry = this.cards.get(sessionId)
    if (entry === undefined || entry.messageId === undefined || entry.dirty !== true) return
    entry.dirty = false
    try {
      await this.limiter.take(entry.chatId ?? '')
      this.count('patchCard')
      await this.feishu.patchCard(entry.messageId, progressCard(entry.card))
      entry.lastPatchAt = Date.now()
      log('card-patched', { sessionId, messageId: entry.messageId })
    } catch (error) {
      log('card-patch-failed', { sessionId, detail: String(error && error.message) })
      await this.noteSendFailure(sessionId, error)
    }
  }

  /**
   * Download one inbound attachment into this machine's inbox directory.
   *
   * The bridge owns the Feishu client, so this is the bridge's job: the relay used
   * to ask the host for a `downloadResource` method, the host does not implement
   * one, and every picture arrived as `[image 下载失败：unsupported-method——可能缺
   * im:resource 权限]` — a channel error dressed up as a permissions problem.
   *
   * The response is a STREAM, not bytes: it is drained into one Buffer before
   * anything touches the disk, so a body that breaks halfway leaves no file
   * behind (and no IncomingMessage is ever handed to `writeFileSync`).
   *
   * @returns {Promise<{path: string}>} where the bytes landed.
   */
  async downloadAttachment(event, resource) {
    this.count('downloadResource')
    const result = await this.feishu.downloadResource({
      messageId: event.messageId, fileKey: resource.fileKey, type: resource.type, name: resource.name,
    })
    const buffer = await resourceBuffer(result, { log, messageId: event.messageId, type: resource.type })
    const dir = files().inbox
    fs.mkdirSync(dir, { recursive: true })
    // Recognised bytes overrule the name the message carried (a phone's WebP
    // arrives as image.png); unrecognised bytes keep that name. `content-type` is
    // recorded and never names the file — see attachmentName().
    const named = attachmentName({ name: resource.name, contentType: result?.contentType, bytes: buffer })
    if (named.mismatched || named.headerAgrees === false) {
      log('extension-mismatch', {
        messageId: event.messageId,
        declared: named.declared,
        actual: named.extension,
        source: named.source,
        contentType: named.contentType,
        headerAgrees: named.headerAgrees,
      })
    }
    const target = path.join(dir, `${event.messageId}_${named.fileName}`)
    fs.writeFileSync(target, buffer)
    log('resource-downloaded', { messageId: event.messageId, type: resource.type, bytes: buffer.length, extension: named.extension, from: named.source })
    return { path: target }
  }

  async sendResult({ sessionId, text, chatId }) {
    const target = chatId ?? this.cards.get(sessionId)?.chatId
    if (target === undefined) {
      log('result-no-chat', { sessionId })
      return
    }
    const body = String(text ?? '')
    if (body === '') return
    const bytes = Buffer.byteLength(body, 'utf8')
    if (bytes > TEXT_BYTE_LIMIT) {
      // Over the message ceiling there is no segmentation API, so the untruncated
      // answer travels as a file with a readable preview in front of it.
      await this.sendLongResultAsFile({ sessionId, chatId: target, body, bytes })
      return
    }
    // The answer is the one thing a user actually reads, and a `text` message
    // renders `**bold**`, pipe tables and code fences as literal characters —
    // cards are the only path that renders markdown at all. The text path stays
    // as the fallback, because a card that cannot be sent must never swallow the
    // answer.
    if (await this.sendResultAsCards({ sessionId, chatId: target, body })) return
    await this.sendResultAsText({ sessionId, chatId: target, body })
  }

  /**
   * Send the answer as one or more cards.
   *
   * @returns {Promise<boolean>} true when the caller has nothing left to do.
   *
   * A failure of the FIRST card returns false, and the caller re-sends the whole
   * answer as text — at that point nothing has reached the chat, so there is
   * nothing to duplicate. A failure of a later card is different: the earlier
   * pieces are already in the chat, so re-sending everything as text would show
   * the answer twice; the user gets one line saying which part is missing.
   */
  async sendResultAsCards({ sessionId, chatId, body }) {
    let cards
    try {
      const gist = gistOf(body)
      cards = resultCards({ title: gist === '' ? '回答' : gist, markdown: body, state: 'done' })
    } catch (error) {
      log('result-cards-build-failed', { sessionId, detail: String(error && error.message) })
      return false
    }
    for (const [index, card] of cards.entries()) {
      try {
        await this.limiter.take(chatId, { priority: true })
        this.count('sendCard')
        await this.feishu.sendCard(chatId, card)
      } catch (error) {
        log('result-card-failed', { sessionId, part: index + 1, of: cards.length, detail: String(error && error.message) })
        await this.noteSendFailure(sessionId, error)
        if (index === 0) return false
        await this.sendNotice({ sessionId, chatId, text: `这段回答的第 ${index + 1} 段（共 ${cards.length} 段）没发出去。` })
        return true
      }
    }
    if (cards.length > 1) log('result-split', { sessionId, cards: cards.length })
    return true
  }

  /** The pre-0.1.5 answer path, kept as the fallback when a card cannot be sent. */
  async sendResultAsText({ sessionId, chatId, body }) {
    try {
      const chunks = splitForText(body)
      for (const chunk of chunks) {
        await this.limiter.take(chatId, { priority: true })
        this.count('sendText')
        await this.feishu.sendText(chatId, chunk)
      }
      if (chunks.length > 1) log('result-split', { sessionId, chunks: chunks.length })
    } catch (error) {
      log('result-send-failed', { sessionId, detail: String(error && error.message) })
      await this.noteSendFailure(sessionId, error)
    }
  }

  /** Write an oversized result to `.md`, send the file, then a preview. */
  async sendLongResultAsFile({ sessionId, chatId, body, bytes }) {
    const dir = files().inbox
    fs.mkdirSync(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    // `short(sessionId)`, not `sessionId.slice(0, 8)`: every id starts with
    // "session-", so slicing from the front named every oversized result
    // `result-session-<stamp>.md` — same name for every session in the same
    // second, which made the files in the inbox indistinguishable.
    const filePath = path.join(dir, `result-${short(sessionId)}-${stamp}.md`)
    try {
      fs.writeFileSync(filePath, body, 'utf8')
      await this.limiter.take(chatId, { priority: true })
      this.count('sendFile')
      await this.feishu.sendFile(chatId, filePath, path.basename(filePath))
      const preview = truncateBytes(body, RESULT_FILE_PREVIEW_BYTES).text
      await this.limiter.take(chatId, { priority: true })
      this.count('sendText')
      await this.feishu.sendText(chatId, `这条结果 ${formatSize(bytes)}，超过飞书单条上限，已作为文件发出。下面是最前面一段：\n\n${preview}`)
      log('result-as-file', { sessionId, bytes, path: filePath })
    } catch (error) {
      log('result-file-failed', { sessionId, detail: String(error && error.message) })
      await this.noteSendFailure(sessionId, error)
      // Last resort: a truncated message beats silence.
      const fallback = truncateBytes(body, RESULT_FILE_PREVIEW_BYTES * 4).text
      try {
        await this.limiter.take(chatId, { priority: true })
        await this.feishu.sendText(chatId, `${fallback}\n\n（结果太长，文件也没发出去：${String(error && error.message)}）`)
      } catch (inner) {
        log('result-fallback-failed', { sessionId, detail: String(inner && inner.message) })
      }
    }
  }

  async sendNotice({ sessionId, text, chatId }) {
    const target = chatId ?? this.cards.get(sessionId)?.chatId
    if (target === undefined) return
    try {
      await this.limiter.take(target)
      this.count('sendText')
      await this.feishu.sendText(target, String(text))
    } catch (error) {
      log('notice-send-failed', { detail: String(error && error.message) })
      // Only call sites that know their session can close a binding; the rest keep
      // the old behaviour rather than reaching for a sessionId they do not have.
      await this.noteSendFailure(sessionId, error)
    }
  }

  async traceApproval({ sessionId, toolName, reason, chatId }) {
    await this.sendNotice({ sessionId, chatId, text: `自动放行：${toolName ?? '工具'}${reason ? `（${reason}）` : ''}` })
  }

  // ---- inbound

  /**
   * Put the acknowledgement for one inbound message on that message.
   *
   * Never throws and never blocks the caller: the Feishu event window is three
   * seconds, and an acknowledgement is a courtesy, not part of delivery. A
   * failure here is one log line.
   * @param {{messageId: string, chatId: string}} event the normalized inbound event.
   * @param {ReturnType<typeof receiptFor>} receipt what to show, or null for silence.
   */
  async ack(event, receipt) {
    if (receipt === null || receipt === undefined) return
    try {
      if (typeof this.feishu.react !== 'function') return
      const messageId = event.messageId
      const previous = this.reactions.get(messageId)
      if (receipt.replace !== undefined && previous !== undefined && previous.emoji === receipt.replace) {
        try {
          await this.feishu.unreact(messageId, previous.reactionId)
        } catch (error) {
          log('ack-unreact-failed', { messageId, detail: String(error && error.message) })
        }
        this.reactions.delete(messageId)
      }
      if (typeof receipt.emoji === 'string' && this.reactions.get(messageId)?.emoji !== receipt.emoji) {
        const added = await this.feishu.react(messageId, receipt.emoji)
        this.reactions.set(messageId, { emoji: receipt.emoji, reactionId: added?.reactionId })
        // Bounded: the map only exists to take `Typing` off again.
        while (this.reactions.size > 200) {
          const oldest = this.reactions.keys().next().value
          this.reactions.delete(oldest)
        }
        log('ack-marked', { messageId, emoji: receipt.emoji })
      }
      if (typeof receipt.notice === 'string' && receipt.notice !== '') {
        if (receipt.throttled === true) await this.hintOnce(event.chatId, receipt.notice)
        else await this.sendNotice({ chatId: event.chatId, text: receipt.notice })
      }
    } catch (error) {
      log('ack-failed', { messageId: event?.messageId, detail: String(error && error.message) })
    }
  }

  /** Fire-and-forget wrapper: the inbound path must not await a reaction. */
  mark(event, receipt) {
    void this.ack(event, receipt)
  }

  onInbound(data) {
    const event = normalizeInbound(data)
    if (event === null) {
      log('inbound-unusable')
      return
    }
    // The whitelist sits at the event entry, so a colleague added to a bound
    // group is refused exactly like a stranger in a private chat.
    if (!this.allowed.has(event.senderOpenId)) {
      log('denied', { openId: event.senderOpenId, chatId: event.chatId })
      this.mark(event, receiptFor({ allowed: false, direct: event.chatType === 'p2p' }))
      return
    }
    // Disk-first de-duplication, before anything slow can happen.
    const verdict = this.seen.begin(event.messageId, event.createTimeMs)
    if (verdict === 'duplicate') {
      log('dup-dropped', { messageId: event.messageId })
      // Silence on purpose: a platform redelivery must not earn a second mark.
      return
    }
    // An event older than the retention window is a retry so late that acting on
    // it would re-run old instructions (a second `/new`, a second `/stop`).
    if (Date.now() - event.createTimeMs > this.seen.retentionMs) {
      this.staleDropped += 1
      log('stale-event-dropped', { messageId: event.messageId, ageMs: Date.now() - event.createTimeMs, total: this.staleDropped })
      return
    }
    // "Seen it, working on it" — the user gets a signal before the first card
    // exists, and the failure branches below take it back off.
    this.mark(event, receiptFor({}))
    // Return immediately: the long-connection window is 3 seconds.
    void this.dispatch(event).catch((error) => {
      const detail = String(error && error.message)
      log('dispatch-failed', { messageId: event.messageId, detail })
      // A command that blows up used to produce nothing at all in the group.
      this.mark(event, receiptFor({ route: 'ok' }))
      void this.sendNotice({ chatId: event.chatId, text: `这条没处理成功：${detail}` })
    })
  }

  async dispatch(event) {
    if (event.unsupported === 'audio') {
      // Explicit refusal beats a silent no-op: otherwise the user waits for an
      // answer that will never come.
      await this.sendNotice({ chatId: event.chatId, text: '暂不支持语音，请把内容打成文字发我。' })
      log('audio-refused', { messageId: event.messageId })
      return
    }
    const parsed = parseInbound(event.text)
    if (parsed.kind === 'command') {
      await this.runCommand(parsed, event)
      // The command answered itself; the mark just says "this one is done" so the
      // `Typing` does not sit on the user's message forever.
      this.mark(event, receiptFor({ delivery: 'accepted' }))
      return
    }
    const routed = await this.channel.request('resolveChat', { chatId: event.chatId })
    if (routed.unusable === true) {
      // A damaged table is refused, never patched over: rerouting from a stale
      // copy puts one session's words into another session's transcript.
      await this.sendNotice({ chatId: event.chatId, text: '群映射表损坏了，桥现在拒绝路由。把 groups.json.bak 恢复成 groups.json 再重启 DSH。' })
      log('groups-unusable', { detail: routed.detail })
      this.mark(event, receiptFor({ route: 'unusable' }))
      return
    }
    if (routed.unmapped === true) {
      // The mark is per-message (never throttled); the sentence stays throttled.
      this.mark(event, receiptFor({ route: 'unmapped' }))
      return
    }
    if (routed.state === 'closed') {
      await this.sendNotice({ chatId: event.chatId, text: '这个会话已经结束了。要接着用：`/rebind <会话名>`；要解除：`/unbind`。' })
      this.mark(event, receiptFor({ route: 'closed' }))
      return
    }
    // An answer to a pending question is not a prompt.
    const answered = await this.tryAnswerText(event, routed.sessionId)
    if (answered) return

    let text = parsed.text
    if (event.resources.length > 0) {
      const lines = []
      for (const resource of event.resources) {
        try {
          const saved = await this.downloadAttachment(event, resource)
          lines.push(describeAttachment(resource, saved.path))
        } catch (error) {
          // No "可能缺 im:resource 权限" here: the download goes through the
          // bridge's own Feishu client now, so a failure is a real failure with a
          // real reason, and guessing at a scope just sends people to the wrong
          // console page.
          lines.push(`[${resource.type} 下载失败：${String(error && error.message)}]`)
        }
      }
      text = [text, ...lines].filter((line) => line !== '').join('\n')
    }
    if (text.trim() === '') {
      this.mark(event, receiptFor({ empty: true }))
      return
    }
    await this.deliver(event, routed.sessionId, text)
  }

  async deliver(event, sessionId, text) {
    try {
      const result = await this.channel.request('deliver', {
        sessionId, text, messageId: event.messageId, chatId: event.chatId, atMs: event.createTimeMs,
        senderOpenId: event.senderOpenId,
      })
      // The host reports a refusal as a NORMAL return ({ok:false}), not a throw.
      // Ignoring that return value is how `deliver-accepted` used to be logged for
      // a message that never entered any session.
      if (result?.ok !== true) {
        const code = String(result?.error ?? 'unknown')
        log('deliver-rejected', { sessionId, messageId: event.messageId, code })
        await this.sendNotice({ chatId: event.chatId, text: `投递失败：${code}` })
        await this.ack(event, receiptFor({ delivery: 'rejected' }))
        return
      }
      log('deliver-accepted', { sessionId, messageId: event.messageId, flushed: result.flushed === true })
      await this.ack(event, receiptFor({ delivery: 'accepted' }))
    } catch (error) {
      const code = String(error && error.message)
      if (code === 'ipc-timeout') {
        // No answer is not a failure, and there is no reliable second opinion:
        // `probeDeliver` looks at `agent.inbox`, whose row the host's claim()
        // removes at the top of the step — by the time a timeout could be probed
        // (15 s later) the message is gone from the queue whether it was
        // delivered or not. So this branch never claims a verdict: the received
        // mark comes off and nothing is put in its place.
        log('deliver-unknown', { sessionId, messageId: event.messageId, code })
        // The ledger is where "we could not tell" belongs: one row, never retried
        // automatically.
        void this.channel.request('recordDelivery', {
          messageId: event.messageId, sessionId, chatId: event.chatId, status: 'uncertain', reason: 'ipc-timeout', text,
        }).catch(() => {})
        await this.ack(event, receiptFor({ delivery: 'unknown' }))
        return
      }
      log('deliver-rejected', { sessionId, messageId: event.messageId, code })
      await this.sendNotice({ chatId: event.chatId, text: `投递失败：${code}` })
      await this.ack(event, receiptFor({ delivery: 'rejected' }))
    }
  }

  async hintOnce(chatId, text) {
    const last = this.hints.get(chatId) ?? 0
    if (Date.now() - last < 10 * 60 * 1000) return
    this.hints.set(chatId, Date.now())
    await this.sendNotice({ chatId, text })
  }

  // ---- questions

  async openQuestion({ rid, sessionId, questions, chatId, sessionName }) {
    const target = chatId ?? this.cards.get(sessionId)?.chatId
    if (target === undefined) {
      log('question-no-chat', { rid, sessionId })
      return
    }
    const card = questionCard({ rid, sessionName: sessionName ?? sessionId, questions })
    const sent = await this.feishu.sendCard(target, card)
    this.count('sendCard')
    this.questions.set(rid, { sessionId, questions, chatId: target, messageId: sent.messageId, clicks: new Map(), freeText: new Map(), answered: false })
    log('question-opened', { rid, sessionId, questions: questions.length, messageId: sent.messageId })
  }

  /**
   * Close a question card, saying how it ended.
   *
   * Four endings, four sentences, because the user's next move differs: answered
   * here (nothing to do), answered on the desktop (this is the line that stops a
   * phone user believing the question is still open), handed BACK (the host's own
   * dialog owns it now — the card stays and still says it can be answered there,
   * because it can), or the question went away.
   *
   * `handed-back` deliberately does NOT delete the entry: the question is still
   * alive on the desktop, and when the host's dialog eventually answers, the group
   * gets the `desktop` sentence on the same card.
   */
  async closeQuestion({ rid, reason }) {
    const pending = this.questions.get(rid)
    if (pending === undefined) return
    if (reason !== 'handed-back') this.questions.delete(rid)
    else pending.handedBack = true
    const body = {
      answered: '已按你的回答继续。',
      desktop: '已在电脑上回答。',
      'handed-back': '已改回桌面作答 · 这题在电脑上还能答。',
    }[reason] ?? '这个问题已失效（桥或 DSH 重启过），需要时请让会话重新提问。'
    const title = reason === 'handed-back' ? '已改回桌面' : '问题已关闭'
    try {
      await this.feishu.patchCard(pending.messageId, noticeCard({ title, body, state: 'idle' }))
      this.count('patchCard')
      log('question-closed', { rid, reason })
    } catch (error) {
      log('question-close-patch-failed', { rid, detail: String(error && error.message) })
    }
  }

  // ---- approvals

  /**
   * Put one approval request on screen as a card with exactly two answers.
   *
   * The card carries what is being asked (tool + a preview of its arguments),
   * because "允许一次" with nothing on screen is a blind tap.
   */
  async openApproval({ rid, sessionId, chatId, sessionName, toolName, reason, callId, argsPreview, timeoutMs }) {
    const target = chatId ?? this.cards.get(sessionId)?.chatId
    if (target === undefined) {
      log('approval-no-chat', { rid, sessionId })
      // Nothing to show it on: answer the host straight away (there is no card to
      // settle) rather than leaving the agent waiting for a human who will never
      // see the question.
      try {
        await this.channel.request('answerApproval', { rid, outcome: 'cancelled' })
        log('approval-settled', { rid, outcome: 'cancelled', reason: 'no-chat' })
      } catch (error) {
        log('approval-settle-failed', { rid, detail: String(error && error.message) })
      }
      return
    }
    const card = approvalCard({ rid, sessionName, toolName, reason, callId, argsPreview, timeoutMs })
    const sent = await this.feishu.sendCard(target, card)
    this.count('sendCard')
    this.approvals.set(rid, { sessionId, chatId: target, messageId: sent.messageId, toolName, answered: false })
    log('approval-opened', { rid, sessionId, tool: toolName, messageId: sent.messageId })
  }

  /**
   * Send one answer back to the host and retire the card.
   *
   * Only `allowed-once` is ever sent as an allow; everything else (timeout, dead
   * chat, a click on "取消") settles as `cancelled`.
   */
  async settleApproval(rid, outcome, extra = {}) {
    const pending = this.approvals.get(rid)
    if (pending === undefined) return { ok: false, reason: extra.reason ?? 'unknown-rid' }
    if (pending.answered === true) return { ok: false, reason: 'already-answered' }
    pending.answered = true
    const grant = outcome === 'allowed-once'
    let result
    try {
      result = await this.channel.request('answerApproval', { rid, outcome: grant ? 'allowed-once' : 'cancelled' })
    } catch (error) {
      pending.answered = false
      log('approval-settle-failed', { rid, detail: String(error && error.message) })
      return { ok: false, reason: 'ipc' }
    }
    if (result?.ok !== true) {
      pending.answered = false
      log('approval-settle-refused', { rid, error: result?.error })
      return { ok: false, reason: result?.error }
    }
    this.approvals.delete(rid)
    await this.patchCardQuiet(pending.messageId, noticeCard({
      title: grant ? '已允许一次' : '已取消',
      body: grant
        ? `「${pending.toolName ?? '工具'}」这次操作已允许，仅此一次。`
        : '这次操作按取消处理，agent 会停下来。',
      state: grant ? 'done' : 'idle',
    }))
    log('approval-settled', { rid, outcome: grant ? 'allowed-once' : 'cancelled' })
    return { ok: true }
  }

  /** The request expired (or the host withdrew it): cancel, and say why. */
  async closeApproval({ rid, sessionId, reason }) {
    const pending = this.approvals.get(rid)
    if (pending === undefined) return
    this.approvals.delete(rid)
    const timedOut = reason === 'timeout'
    await this.patchCardQuiet(pending.messageId, noticeCard({
      title: timedOut ? '超时未答，已按取消处理' : '审批已撤回',
      body: timedOut
        ? '没有等到答复，这次操作按取消处理（沉默不等于拒绝，但也不会放行）。'
        : '这次审批已经失效，agent 会停下来。',
      state: 'idle',
    }))
    if (timedOut) {
      await this.sendNotice({ sessionId, chatId: pending.chatId, text: `「${pending.toolName ?? '工具'}」的审批超时未答，已按取消处理。` })
    }
    log('approval-closed', { rid, sessionId: sessionId ?? pending.sessionId, reason })
  }

  /** Route a typed answer to the one pending question of this session. */
  async tryAnswerText(event, sessionId) {
    // An approval may be answered by typing 1 / 2 — checked first because those
    // tokens are unambiguous, while a question answer can be any text.
    const approvals = [...this.approvals.entries()].filter(([, pending]) => pending.sessionId === sessionId && pending.answered === false)
    if (approvals.length > 0) {
      const word = String(event.text ?? '').trim().toLowerCase()
      const allow = ['1', '允许', '允许一次', 'y', 'yes', 'allow'].includes(word)
      const deny = ['2', '取消', 'n', 'no', 'cancel'].includes(word)
      if (allow || deny) {
        if (approvals.length > 1) {
          await this.sendNotice({ chatId: event.chatId, text: `这个会话有 ${approvals.length} 个待批操作，请直接点卡片上的按钮。` })
          return true
        }
        const [rid] = approvals[0]
        await this.settleApproval(rid, allow ? 'allowed-once' : 'cancelled')
        return true
      }
    }
    const candidates = [...this.questions.entries()].filter(([, pending]) => pending.sessionId === sessionId && pending.answered === false)
    if (candidates.length === 0) return false
    if (candidates.length > 1) {
      await this.sendNotice({ chatId: event.chatId, text: `这个会话有 ${candidates.length} 个待答问题，请直接点卡片上的按钮。` })
      return true
    }
    const [rid, pending] = candidates[0]
    const parsed = parseAnswerText(event.text, pending.questions)
    if (!parsed.ok) {
      await this.sendNotice({ chatId: event.chatId, text: `没看懂这个回答（${parsed.reason}）。用 \`1.1\` 选第一题第一项，多选用 \`1.1+1.3\`，自由回答用 \`#1 内容\`。` })
      return true
    }
    await this.settleQuestion(rid, parsed.answers)
    return true
  }

  async settleQuestion(rid, answers) {
    const pending = this.questions.get(rid)
    if (pending === undefined) return { ok: false, reason: 'unknown-rid' }
    if (pending.answered === true) return { ok: false, reason: 'already-answered' }
    pending.answered = true
    try {
      const result = await this.channel.request('answerQuestion', { rid, answers })
      if (result.ok !== true) {
        pending.answered = false
        log('question-answer-refused', { rid, error: result.error })
        return { ok: false, reason: result.error }
      }
      await this.closeQuestion({ rid, reason: 'answered' })
      log('question-answered', { rid })
      return { ok: true }
    } catch (error) {
      pending.answered = false
      log('question-answer-failed', { rid, detail: String(error && error.message) })
      return { ok: false, reason: String(error && error.message) }
    }
  }

  onCardAction(data) {
    const action = normalizeCardAction(data)
    if (!this.allowed.has(action.openId)) {
      log('denied', { openId: action.openId, via: 'card' })
      return
    }
    const value = action.value
    if (value === null || typeof value !== 'object') return
    // The callback window is 3 seconds and Feishu does NOT retry past it, so the
    // response goes out first; every await happens after this handler returns.
    if (value.k === 'ap-allow' || value.k === 'ap-cancel') {
      const outcome = value.k === 'ap-allow' ? 'allowed-once' : 'cancelled'
      void this.settleApproval(value.rid, outcome).catch((error) => log('approval-click-failed', { detail: String(error && error.message) }))
      return
    }
    if (value.k === 'uq-pick' || value.k === 'uq-submit' || value.k === 'uq' || value.k === 'uqs') {
      const formValue = action.formValue
      void this.handleQuestionClick(action, value, formValue).catch((error) => log('click-failed', { detail: String(error && error.message) }))
    }
  }

  async handleQuestionClick(action, value, formValue) {
    const pending = this.questions.get(value.rid)
    if (pending === undefined || pending.answered === true) {
      // Unknown or settled rid: never throw inside the callback window.
      await this.patchCardQuiet(pending?.messageId ?? action.messageId, noticeCard({ title: '这条已失效', body: '这个问题已经处理过，或桥重启过。', state: 'idle' }))
      return
    }
    const question = pending.questions.find((item) => item.id === value.qid)
    if (question === undefined) log('uq-unknown-qid', { rid: value.rid, qid: value.qid })
    const optionCount = Array.isArray(question?.options) ? question.options.length : 0
    const index = pending.questions.indexOf(question)

    if (value.k === 'uq-pick') {
      // Single-select: one click is the whole answer for this question.
      pending.clicks.set(String(value.qid), Array.isArray(value.sel) ? value.sel : [])
    } else if (value.k === 'uq-submit' || value.k === 'uqs') {
      // Multi-select arrives as a whole form: opt_<qIndex>_<slot> → true/false,
      // plus an optional free-text field.
      const picked = []
      for (let slot = 0; slot < optionCount; slot += 1) {
        const key = `opt_${index}_${slot}`
        const raw = formValue?.[key]
        if (raw === true || raw === 'true') picked.push(question.options[slot].label)
      }
      const free = String(formValue?.[`free_${index}`] ?? '').trim()
      if (picked.length > 0) pending.clicks.set(String(value.qid), picked)
      if (free !== '') pending.freeText.set(String(value.qid), free)
      if (picked.length === 0 && free === '') {
        await this.sendNotice({ chatId: pending.chatId, text: '这道题还没勾选项，也没写自由回答。' })
        return
      }
    } else {
      pending.clicks = applyClick(pending.clicks, { qid: String(value.qid), sel: Array.isArray(value.sel) ? value.sel : [], toggle: value.toggle === true })
    }

    const remaining = pending.questions.filter((item) => (pending.clicks.get(item.id) ?? []).length === 0 && (pending.freeText.get(item.id) ?? '') === '')
    if (remaining.length > 0) {
      await this.sendNotice({ chatId: pending.chatId, text: `还有 ${remaining.length} 题没答：${remaining.map((item) => item.question).join('；')}` })
      return
    }
    const answers = pending.questions.map((item) => {
      const selected = pending.clicks.get(item.id) ?? []
      const custom = pending.freeText.get(item.id)
      return custom === undefined ? { id: item.id, selected } : { id: item.id, selected, custom }
    })
    await this.settleQuestion(value.rid, answers)
  }

  async patchCardQuiet(messageId, card) {
    if (typeof messageId !== 'string' || messageId === '') return
    try {
      await this.feishu.patchCard(messageId, card)
      this.count('patchCard')
    } catch (error) {
      log('patch-quiet-failed', { messageId, detail: String(error && error.message) })
    }
  }

  // ---- commands

  async runCommand(parsed, event) {
    switch (parsed.name) {
      case '/help': return this.sendNotice({ chatId: event.chatId, text: helpText() })
      case '/bind': return this.commandBind(parsed.args, event)
      case '/rebind': return this.commandRebind(parsed.args, event)
      case '/unbind': return this.commandUnbind(event)
      case '/list': return this.commandList(event)
      case '/new': return this.commandNew(parsed.args, event)
      case '/stop': return this.commandStop(event)
      case '/rename': return this.commandRename(parsed.args, event)
      case '/status': return this.commandStatus(event)
      case '/steer': return this.commandSteer(parsed.args, event)
      case '/diag': return this.commandDiag(event)
      case '/delivery': return this.commandDelivery(parsed.args, event)
      case '/compact': return this.commandCompact(parsed.args, event)
      default: return this.sendNotice({ chatId: event.chatId, text: helpText() })
    }
  }

  async sessionChoices(query) {
    const { sessions } = await this.channel.request('listSessions', {})
    const needle = String(query ?? '').trim()
    if (needle === '') return { sessions, match: undefined }
    const exact = sessions.filter((session) => session.title === needle)
    if (exact.length === 1) return { sessions, match: exact[0] }
    const prefixed = sessions.filter((session) => session.sessionId.startsWith(needle))
    if (prefixed.length === 1) return { sessions, match: prefixed[0] }
    const fuzzy = sessions.filter((session) => session.title.includes(needle))
    if (fuzzy.length === 1) return { sessions, match: fuzzy[0] }
    return { sessions, match: undefined, ambiguous: fuzzy.length > 1 ? fuzzy : undefined }
  }

  async commandBind(args, event) {
    const { sessions, match, ambiguous } = await this.sessionChoices(args)
    if (match === undefined) {
      if (ambiguous !== undefined) {
        await this.sendNotice({ chatId: event.chatId, text: `匹配到 ${ambiguous.length} 个会话，说得更具体一点：\n${renderChoices(ambiguous)}` })
        return
      }
      await this.sendNotice({ chatId: event.chatId, text: `没找到这个会话。可用的有：\n${renderChoices(sessions)}` })
      return
    }
    const bindings = await this.channel.request('listBindings', {})
    const existing = (bindings.bindings ?? []).find((item) => item.sessionId === match.sessionId)
    if (existing !== undefined) {
      const alive = await this.feishu.chatAlive(existing.chatId)
      if (alive === true) {
        await this.sendNotice({ chatId: event.chatId, text: `「${match.title}」已经绑在群 ${existing.name}（${existing.chatId}）上了。` })
        return
      }
      if (alive === null) {
        // Unknown is not gone: a rate limit or a blip must not spawn a twin group
        // and must not unbind a chat that is probably still there.
        log('chat-alive-unknown', { sessionId: match.sessionId, chatId: existing.chatId })
        await this.sendNotice({ chatId: event.chatId, text: `「${match.title}」已经绑在群 ${existing.name}（${existing.chatId}）上了，但这会儿问不到飞书那个群还在不在（限流或网络问题）。先不动它；确实要重建，用 /unbind 再 /bind。` })
        return
      }
      // alive === false: Feishu said the chat is gone — fall through and make a new one.
      log('chat-gone', { sessionId: match.sessionId, chatId: existing.chatId })
      // Close the old row before the new binding replaces it: the plugin skips
      // card updates and announcements for a DEAD row, so the dead chat stops
      // being written to in the window between here and /bind finishing.
      await this.channel.request('markChatDead', { sessionId: match.sessionId, reason: 'chat-gone' }).catch(() => {})
    }
    const chat = await this.feishu.createChat({ name: `DSH · ${match.title}`, ownerOpenId: this.config.ownerOpenId })
    this.count('createChat')
    await this.channel.request('bindSession', { sessionId: match.sessionId, chatId: chat.chatId, name: `DSH · ${match.title}` })
    await this.sendNotice({ chatId: event.chatId, text: `${chat.reused ? '已复用' : '已建'}群「DSH · ${match.title}」。到那个群里说话就行。` })
    await this.feishu.sendText(chat.chatId, `这个群接的是 DSH 会话「${match.title}」。直接发指令即可；/help 看命令。`)
    log('bound', { sessionId: match.sessionId, chatId: chat.chatId, reused: chat.reused === true })
  }

  async commandRebind(args, event) {
    const routed = await this.channel.request('resolveChat', { chatId: event.chatId })
    if (routed.unmapped === true) {
      await this.sendNotice({ chatId: event.chatId, text: '这个群还没绑过会话，用 `/bind`。' })
      return
    }
    const { match, sessions, ambiguous } = await this.sessionChoices(args)
    if (match === undefined) {
      await this.sendNotice({ chatId: event.chatId, text: `没找到唯一匹配的会话。\n${renderChoices(ambiguous ?? sessions)}` })
      return
    }
    await this.channel.request('bindSession', { sessionId: match.sessionId, chatId: event.chatId, name: `DSH · ${match.title}` })
    await this.sendNotice({ chatId: event.chatId, text: `这个群已改绑到「${match.title}」。` })
  }

  async commandUnbind(event) {
    const routed = await this.channel.request('resolveChat', { chatId: event.chatId })
    if (routed.unmapped === true) {
      await this.sendNotice({ chatId: event.chatId, text: '这个群本来就没绑。' })
      return
    }
    await this.channel.request('unbindSession', { sessionId: routed.sessionId })
    await this.sendNotice({ chatId: event.chatId, text: `已解除「${routed.sessionName}」的绑定。群留着，历史和群里的文件都还在。` })
  }

  async commandList(event) {
    const { sessions } = await this.channel.request('listSessions', {})
    const bindings = await this.channel.request('listBindings', {})
    const bound = new Map((bindings.bindings ?? []).map((item) => [item.sessionId, item]))
    const lines = sessions.map((session) => {
      const hit = bound.get(session.sessionId)
      const mark = hit === undefined ? '—' : (hit.state === 'closed' ? '群(已结束)' : '群')
      return choiceLine(session, ` · ${mark}`)
    })
    await this.sendNotice({ chatId: event.chatId, text: lines.length > 0 ? `会话：\n${lines.join('\n')}\n\n把某个会话绑到群：\`/bind <标题或 id 前 8 位>\`` : '没有可见的会话。' })
  }

  async commandNew(args, event) {
    const name = String(args ?? '').trim()
    if (name === '') {
      await this.sendNotice({ chatId: event.chatId, text: '用法：`/new <会话标题>`。会新建一个 DSH 会话和一个群。' })
      return
    }
    const created = await this.channel.request('createSession', { title: name })
    if (created.ok !== true) {
      await this.sendNotice({ chatId: event.chatId, text: `建会话失败：${created.error ?? '未知原因'}` })
      return
    }
    // Idempotent by name: createChat reuses an existing group of the same name.
    const chat = await this.feishu.createChat({ name: `DSH · ${name}`, ownerOpenId: this.config.ownerOpenId })
    this.count('createChat')
    await this.channel.request('bindSession', { sessionId: created.sessionId, chatId: chat.chatId, name: `DSH · ${name}` })
    await this.sendNotice({ chatId: event.chatId, text: `${chat.reused ? '已复用' : '已建'}群「DSH · ${name}」。` })
    await this.feishu.sendText(chat.chatId, `这个群接的是新会话「${name}」。`)
  }

  async commandStop(event) {
    const routed = await this.channel.request('resolveChat', { chatId: event.chatId })
    if (routed.unmapped === true) {
      await this.sendNotice({ chatId: event.chatId, text: '这个群还没绑会话。' })
      return
    }
    await this.channel.request('cancel', { sessionId: routed.sessionId })
    log('cancel-requested', { sessionId: routed.sessionId })
    await this.sendNotice({ chatId: event.chatId, text: '已请求停止当前回合。' })
  }

  async commandRename(args, event) {
    // 60 is Feishu's recommendation for a group name; trimming here means the
    // call never fails for a reason the user cannot see.
    const name = String(args ?? '').trim().slice(0, 60)
    if (name === '') {
      await this.sendNotice({ chatId: event.chatId, text: '用法：`/rename <新群名>`。同时改飞书群名和映射里的显示名，不改会话标题。' })
      return
    }
    const routed = await this.channel.request('resolveChat', { chatId: event.chatId })
    if (routed.unmapped === true) {
      await this.sendNotice({ chatId: event.chatId, text: '这个群还没绑会话。' })
      return
    }
    // The display name goes first and unconditionally: every card, notice and
    // resolveChat answer reads it, and a failed group rename must not cost it.
    const bound = await this.channel.request('renameBinding', { sessionId: routed.sessionId, name })
    if (bound?.ok !== true) {
      await this.sendNotice({ chatId: event.chatId, text: `映射里的名字没写进去（${bound?.error ?? '未知原因'}），群名也没改。` })
      return
    }
    let renamed = false
    let why = ''
    try {
      await this.feishu.updateChat(event.chatId, { name })
      renamed = true
      this.count('updateChat')
    } catch (error) {
      const code = feishuErrorCode(error)
      why = code === 232002 || code === 232016
        ? '，我不是这个群的管理员'
        : code === 230027
          ? '，应用缺 im:chat:update 权限（后台开完还要发版才生效）'
          : code === undefined ? '' : `（错误码 ${code}）`
      log('rename-chat-failed', { chatId: event.chatId, code, detail: String(error && error.message) })
    }
    await this.sendNotice({
      chatId: event.chatId,
      text: renamed
        ? `飞书群名和映射里的显示名都改成「${name}」了。`
        : `映射里的显示名改成「${name}」了；飞书群名没改成功${why}，要改请自己在群设置里改。`,
    })
  }

  /**
   * `/compact` — run the HOST command, never a prompt.
   *
   * `agent.followup('/compact')` would hand the model a line of text; the command
   * registry is the only thing that actually compacts. The host answers with
   * English (or with `unknown-command` when the deployment does not compose it),
   * so every path is translated here — the group never sees a raw code.
   */
  async commandCompact(args, event) {
    const routed = await this.channel.request('resolveChat', { chatId: event.chatId })
    if (routed.unmapped === true) {
      await this.sendNotice({ chatId: event.chatId, text: '这个群还没绑会话，没法压缩。' })
      return
    }
    // The host's /compact takes no arguments today; passing them through would just
    // come back as a usage error, so they are dropped with a note.
    const extra = String(args ?? '').trim()
    const result = await this.channel.request('runCommand', { sessionId: routed.sessionId, line: '/compact' })
      .catch((error) => ({ ok: false, error: String(error && error.message) }))
    log('compact-requested', { sessionId: routed.sessionId, ok: result?.ok === true, error: result?.error })
    await this.sendNotice({ chatId: event.chatId, text: compactOutcomeText(result, extra) })
  }

  async commandDelivery(args, event) {
    const word = String(args ?? '').trim()
    if (word === '') {
      const listing = await this.channel.request('deliveryLog', { limit: 10 })
      const rows = Array.isArray(listing?.entries) ? listing.entries : []
      if (rows.length === 0) {
        await this.sendNotice({ chatId: event.chatId, text: '投递账本还是空的。\n用法：`/delivery` 看最近 10 条；`/delivery retry <id>` 重发某条的文字。' })
        return
      }
      const lines = rows.map((row) => `- ${row.line}`)
      await this.sendNotice({
        chatId: event.chatId,
        text: ['最近 10 条投递（id 前缀 · 时间 · 状态 · 会话）', ...lines, '', '补发：`/delivery retry <id>`（只重发文字，不重跑工具）；`uncertain` 的条目要加 `--force`。'].join('\n'),
      })
      return
    }
    const parts = word.split(/\s+/)
    if (parts[0] !== 'retry' || parts[1] === undefined) {
      await this.sendNotice({ chatId: event.chatId, text: '用法：`/delivery` 看账本；`/delivery retry <id> [--force]` 重发文字。' })
      return
    }
    const force = parts.includes('--force')
    const result = await this.channel.request('retryDelivery', { messageId: parts[1], force }).catch((error) => ({ ok: false, error: String(error && error.message) }))
    const text = result?.ok === true
      ? '已把这条的文字重新投进会话（工具没有重跑）。'
      : result?.error === 'uncertain-needs-confirmation'
        ? '这条的结果不确定，补发可能让同一件事跑两遍；确认要发就加 `--force`。'
        : result?.error === 'already-delivered'
          ? '这条已经确认送达，不用补发。'
          : result?.error === 'ambiguous-id'
            ? `这个前缀对上 ${Array.isArray(result.candidates) ? result.candidates.length : '几'} 条，给长一点：${(result.candidates ?? []).map((id) => String(id).slice(0, 20)).join(', ')}`
            : result?.error === 'unknown-id'
              ? '账本里没有这个 id。只保留最近 7 天 / 500 条，更早的已经滚掉了（用 `/delivery` 看当前在的）。'
              : `补发失败：${result?.error ?? '未知原因'}`
    await this.sendNotice({ chatId: event.chatId, text })
  }

  async commandStatus(event) {
    const routed = await this.channel.request('resolveChat', { chatId: event.chatId })
    const card = this.cards.get(routed.sessionId ?? '')
    // Counters are the relay's own (`count()` on every Feishu call). Asking the
    // host for a `usage` method it does not implement used to make /status and
    // /diag answer nothing at all: the request rejected, dispatch threw, and the
    // only trace was one `dispatch-failed` line.
    const lines = [
      `飞书连接：${linkLine(this.feishu)}`,
      `本群会话：${routed.unmapped === true ? '未绑定' : labelWithId(routed.sessionName, routed.sessionId)}`,
      `进度卡：${card?.messageId ?? '无'}`,
      `本进程接口调用：${this.usage.calls} / 预警 ${this.config.quotaWarn}`,
      `去重表：${this.seen.size} 条 · 已丢弃过期事件 ${this.staleDropped} 条`,
    ]
    await this.sendNotice({ chatId: event.chatId, text: lines.join('\n') })
  }

  async commandSteer(args, event) {
    const text = String(args ?? '').trim()
    if (text === '') {
      await this.sendNotice({ chatId: event.chatId, text: '用法：`/steer <一句话>`。插进当前回合的下一步，而不是排到下一轮。' })
      return
    }
    const routed = await this.channel.request('resolveChat', { chatId: event.chatId })
    if (routed.unmapped === true) return this.sendNotice({ chatId: event.chatId, text: '这个群还没绑会话。' })
    const result = await this.channel.request('steer', { sessionId: routed.sessionId, text })
    await this.sendNotice({ chatId: event.chatId, text: result.ok === true ? '已插进当前回合的下一步。' : `没能插入：${result.error ?? '当前没有在跑的回合'}` })
  }

  async commandDiag(event) {
    const ping = await this.channel.request('ping', {}).catch((error) => ({ ok: false, error: String(error && error.message) }))
    const usage = { ...this.usage, warnAt: this.config.quotaWarn }
    await this.sendNotice({ chatId: event.chatId, text: `宿主：${ping.ok === true ? '通' : `不通（${ping.error}）`}\n飞书：${this.feishu.mode}\n调用：${JSON.stringify(usage)}` })
  }
}

/**
 * Turn one /compact outcome into a sentence a human can act on.
 *
 * The host speaks English ("Compacted 37 history items (~12000 tokens)") and its
 * failures are six named codes rendered as prose; neither belongs in a chat
 * unfiltered. `busy` is NOT a failure here — it is the normal state of a session
 * that is running, and retrying would only race it.
 */
export function compactOutcomeText(result, extra = '') {
  const suffix = extra === '' ? '' : '（这个版本不接受参数，已忽略）'
  if (result?.ok === true) {
    const text = String(result.text ?? '')
    const compacted = /Compacted (\d+) history items \(~(\d+) tokens\)/.exec(text)
    if (compacted !== null) {
      return `压完了，收掉 ${compacted[1]} 条历史（约 ${formatTokens(Number(compacted[2]))} tokens）${suffix}`
    }
    if (/No compactable history/i.test(text)) return '没有可压缩的历史——这段对话还太短。'
    return text === '' ? '压缩完成。' : `压缩完成：${text}`
  }
  if (result?.error === 'unknown-command' || result?.error === 'no-command-service') {
    // Just the fact. Naming plugins here once sent people to "enable" two rows
    // that the plugin list reported as disabled while /compact demonstrably worked.
    return '这台 DSH 没有 /compact 命令。'
  }
  if (result?.error === 'session/not-found' || result?.error === 'route-mismatch') {
    return '这个会话当前打不开，压不了。'
  }
  const detail = String(result?.text ?? '')
  if (/active compaction|not idle/i.test(detail)) return '这个会话正忙（正在跑，或已经在压缩），等它停下来再压。'
  if (/cancelled/i.test(detail)) return '这次压缩被取消了。'
  if (/changed before it could be replaced/i.test(detail)) return '历史在压缩过程中变了，没有替换，可以再试一次。'
  if (/useful summary/i.test(detail)) return '没能生成有用的摘要，历史没动。'
  if (/did not finish cleanly/i.test(detail)) return '压缩没干净收尾，历史可能变动了一部分，先看看会话再决定要不要重试。'
  if (/could not be saved/i.test(detail)) return '压完了，但会话没存下来。'
  return `压缩失败：${detail === '' ? (result?.error ?? '未知原因') : detail}`
}

function formatTokens(count) {
  if (!Number.isFinite(count)) return '?'
  return count >= 1000 ? `${Math.round(count / 100) / 10}k` : String(count)
}

function describeAttachment(resource, savedPath) {
  if (resource.type === 'image') return `[飞书图片] ${savedPath}\n（用 read_image 打开）`
  if (/\.gif$/i.test(resource.name)) return `[飞书动图] ${savedPath}\n（动图，可用 ffmpeg 抽帧成多张图再 read_image）`
  if (/\.(mp4|mov|webm|mkv)$/i.test(resource.name)) return `[飞书视频] ${savedPath}\n（视频无法直接读；需要理解内容请用 ffmpeg 抽帧）`
  return `[飞书文件 ${resource.name}] ${savedPath}`
}

function helpText() {
  return [
    '**命令**',
    '`/bind <会话名|id前8位>` 把一个会话绑到新群',
    '`/rebind <…>` 把当前群改绑到另一个会话',
    '`/unbind` 解除当前群的绑定（群不删）',
    '`/new <标题>` 新建会话 + 群',
    '`/list` 列会话与绑定状态',
    '`/stop` 停止当前回合',
    '`/steer <一句话>` 插进当前回合的下一步',
    '`/rename <新名>` 改飞书群名与映射显示名',
    '`/status` 连接态、当前会话、用量',
    '`/diag` 通链路自检',
    '`/delivery` 投递账本；`/delivery retry <id> [--force]` 补发文字',
    '`/compact` 压缩这个会话的历史（走宿主命令，不是发提示词）',
    '`/help` 这张表',
    '',
    '直接在群里发文字就是给会话下指令；丢图片/文件/视频进群就是给它材料。',
  ].join('\n')
}

// ------------------------------------------------------------------ entry point

async function main() {
  const config = loadConfig()
  const state = files()
  fs.mkdirSync(state.root, { recursive: true })

  const feishuMode = flags.get('feishu') ?? 'real'
  const hostMode = flags.get('host') ?? 'plugin'

  let channel
  let child
  if (hostMode === 'mock') {
    const entry = path.join(HERE, 'host.mock.mjs')
    const args = [entry]
    if (flags.get('fast') === 'true') args.push('--fast=true')
    child = spawn(process.execPath, args, {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => process.stderr.write(chunk))
    child.on('exit', (code) => {
      if (relay?.stopping === true) return
      log('mock-host-exit', { code })
      process.exit(code === 0 ? 0 : 1)
    })
    channel = new Channel({ input: child.stdout, output: child.stdin })
  } else {
    channel = new Channel({ input: process.stdin, output: process.stdout })
  }

  const feishu = createFeishu({
    mode: feishuMode,
    appId: config.appId,
    appSecret: config.appSecret,
    mockDir: state.mock,
    log,
  })

  const relay = new Relay({ config, feishu, channel })
  if (hostMode === 'mock') {
    // In mock mode our stdin is free for test frames; with a real plugin it is
    // the channel itself, and the plugin never sends `test` frames.
    relay.control = (frame) => process.stdout.write(encode(frame))
    const readTest = createReader((frame) => {
      if (frame.t === 'test') relay.handleTest(frame)
    }, (problem) => log('bad-test-frame', problem))
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', readTest)
  }
  const shutdown = async (code) => {
    if (relay.stopping) return
    relay.stopping = true
    try { await feishu.stop() } catch { /* best effort */ }
    try { child?.kill() } catch { /* best effort */ }
    process.exit(code)
  }
  process.on('SIGINT', () => void shutdown(0))
  process.on('SIGTERM', () => void shutdown(0))
  process.stdin.on('end', () => void shutdown(0))

  try {
    await relay.start()
  } catch (error) {
    const message = String(error && error.message)
    if (/app_secret|appId|99991663|99991661|tenant_access_token/i.test(message)) fail(EXIT_AUTH, 'auth-failed', { detail: message })
    fail(1, 'start-failed', { detail: message })
  }
}

// Exported for tests only: importing this module must not start a bridge, so
// main() runs only when this file is the process entry point.
export { Relay, renderChoices, short, choiceLine, rowLabel, labelWithId }

const isEntryPoint = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntryPoint) void main()
