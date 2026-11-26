// Turns DSH session events into the fields a progress card shows.
//
// Pure and source-agnostic: the caller feeds `SessionEvent` objects in and sends
// the resulting plain object over the channel, so this module never learns what a
// Feishu card looks like and the relay never learns what a `tool/result` is.
//
// The model keeps a bounded line list and a bounded panel list: a card is capped
// at 30 KB, so an unbounded transcript would silently stop rendering.

const MAX_LINES = 24
const MAX_PANELS = 4
const MAX_RESULT_CHARS = 400_000
const LINE_ARG_PREVIEW = 120
const PANEL_BODY_CHARS = 8 * 1024

/**
 * Pull the *visible* text out of a message's content array.
 *
 * Only `type: 'text'` blocks count. A `reasoning` block carries `text` too, and
 * concatenating every block with a `text` field put the model's private
 * reasoning above the answer in the chat — the user reads the answer, not the
 * thinking. Blocks with no `type` are kept for older shapes that never had one.
 */
export function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue }
    if (block?.type !== undefined && block.type !== 'text') continue
    if (typeof block?.text === 'string') parts.push(block.text)
  }
  return parts.join('')
}

/** Normalize a turn end reason to a short label. */
export function reasonLabel(reason) {
  if (typeof reason === 'string') return reason
  if (reason === null || typeof reason !== 'object') return 'unknown'
  const kind = typeof reason.kind === 'string' ? reason.kind : 'unknown'
  if (kind === 'error') {
    const detail = reason.error?.code ?? reason.error?.name
    return detail === undefined ? 'error' : `error:${String(detail)}`
  }
  if (kind === 'aborted') {
    const cause = reason.reason
    const causeKind = typeof cause === 'string' ? cause : cause?.kind
    return causeKind === undefined ? 'aborted' : `aborted:${String(causeKind)}`
  }
  return kind
}

/** Map a turn end reason to the card's visual state. */
export function stateForReason(reason) {
  const label = reasonLabel(reason)
  if (label === 'completed') return 'done'
  if (label.startsWith('aborted')) return 'idle'
  if (label.startsWith('error')) return 'failed'
  if (label === 'blocked') return 'failed'
  return 'done'
}

export class CardModel {
  /**
   * @param {{sessionName: string}} options display name for the header.
   */
  constructor({ sessionName }) {
    this.sessionName = sessionName
    this.turn = 0
    this.state = 'running'
    this.steps = []
    this.lines = []
    this.panels = []
    this.calls = new Map()
    this.resultText = ''
    this.waiting = false
    this.summary = ''
  }

  /** Combine the model into the plain fields the relay renders. */
  snapshot() {
    const title = this.waiting
      ? `等你回 · ${this.sessionName}`
      : this.state === 'running'
        ? `运行中 · ${this.sessionName}`
        : `${this.state === 'failed' ? '出错' : this.state === 'done' ? '结束' : '空闲'} · ${this.sessionName}`
    const lines = [...this.lines]
    return {
      state: this.waiting ? 'waiting' : this.state,
      title,
      summary: this.summary,
      lines,
      panels: this.panels.map((panel) => ({ title: panel.title, body: panel.body })),
      footer: `对话 ${this.sessionName} · 第 ${this.turn} 轮`,
    }
  }

  /** Mark the card as waiting for an answer. */
  setWaiting(waiting) {
    this.waiting = waiting
    return this.snapshot()
  }

  /**
   * Fold one session event in.
   * @param {{type: string, data?: any}} event a SessionEvent.
   * @returns {{card: object, final: boolean} | null} the card to send, or null when nothing changed visibly.
   */
  apply(event) {
    const data = event?.data ?? {}
    switch (event?.type) {
      case 'turn/start': {
        this.turn = Number(data.turn ?? this.turn + 1)
        this.state = 'running'
        this.steps = []
        this.lines = []
        this.panels = []
        this.calls = new Map()
        this.resultText = ''
        this.summary = ''
        this.waiting = false
        this.pushLine(`▶ 第 ${this.turn} 轮开始`)
        return { card: this.snapshot(), final: false }
      }
      case 'step/start': {
        this.pushLine(`第 ${Number(data.step ?? this.steps.length + 1)} 步`)
        return { card: this.snapshot(), final: false }
      }
      case 'tool/call': {
        const name = String(data.name ?? 'tool')
        const preview = previewArguments(data.arguments)
        this.pushLine(`▸ ${name}${preview === '' ? '' : ` ${preview}`}`)
        this.calls.set(String(data.callId ?? ''), { line: this.lines.length - 1, name })
        return { card: this.snapshot(), final: false }
      }
      case 'tool/result': {
        const key = String(data.callId ?? '')
        const call = this.calls.get(key)
        const failed = data.error !== undefined
        const mark = failed ? '✗' : '✓'
        if (call !== undefined) {
          const line = this.lines[call.line]
          if (typeof line === 'string' && !line.startsWith('✓') && !line.startsWith('✗')) {
            this.lines[call.line] = `${mark} ${line.replace(/^▸ /, '')}`
          }
          this.pushPanel(`${call.name} 输出`, failed ? String(data.error?.reason ?? '失败') : messageText(data.message))
        } else {
          this.pushLine(`${mark} 工具返回`)
        }
        return { card: this.snapshot(), final: false }
      }
      case 'assistant/message': {
        const text = messageText(data.message)
        if (text !== '') {
          this.resultText = truncate(`${this.resultText}${this.resultText === '' ? '' : '\n\n'}${text}`, MAX_RESULT_CHARS)
          if (this.summary === '') this.summary = truncate(firstLine(text), 200)
          this.pushLine(`✓ 回复 ${text.length} 字`)
        }
        return { card: this.snapshot(), final: false }
      }
      case 'turn/end': {
        this.state = stateForReason(data.reason)
        this.pushLine(`■ 结束：${reasonLabel(data.reason)}`)
        return { card: this.snapshot(), final: true }
      }
      default:
        return null
    }
  }

  pushLine(line) {
    this.lines.push(line)
    if (this.lines.length > MAX_LINES) this.lines.splice(0, this.lines.length - MAX_LINES)
  }

  pushPanel(title, body) {
    const text = truncate(String(body ?? ''), PANEL_BODY_CHARS)
    if (text.trim() === '') return
    this.panels.push({ title, body: text })
    if (this.panels.length > MAX_PANELS) this.panels.splice(0, this.panels.length - MAX_PANELS)
  }
}

function previewArguments(raw) {
  if (typeof raw !== 'string' || raw === '') return ''
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    return truncate(raw, LINE_ARG_PREVIEW)
  }
  const first = value?.command ?? value?.file_path ?? value?.path ?? value?.description ?? value?.query
  if (typeof first === 'string') return truncate(first.replace(/\s+/g, ' '), LINE_ARG_PREVIEW)
  const keys = Object.keys(value ?? {})
  return keys.length === 0 ? '' : keys.slice(0, 4).join(',')
}

function firstLine(text) {
  const index = text.indexOf('\n')
  return index < 0 ? text : text.slice(0, index)
}

function truncate(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit)}…（截断）`
}
