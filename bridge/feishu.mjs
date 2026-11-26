// The Feishu (Lark) client, in two implementations behind one interface.
//
// `mock` is a complete in-memory stand-in: it records every outbound call, keeps
// message and chat ids stable, and can be fed synthetic inbound events. `real`
// drives the official SDK over a WebSocket long connection, so no public IP,
// domain, certificate or port mapping is involved.
//
// Both expose the same ten methods, so the relay never branches on which one it
// holds except at construction.
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'

import { isAckEmoji, ACK_EMOJI } from '../lib/receipt.js'

/** Events the real client subscribes to. New-style card callbacks work over the long connection. */
export const SUBSCRIBED_EVENTS = ['im.message.receive_v1', 'card.action.trigger']

/**
 * The only Feishu error codes that mean "this chat is gone for good".
 *
 * 232006 chat not found, 232011 chat deleted, 99992356 chat dissolved. Everything
 * else — 99991400 rate limit, 1663 permission, a socket reset — says nothing about
 * the chat, and treating it as "gone" used to create twin groups and write into
 * dead chat ids.
 */
export const CHAT_GONE_CODES = Object.freeze([232006, 232011, 99992356])

/** Pull a numeric Feishu code out of any shape the SDK throws. */
export function feishuErrorCode(error) {
  const candidates = [error?.code, error?.response?.data?.code, error?.data?.code, error?.error?.code]
  for (const value of candidates) {
    const code = Number(value)
    if (Number.isFinite(code)) return code
  }
  return undefined
}

/**
 * Three-state chat probe.
 * @param {{status?: string, error?: any}} input response status, or the thrown error.
 * @returns {boolean|null} true = the chat is there; false = Feishu said it is gone
 *   (safe to drop the binding); null = unknown (keep the binding, do not rebuild).
 */
export function chatAliveVerdict({ status, error }) {
  if (error === undefined) return status === 'dissolved' ? false : true
  const code = feishuErrorCode(error)
  if (code !== undefined && CHAT_GONE_CODES.includes(code)) return false
  return null
}

/**
 * Classify a `tenant_access_token/internal` response.
 *
 * Needed because the long-connection handshake is NOT a credential check: Feishu
 * completes it for a fabricated app_id, so `ws-connected` and `ready` used to be
 * emitted for credentials that could never send a single message.
 * @param {any} response body of the token call.
 */
export function tokenVerdict(response) {
  const raw = response?.code ?? response?.data?.code
  const code = Number(raw)
  const token = response?.tenant_access_token ?? response?.data?.tenant_access_token
  const message = String(response?.msg ?? response?.data?.msg ?? '')
  if (code === 0) {
    if (typeof token === 'string' && token !== '') return { ok: true, kind: 'verified' }
    return { ok: false, kind: 'rejected', detail: 'tenant_access_token/internal returned no token' }
  }
  const shown = Number.isFinite(code) ? String(code) : String(raw ?? '?')
  return { ok: false, kind: 'rejected', detail: `tenant_access_token/internal code ${shown}${message === '' ? '' : `: ${message}`}` }
}

/**
 * Run one credential probe and classify the outcome.
 * @param {() => Promise<any>} probe performs the light authenticated call.
 * @returns {Promise<{ok: boolean, kind: string, detail?: string}>} `kind` is
 *   `verified` / `rejected` (Feishu refused the credential) / `unreachable`
 *   (the call never got an answer — a transient condition, not a verdict).
 */
export async function verifyCredentialWith(probe) {
  let response
  try {
    response = await probe()
  } catch (error) {
    return { ok: false, kind: 'unreachable', detail: String(error?.message ?? error) }
  }
  return tokenVerdict(response)
}

/**
 * The relay's stop decision for a credential probe result.
 *
 * `auth: true` means the credential itself was refused — a restart cannot fix it,
 * so the relay exits with its non-retryable auth code. `auth: false` is a probe
 * that never got an answer (network, DNS, timeout): transient, so the exit stays
 * retryable and the plugin's backoff loop may try again.
 * @param {{ok: boolean, kind: string, detail?: string}|undefined} credential
 * @returns {{auth: boolean, reason: string}|undefined} stop decision, or undefined to continue.
 */
export function credentialStopVerdict(credential) {
  if (credential === undefined || credential.ok === true) return undefined
  if (credential.kind === 'rejected') return { auth: true, reason: 'credential-invalid' }
  return { auth: false, reason: 'credential-unreachable' }
}

/**
 * The extension a byte signature names, or undefined when nothing matches.
 *
 * Feishu hands back whatever the sender uploaded, so a phone photo can arrive as
 * WebP while the message calls it `.png`. The bytes are the authority.
 * @param {Buffer} bytes the first handful of bytes is enough.
 * @returns {string|undefined} `.png` / `.jpg` / `.gif` / `.webp`
 */
export function sniffExtension(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4) return undefined
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return '.png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return '.jpg'
  const head = bytes.subarray(0, 6).toString('latin1')
  if (head.startsWith('GIF8')) return '.gif'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return '.webp'
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('latin1') === '%PDF') return '.pdf'
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return '.zip'
  return undefined
}

/** Map a `content-type` header to an extension, when it names one we know. */
export function extensionForContentType(contentType) {
  const value = String(contentType ?? '').toLowerCase()
  if (value === '') return undefined
  if (value.includes('image/png')) return '.png'
  if (value.includes('image/jpeg') || value.includes('image/jpg')) return '.jpg'
  if (value.includes('image/gif')) return '.gif'
  if (value.includes('image/webp')) return '.webp'
  if (value.includes('application/pdf')) return '.pdf'
  if (value.includes('application/zip')) return '.zip'
  return undefined
}

/**
 * The name an attachment should be written under.
 *
 * Only the magic bytes may overrule the sender's own extension:
 *  - bytes recognised -> that is the extension (`photo.png` that is really a JPEG
 *    becomes `photo.jpg`, and the disagreement is reported);
 *  - bytes unrecognised -> keep the name the message carried (`notes.txt` stays
 *    `notes.txt`);
 *  - no extension at all -> `.bin`.
 *
 * `content-type` never names the file. Feishu labelled a WebP as `image/png` on
 * the day this was written; it is recorded for the log and nothing else.
 *
 * Renaming is not a safety measure here: `lib/fileguard.js` decides what may be
 * sent by PATH (workspace subtree, `~/.ssh` refused), not by extension. Turning a
 * readable `notes.txt` into `notes.bin` protects nothing and makes the file
 * harder for every other tool to open.
 *
 * @param {{name?: string, contentType?: string, bytes?: Buffer}} input
 * @returns {{fileName: string, extension: string, source: string, declared: string,
 *   mismatched: boolean, contentType: string|null, headerAgrees: boolean|null}}
 */
export function attachmentName({ name, contentType, bytes } = {}) {
  const raw = String(name ?? 'file')
  const declared = path.extname(raw).toLowerCase()
  const byMagic = sniffExtension(bytes)
  const extension = byMagic ?? (declared !== '' ? declared : '.bin')
  const source = byMagic !== undefined ? 'magic' : declared !== '' ? 'declared' : 'fallback'
  const stem = path.basename(raw, path.extname(raw)).replace(/[^\w.-]/g, '_') || 'file'
  const byHeader = extensionForContentType(contentType)
  return {
    fileName: `${stem}${extension}`,
    extension,
    source,
    declared: declared === '' ? '(none)' : declared,
    mismatched: declared !== '' && declared !== extension,
    contentType: contentType ?? null,
    // Recorded, never acted on: null when the header names nothing we know.
    headerAgrees: byHeader === undefined ? null : byHeader === extension,
  }
}

/** Refuse anything that is not one of the three documented acknowledgement emojis. */
export function assertAckEmoji(emoji) {
  if (!isAckEmoji(emoji)) {
    // Fail here, loudly, instead of sending it and getting a `231001` back that
    // reads like a permissions problem.
    throw new Error(`feishu: "${String(emoji)}" is not an acknowledgement emoji (expected one of ${ACK_EMOJI.join(', ')})`)
  }
  return emoji
}

/**
 * Read a download response into ONE Buffer.
 *
 * The SDK hands back a stream (`getReadableStream()` resolves to the HTTP
 * response); treating that object as bytes is what put
 * `The "data" argument must be of type string or an instance of Buffer ...
 * Received an instance of IncomingMessage` in front of the user.
 *
 * Accepted shapes: Buffer / TypedArray / ArrayBuffer, something with
 * `arrayBuffer()` or `buffer()`, or a Node readable stream (async-iterated).
 * A declared `content-length` that disagrees with the bytes received is logged:
 * a truncated body that "succeeded" is how a file arrives corrupt.
 *
 * @param {{stream?: any, buffer?: any, declaredBytes?: number}|any} result
 * @param {{log?: (event: string, detail?: object) => void, messageId?: string, type?: string}} [context]
 * @returns {Promise<Buffer>}
 */
export async function resourceBuffer(result, context = {}) {
  // Bytes first. A Buffer or TypedArray HAS a `.buffer` property (its backing
  // store), so reading `result.buffer` before checking the shape hands back the
  // whole 8 KB pool instead of the payload.
  if (Buffer.isBuffer(result)) return result
  if (ArrayBuffer.isView(result)) return Buffer.from(result.buffer, result.byteOffset, result.byteLength)
  if (result instanceof ArrayBuffer) return Buffer.from(result)
  const source = result?.stream ?? result?.buffer ?? result
  if (source === undefined || source === null) throw new Error('飞书没有返回内容')
  if (Buffer.isBuffer(source)) return source
  if (ArrayBuffer.isView(source)) return Buffer.from(source.buffer, source.byteOffset, source.byteLength)
  if (source instanceof ArrayBuffer) return Buffer.from(source)
  if (typeof source.arrayBuffer === 'function') return Buffer.from(await source.arrayBuffer())
  if (typeof source.buffer === 'function') return Buffer.from(await source.buffer())

  const readable = typeof source.pipe === 'function' || typeof source[Symbol.asyncIterator] === 'function'
  if (!readable) throw new Error(`下载返回的类型无法识别（${Object.prototype.toString.call(source)}）`)

  const chunks = []
  let bytes = 0
  for await (const chunk of source) {
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    chunks.push(piece)
    bytes += piece.length
  }
  if (bytes === 0) throw new Error('飞书返回了空内容')
  const declared = Number(result?.declaredBytes ?? source?.headers?.['content-length'])
  if (Number.isFinite(declared) && declared !== bytes) {
    context.log?.('resource-length-mismatch', { messageId: context.messageId, type: context.type, declared, bytes })
  }
  return Buffer.concat(chunks, bytes)
}

/**
 * An SDK logger that writes to stderr.
 *
 * The SDK's default logger prints `[info]: [...]` to stdout, and stdout is this
 * process's NDJSON channel — those lines arrived at the host as `bad-frame`.
 */
export function createStderrSdkLogger() {
  const render = (value) => {
    try {
      return typeof value === 'string' ? value : JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  const write = (level) => (...args) => {
    try {
      process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), side: 'sdk', level, args: args.map(render) })}\n`)
    } catch { /* logging must never break the bridge */ }
  }
  return { error: write('error'), warn: write('warn'), info: write('info'), debug: write('debug'), trace: write('trace') }
}

/**
 * Normalize one Feishu message event into the shape the relay routes.
 * @param {any} data raw event payload.
 * @returns {{messageId: string, chatId: string, chatType: string, senderOpenId: string, createTimeMs: number, text: string, resources: {fileKey: string, type: string, name: string}[], raw: any} | null}
 */
export function normalizeInbound(data) {
  const message = data?.message ?? data?.event?.message
  const sender = data?.sender ?? data?.event?.sender
  if (message === undefined || message === null) return null
  const messageId = typeof message.message_id === 'string' ? message.message_id : ''
  const chatId = typeof message.chat_id === 'string' ? message.chat_id : ''
  const openId = sender?.sender_id?.open_id ?? ''
  if (messageId === '' || chatId === '') return null
  const createTime = Number(message.create_time)
  const resources = []
  let text = ''
  let unsupported
  const messageType = String(message.message_type ?? '')
  const content = parseContent(message.content)
  if (messageType === 'text') text = String(content.text ?? '')
  else if (messageType === 'post') text = flattenPost(content)
  else if (messageType === 'image') {
    resources.push({ fileKey: String(content.image_key ?? ''), type: 'image', name: 'image.png' })
    text = '[图片]'
  } else if (messageType === 'file') {
    resources.push({ fileKey: String(content.file_key ?? ''), type: 'file', name: String(content.file_name ?? 'file') })
    text = `[文件 ${String(content.file_name ?? '')}]`
  } else if (messageType === 'media') {
    resources.push({ fileKey: String(content.file_key ?? ''), type: 'file', name: String(content.file_name ?? 'media.mp4') })
    text = `[视频 ${String(content.file_name ?? '')}]`
  } else if (messageType === 'audio') {
    // Voice is out of scope by the user's decision. The relay answers with a
    // fixed refusal instead of silently swallowing it: on a phone a voice note is
    // one gesture away, and silence reads as "it is listening".
    text = ''
    unsupported = 'audio'
  } else if (messageType === 'merge_forward') {
    // The content of a merged-forward message is the fixed string
    // "Merged and Forwarded Message" — not JSON. Its children live behind a
    // second call (GET /open-apis/im/v1/messages/:id, matched by
    // `upper_message_id`) plus the group-message permission this app does not
    // hold, and files inside can never be downloaded (234043). Say that,
    // instead of handing the model a bare type name.
    text = '[合并转发] 这是一条合并转发，我读不到里面的内容——请逐条转发，或把文字复制过来。'
  } else {
    text = `[${messageType || '未知消息'}]`
  }
  return {
    messageId,
    chatId,
    chatType: String(message.chat_type ?? ''),
    senderOpenId: openId,
    createTimeMs: Number.isFinite(createTime) ? createTime : Date.now(),
    text: text.trim(),
    resources: resources.filter((item) => item.fileKey !== ''),
    unsupported,
    raw: data,
  }
}

function parseContent(raw) {
  if (typeof raw !== 'string' || raw === '') return {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

function flattenPost(content) {
  const blocks = content?.content ?? content?.post?.content ?? []
  const lines = []
  for (const paragraph of Array.isArray(blocks) ? blocks : []) {
    const parts = []
    for (const node of Array.isArray(paragraph) ? paragraph : []) {
      if (typeof node?.text === 'string') parts.push(node.text)
      if (typeof node?.href === 'string') parts.push(node.href)
    }
    if (parts.length > 0) lines.push(parts.join(''))
  }
  return lines.join('\n')
}

/**
 * Normalize one card callback into the shape the relay dispatches.
 * @param {any} data raw callback payload.
 */
export function normalizeCardAction(data) {
  const event = data?.event ?? data
  return {
    openId: event?.operator?.open_id ?? '',
    chatId: event?.context?.open_chat_id ?? '',
    messageId: event?.context?.open_message_id ?? '',
    value: event?.action?.value ?? null,
    formValue: event?.action?.form_value ?? null,
  }
}

/** The in-memory client. */
/**
 * What the long connection looks like right now.
 *
 * "Connected" is not a boolean anyone can own: the SDK reconnects forever on its
 * own (`autoReconnect`, two minute interval, unlimited count), so the honest answer
 * is a question about the last two events it reported. Two processes sharing one
 * App ID kick each other every two minutes — both keep answering, both look fine in
 * a log, and only a reconnect count makes it visible.
 * @param {{connectedAt?: number, disconnectedAt?: number, reconnects?: number, lastError?: string}} link
 * @param {number} [now]
 */
export function linkVerdict(link, now = Date.now()) {
  const connectedAt = Number(link?.connectedAt ?? 0)
  const disconnectedAt = Number(link?.disconnectedAt ?? 0)
  const reconnects = Number(link?.reconnects ?? 0)
  const connected = connectedAt > 0 && connectedAt >= disconnectedAt
  return {
    connected,
    everConnected: connectedAt > 0,
    reconnects,
    disconnectedAt,
    downForMs: connected ? 0 : (disconnectedAt === 0 ? 0 : Math.max(0, now - disconnectedAt)),
    lastError: String(link?.lastError ?? ''),
  }
}

function createMockClient({ dir, log }) {
  const state = { chats: [], messages: [], nextChat: 1, nextMessage: 1 }
  // Test-only: what the next download hands back (bytes + declared content-type).
  const resource = { bytes: undefined, contentType: undefined }
  const listeners = { onMessage: null, onCardAction: null }
  fs.mkdirSync(dir, { recursive: true })

  const persist = () => {
    fs.writeFileSync(path.join(dir, 'chats.json'), `${JSON.stringify(state.chats, null, 2)}\n`, 'utf8')
    fs.writeFileSync(path.join(dir, 'messages.json'), `${JSON.stringify(state.messages, null, 2)}\n`, 'utf8')
  }

  const record = (kind, detail) => {
    const line = `${JSON.stringify({ at: new Date().toISOString(), kind, ...detail })}\n`
    fs.appendFileSync(path.join(dir, 'mock-feishu.log'), line, 'utf8')
    log?.(`mock-${kind}`, detail)
  }

  const client = {
    mode: 'mock',
    /** The mock never drops: it has no socket, and pretending otherwise helps nobody. */
    linkState() { return { connected: true, everConnected: true, reconnects: 0, disconnectedAt: 0, lastError: '' } },
    async start() { record('start', {}) },
    /** The mock cannot have invalid credentials; the relay's real path is unchanged. */
    async verifyCredentials() { return { ok: true, kind: 'mock' } },
    async stop() { record('stop', {}) },
    async sendText(chatId, text) {
      const messageId = `om_mock_${state.nextMessage++}`
      state.messages.push({ messageId, chatId, kind: 'text', text })
      record('sendText', { chatId, messageId, bytes: Buffer.byteLength(text, 'utf8') })
      persist()
      return { messageId }
    },
    async sendCard(chatId, card) {
      const messageId = `om_mock_${state.nextMessage++}`
      state.messages.push({ messageId, chatId, kind: 'card', card })
      record('sendCard', { chatId, messageId })
      persist()
      return { messageId }
    },
    async patchCard(messageId, card) {
      const message = state.messages.find((item) => item.messageId === messageId)
      if (message === undefined) throw new Error(`mock: no message ${messageId}`)
      message.card = card
      message.patched = (message.patched ?? 0) + 1
      record('patchCard', { messageId, patches: message.patched })
      persist()
    },
    async createChat({ name, ownerOpenId }) {
      const existing = state.chats.find((chat) => chat.name === name)
      if (existing !== undefined) return { chatId: existing.chatId, reused: true }
      const chat = { chatId: `oc_mock_${state.nextChat++}`, name, ownerOpenId, members: [ownerOpenId] }
      state.chats.push(chat)
      record('createChat', { chatId: chat.chatId, name })
      persist()
      return { chatId: chat.chatId, reused: false }
    },
    async listChats() { return { chats: state.chats.map(({ chatId, name }) => ({ chatId, name })) } },
    async chatAlive(chatId) { return state.chats.some((chat) => chat.chatId === chatId) },
    /** Acknowledge the user's own message with one of the three emojis. */
    async react(messageId, emoji) {
      assertAckEmoji(emoji)
      const reactionId = `re_mock_${state.nextMessage++}`
      state.reactions = state.reactions ?? []
      state.reactions.push({ messageId, emoji, reactionId })
      record('react', { messageId, emoji, reactionId })
      return { reactionId }
    },
    async unreact(messageId, reactionId) {
      if (state.reactions !== undefined) {
        state.reactions = state.reactions.filter((item) => !(item.messageId === messageId && item.reactionId === reactionId))
      }
      record('unreact', { messageId, reactionId })
    },
    /** Rename the group. The mock keeps chats in `state`, so tests can assert it. */
    async updateChat(chatId, { name }) {
      const chat = state.chats.find((item) => item.chatId === chatId)
      if (chat === undefined) throw Object.assign(new Error(`mock: no chat ${chatId}`), { code: 232006 })
      chat.name = name
      record('updateChat', { chatId, name })
      persist()
      return { ok: true }
    },
    /**
     * Hand back a READABLE STREAM, like the real client does.
     *
     * It used to write the file itself and return `{ path }`, which meant the
     * relay's "drain the response" path was never exercised in any test — and the
     * live run then handed an IncomingMessage to `writeFileSync`.
     */
    async downloadResource({ messageId, fileKey, type, name }) {
      const body = resource.bytes ?? Buffer.from(`mock-resource:${fileKey}:${type}`, 'utf8')
      record('downloadResource', { messageId, fileKey, type, bytes: body.length })
      // Two chunks, so a consumer that forgets to concatenate gets caught.
      const half = Math.max(1, Math.floor(body.length / 2))
      const stream = Readable.from([body.subarray(0, half), body.subarray(half)])
      stream.headers = {
        'content-length': String(body.length),
        ...(resource.contentType === undefined ? {} : { 'content-type': resource.contentType }),
      }
      return { stream, name, contentType: stream.headers['content-type'], declaredBytes: body.length }
    },
    async sendFile(chatId, filePath, name) {
      const messageId = `om_mock_${state.nextMessage++}`
      state.messages.push({ messageId, chatId, kind: 'file', name, filePath })
      record('sendFile', { chatId, messageId, name })
      persist()
      return { messageId }
    },
    /** Feed a synthetic inbound message event (mock only). */
    inject({ event, value }) {
      if (event === 'card.action.trigger') {
        listeners.onCardAction?.(value ?? {})
        return
      }
      listeners.onMessage?.(value ?? {})
    },
    /** Raw state, for assertions. */
    dump() { return state },
  }
  client.__setListeners = (next) => Object.assign(listeners, next)
  client.__setResource = (next) => Object.assign(resource, next)
  return client
}

/** The real client, driven by the official SDK over a long connection. */
function createRealClient({ appId, appSecret, log, __base }) {
  let sdk
  // `__base` is a test-only seam: an injected transport of the same shape as the
  // SDK client, so the request/verdict paths can be exercised without a socket.
  let base = __base
  let ws
  const listeners = { onMessage: null, onCardAction: null }
  const seenTokens = new Set()
  /** Last connect / disconnect, and how many times the SDK has reconnected. */
  const link = { connectedAt: 0, disconnectedAt: 0, reconnects: 0, lastError: '' }

  const messageId = (response) => response?.data?.message_id ?? response?.message_id

  return {
    mode: 'real',
    async start() {
      if (base !== undefined) {
        log?.('transport-injected', {})
        return
      }
      sdk = await import('@larksuiteoapi/node-sdk')
      const Lark = sdk.default ?? sdk
      // Everything the SDK logs goes to stderr: stdout is the NDJSON channel, and
      // an `[info]: [...]` line on it reads to the host as a bad frame.
      const logger = createStderrSdkLogger()
      base = new Lark.Client({ appId, appSecret, domain: Lark.Domain?.Feishu, logger, loggerLevel: Lark.LoggerLevel?.warn })
      const dispatcher = new Lark.EventDispatcher({ logger, loggerLevel: Lark.LoggerLevel?.warn }).register({
        'im.message.receive_v1': async (data) => {
          // Acknowledge fast: the long-connection window is 3 seconds and a slow
          // handler makes Feishu retry the same event (15s/5m/1h/6h).
          listeners.onMessage?.(data)
          return undefined
        },
        'card.action.trigger': async (data) => {
          listeners.onCardAction?.(data)
          // The callback response must arrive within 3 seconds; return a toast
          // immediately and let the slow work happen out of band.
          return { toast: { type: 'info', content: '已收到' } }
        },
      })
      ws = new Lark.WSClient({
        appId, appSecret, logger, loggerLevel: Lark.LoggerLevel?.warn,
        // The SDK reconnects on its own (`autoReconnect`, 2 minute interval, forever),
        // so a client that can only open does not need a state machine — but a user
        // DOES need to see a link that keeps dropping. Two processes on one App ID
        // kick each other every two minutes and both look healthy from the outside;
        // these callbacks are what makes that visible in `/status`.
        onReady() { link.connectedAt = Date.now() },
        onReconnecting() {
          link.disconnectedAt = Date.now()
          log?.('ws-disconnected', { appId })
        },
        onReconnected() {
          link.reconnects += 1
          link.connectedAt = Date.now()
          log?.('ws-reconnected', { appId, reconnects: link.reconnects })
        },
        onError(error) {
          link.lastError = String(error && error.message ? error.message : error)
          log?.('ws-error', { appId, detail: link.lastError })
        },
      })
      await ws.start({ eventDispatcher: dispatcher })
      // A fresh client: the last link died with the previous process, and claiming
      // otherwise would hide exactly the restart the user should notice.
      if (link.connectedAt === 0) link.connectedAt = Date.now()
      link.disconnectedAt = 0
      link.reconnects = 0
      log?.('ws-connected', { appId })
    },
    /** What `/status` prints about the long connection; see `linkVerdict`. */
    linkState() {
      return linkVerdict(link)
    },
    /**
     * Prove the credential with one light authenticated call.
     *
     * `ws-connected` is not evidence: Feishu completes the handshake for a
     * fabricated app_id, so the bridge used to announce `ready` with credentials
     * that could never send anything, and only the first message exposed it.
     */
    async verifyCredentials() {
      if (typeof base?.request !== 'function') return { ok: false, kind: 'unreachable', detail: 'SDK client exposes no request() to probe with' }
      return verifyCredentialWith(() => base.request({
        method: 'POST',
        url: '/open-apis/auth/v3/tenant_access_token/internal',
        data: { app_id: appId, app_secret: appSecret },
      }))
    },
    async stop() {
      try { await ws?.close?.() } catch { /* best effort */ }
    },
    __setListeners(next) { Object.assign(listeners, next) },
    async sendText(chatId, text) {
      const response = await base.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) },
      })
      return { messageId: messageId(response) }
    },
    async sendCard(chatId, card) {
      const response = await base.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card) },
      })
      return { messageId: messageId(response) }
    },
    async patchCard(cardMessageId, card) {
      await base.im.v1.message.patch({
        path: { message_id: cardMessageId },
        data: { content: JSON.stringify(card) },
      })
    },
    async createChat({ name, ownerOpenId }) {
      // Idempotent by name: a retry after a timeout must not create a twin.
      const listed = await base.im.v1.chat.list({ params: { page_size: 100 } })
      const hit = (listed?.data?.items ?? []).find((item) => item.name === name)
      if (hit !== undefined) return { chatId: hit.chat_id, reused: true }
      const response = await base.im.v1.chat.create({
        params: { user_id_type: 'open_id', set_bot_manager: true },
        data: { name, chat_mode: 'group', chat_type: 'private', user_id_list: [ownerOpenId] },
      })
      return { chatId: response?.data?.chat_id ?? '', reused: false }
    },
    async listChats() {
      const listed = await base.im.v1.chat.list({ params: { page_size: 100 } })
      return { chats: (listed?.data?.items ?? []).map((item) => ({ chatId: item.chat_id, name: item.name })) }
    },
    async chatAlive(chatId) {
      let info
      try {
        info = await base.im.v1.chat.get({ path: { chat_id: chatId } })
      } catch (error) {
        // Only a "gone" code means gone; a rate limit or a blip is not a verdict.
        return chatAliveVerdict({ error })
      }
      return chatAliveVerdict({ status: info?.data?.chat_status })
    },
    /**
     * PUT /open-apis/im/v1/chats/:chat_id — only `name`; a field that is not sent
     * is not updated, so the avatar and description are left alone.
     *
     * Scope: `im:chat:update` OR `im:chat`. Creating a group already needs
     * `im:chat`, and the live app answered code 0 on 2026-11-26 with its existing
     * scope, so nothing new has to be applied for.
     */
    async updateChat(chatId, { name }) {
      await base.im.v1.chat.update({ path: { chat_id: chatId }, data: { name } })
      return { ok: true }
    },
    /** Acknowledge the user's own message with one of the three emojis. */
    async react(messageId, emoji) {
      assertAckEmoji(emoji)
      const response = await base.im.v1.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emoji } },
      })
      return { reactionId: response?.data?.reaction_id }
    },
    async unreact(messageId, reactionId) {
      await base.im.v1.messageReaction.delete({ path: { message_id: messageId, reaction_id: reactionId } })
    },
    async downloadResource({ messageId: sourceMessageId, fileKey, type, name }) {
      const response = await base.im.v1.messageResource.get({
        path: { message_id: sourceMessageId, file_key: fileKey },
        params: { type },
      })
      // `getReadableStream()` resolves to the HTTP response (an IncomingMessage).
      // Returning it as `buffer` is what put "Received an instance of
      // IncomingMessage" in front of the user: the caller wrote a stream to disk.
      const stream = await response.getReadableStream()
      const declared = Number(stream?.headers?.['content-length'] ?? Number.NaN)
      // The body's own declaration; only consulted after the magic bytes fail.
      const contentType = stream?.headers?.['content-type']
      return { stream, name, contentType, declaredBytes: Number.isFinite(declared) ? declared : undefined }
    },
    async sendFile(chatId, filePath) {
      const upload = await base.im.v1.file.create({ data: { file_type: 'stream', file_name: path.basename(filePath), file: fs.createReadStream(filePath) } })
      const response = await base.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: chatId, msg_type: 'file', content: JSON.stringify({ file_key: upload?.data?.file_key }) },
      })
      return { messageId: messageId(response) }
    },
  }
}

/**
 * Build a client.
 * @param {{mode: 'mock'|'real', appId?: string, appSecret?: string, mockDir?: string, log?: (event: string, detail?: object) => void}} options
 */
export function createFeishu(options) {
  if (options.mode === 'mock') return createMockClient({ dir: options.mockDir, log: options.log })
  if (options.appId === undefined || options.appSecret === undefined) {
    throw new Error('feishu: appId and appSecret are required in real mode')
  }
  return createRealClient({ appId: options.appId, appSecret: options.appSecret, log: options.log, __base: options.__base })
}
