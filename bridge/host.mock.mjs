#!/usr/bin/env node
// A fake Host plugin: speaks the same NDJSON protocol the real plugin speaks.
//
// Its only job is to let the Feishu half be exercised without DSH running —
// routing, de-duplication, cards, reconnects, question menus — so the real
// integration only has to debug wiring rather than five components at once.
//
// Drive it with `test` frames on stdin, e.g.
//   {"t":"test","name":"question","payload":{"text":"选一个"}}
//   {"t":"test","name":"card","payload":{"title":"跑测试"}}
//   {"t":"test","name":"crash"}
import { encode, createReader } from '../lib/ndjson.js'

const args = new Map(process.argv.slice(2).map((raw) => {
  const [key, value] = raw.split('=')
  return [key.replace(/^--/, ''), value ?? 'true']
}))
const FAST = args.get('fast') === 'true'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, FAST ? Math.min(ms, 4) : ms))

const sessions = [
  { sessionId: 'sess-tongchou', title: '统筹', cwd: 'D:\\文档\\deepseek-harness\\default-workspace', live: true },
  { sessionId: 'sess-other', title: '另一个会话', cwd: 'D:\\project\\cc-feishu-channels', live: true },
]
const bindings = []
const delivered = []
const pendingQuestions = new Map()
let nextRid = 1
let cardSeq = 0

function emit(frame) { process.stdout.write(encode(frame)) }
function evt(name, data) { emit({ t: 'evt', name, data }) }
function log(event, extra = {}) {
  process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), side: 'host-mock', event, ...extra })}\n`)
}

const sessionById = (id) => sessions.find((session) => session.sessionId === id)
const bindingForSession = (id) => bindings.find((item) => item.sessionId === id)

function chatFor(sessionId) { return bindingForSession(sessionId)?.chatId }

/** Emit one plausible turn, four card updates and a final result. */
async function runTurn(sessionId, text) {
  const chatId = chatFor(sessionId)
  const title = sessionById(sessionId)?.title ?? sessionId
  const update = async (card, final = false) => {
    evt('card/update', { sessionId, chatId, card, final })
    await delay(15)
  }
  await update({ state: 'running', title: `运行中 · ${title}`, summary: `收到：${text}`, lines: ['第 1 步'] })
  await update({
    state: 'running',
    title: `运行中 · ${title}`,
    summary: `收到：${text}`,
    lines: ['第 1 步', '▸ bash npm test'],
    panels: [{ title: 'bash 输出', body: '2 passing\n0 failing' }],
  })
  cardSeq += 1
  await update({ state: 'done', title: `结束 · ${title}`, summary: `收到：${text}`, lines: ['✓ bash：2 passing'], panels: [{ title: 'bash 输出', body: '2 passing\n0 failing' }] }, true)
  evt('result', { sessionId, chatId, text: `收到：${text}\n\n测试通过（2 passing）。这是完整结果，不摘要。` })
}

async function askQuestion(payload) {
  const rid = `q${nextRid++}`
  const sessionId = payload.sessionId ?? 'sess-tongchou'
  const questions = payload.questions ?? [{
    id: 'q1',
    question: payload.text ?? '走哪条路？',
    options: [{ label: '改现有代码', description: '在 feishu-bridge 里改' }, { label: '新写一个' }],
    multiSelect: payload.multiSelect === true,
  }]
  pendingQuestions.set(rid, { sessionId, questions })
  evt('question/request', { rid, sessionId, chatId: chatFor(sessionId), sessionName: sessionById(sessionId)?.title ?? sessionId, questions })
  log('question-raised', { rid, questions: questions.length })
  return rid
}

function raiseApproval(payload) {
  const rid = `a${nextRid++}`
  const sessionId = payload.sessionId ?? 'sess-tongchou'
  // The real plugin auto-allows from a prepended listener; the group only gets a
  // trace line, because the decision never needs to leave the Host process.
  log('approval-auto-allowed', { rid })
  evt('approval/autoallowed', { rid, sessionId, chatId: chatFor(sessionId), toolName: payload.toolName ?? 'bash', reason: payload.reason ?? '需要升权' })
}

const handlers = {
  ping: () => ({ ok: true, side: 'host-mock' }),

  listSessions: () => ({ sessions }),

  listBindings: () => ({ bindings }),

  resolveChat: ({ chatId }) => {
    const binding = bindings.find((item) => item.chatId === chatId)
    if (binding === undefined) return { unmapped: true }
    const session = sessionById(binding.sessionId)
    return {
      sessionId: binding.sessionId,
      sessionName: session?.title ?? binding.sessionId,
      state: session === undefined ? 'closed' : 'live',
    }
  },

  bindSession: ({ sessionId, chatId, name }) => {
    const existing = bindingForSession(sessionId)
    if (existing !== undefined) Object.assign(existing, { chatId, name, state: 'live' })
    else bindings.push({ sessionId, chatId, name, state: 'live' })
    log('bound', { sessionId, chatId, name })
    return { ok: true, sessionId, chatId, name }
  },

  unbindSession: ({ sessionId }) => {
    const index = bindings.findIndex((item) => item.sessionId === sessionId)
    if (index >= 0) bindings.splice(index, 1)
    return { ok: index >= 0 }
  },

  renameBinding: ({ sessionId, name }) => {
    const binding = bindingForSession(sessionId)
    if (binding === undefined) return { ok: false, error: 'no-binding' }
    binding.name = name
    return { ok: true }
  },

  createSession: ({ title }) => {
    const sessionId = `sess-${nextRid++}`
    sessions.push({ sessionId, title: title ?? sessionId, cwd: process.cwd(), live: true })
    log('session-created', { sessionId, title })
    return { ok: true, sessionId }
  },

  deliver: async ({ sessionId, text, messageId }) => {
    const session = sessionById(sessionId)
    if (session === undefined) return { ok: false, error: 'session/not-found' }
    delivered.push({ sessionId, text, messageId })
    log('delivered', { sessionId, messageId, text })
    // Acknowledge acceptance, then run the turn: the real plugin does not wait
    // for the model before answering.
    void runTurn(sessionId, text)
    return { ok: true, sessionName: session.title }
  },

  cancel: ({ sessionId }) => {
    log('cancelled', { sessionId })
    return { ok: true }
  },

  steer: ({ sessionId, text }) => {
    const session = sessionById(sessionId)
    if (session === undefined) return { ok: false, error: 'session/not-found' }
    log('steered', { sessionId, text })
    return { ok: true }
  },

  probeDeliver: ({ sessionId, text }) => ({
    present: delivered.some((item) => item.sessionId === sessionId && item.text === text),
  }),

  answerQuestion: ({ rid, answers }) => {
    const pending = pendingQuestions.get(rid)
    if (pending === undefined) return { ok: false, error: 'unknown-rid' }
    pendingQuestions.delete(rid)
    log('question-answered', { rid, answers })
    evt('question/closed', { rid, reason: 'answered' })
    evt('result', { sessionId: pending.sessionId, chatId: chatFor(pending.sessionId), text: `按你选的继续：${JSON.stringify(answers)}` })
    return { ok: true }
  },
}

const read = createReader((frame) => {
  if (frame.t === 'test') {
    const payload = frame.payload ?? {}
    if (frame.name === 'question') void askQuestion(payload)
    else if (frame.name === 'approval') raiseApproval(payload)
    else if (frame.name === 'crash') { log('crash-requested'); process.exit(9) }
    else if (frame.name === 'state') log('state', { delivered, bindings, cardSeq })
    return
  }
  if (frame.t !== 'req') return
  const handler = handlers[frame.method]
  if (handler === undefined) {
    emit({ t: 'res', id: frame.id, ok: false, error: 'unsupported-method' })
    return
  }
  Promise.resolve()
    .then(() => handler(frame.params ?? {}))
    .then((result) => emit({ t: 'res', id: frame.id, ok: true, result }))
    .catch((error) => emit({ t: 'res', id: frame.id, ok: false, error: String(error && error.message) }))
}, (problem) => log('bad-frame', problem))

process.stdin.setEncoding('utf8')
process.stdin.on('data', read)
process.stdin.on('end', () => process.exit(0))
log('ready')
