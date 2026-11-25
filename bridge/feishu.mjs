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

/** Events the real client subscribes to. New-style card callbacks work over the long connection. */
export const SUBSCRIBED_EVENTS = ['im.message.receive_v1', 'card.action.trigger']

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
function createMockClient({ dir, log }) {
  const state = { chats: [], messages: [], nextChat: 1, nextMessage: 1 }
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
    async start() { record('start', {}) },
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
    async downloadResource({ messageId, fileKey, type, name }) {
      const target = path.join(dir, 'inbox', `${messageId}_${String(name).replace(/[^\w.-]/g, '_')}`)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, `mock-resource:${fileKey}:${type}`, 'utf8')
      record('downloadResource', { messageId, fileKey, type, target })
      return { path: target }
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
  return client
}

/** The real client, driven by the official SDK over a long connection. */
function createRealClient({ appId, appSecret, log }) {
  let sdk
  let base
  let ws
  const listeners = { onMessage: null, onCardAction: null }
  const seenTokens = new Set()

  const messageId = (response) => response?.data?.message_id ?? response?.message_id

  return {
    mode: 'real',
    async start() {
      sdk = await import('@larksuiteoapi/node-sdk')
      const Lark = sdk.default ?? sdk
      base = new Lark.Client({ appId, appSecret, domain: Lark.Domain?.Feishu })
      const dispatcher = new Lark.EventDispatcher({}).register({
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
      ws = new Lark.WSClient({ appId, appSecret, loggerLevel: Lark.LoggerLevel?.warn })
      await ws.start({ eventDispatcher: dispatcher })
      log?.('ws-connected', { appId })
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
      try {
        const info = await base.im.v1.chat.get({ path: { chat_id: chatId } })
        return info?.data?.chat_status !== 'dissolved'
      } catch {
        return false
      }
    },
    async downloadResource({ messageId: sourceMessageId, fileKey, type, name }) {
      const response = await base.im.v1.messageResource.get({
        path: { message_id: sourceMessageId, file_key: fileKey },
        params: { type },
      })
      const buffer = await response.getReadableStream()
      return { buffer, name }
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
  return createRealClient({ appId: options.appId, appSecret: options.appSecret, log: options.log })
}
