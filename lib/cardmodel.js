// Turns DSH session events into the fields a progress card shows.
//
// Pure and source-agnostic: the caller feeds `SessionEvent` objects in and sends
// the resulting plain object over the channel, so this module never learns what a
// Feishu card looks like and the relay never learns what a `tool/result` is.
//
// One rule shapes everything below: the card answers "what is it doing right
// now". Nothing else earns a line. The turn counter, the step number, the answer
// length and the raw end reason are either internal bookkeeping or already said
// by the header colour, so they go into the process panel (or nowhere) instead of
// onto the card face.
//
// The model keeps a bounded line list and a bounded output buffer: a card is
// capped at 30 KB, so an unbounded transcript would silently stop rendering.

const VIEW_LINES = 8
const MAX_LINES = VIEW_LINES * 3
const MAX_RESULT_CHARS = 400_000
const LINE_ARG_PREVIEW = 48
const OUTPUT_PREVIEW_CHARS = 2000
const MAX_OUTPUTS = 40

/** The one-word state a card title leads with; `cards.js` reuses it for the fallback title. */
export const STATE_WORD = Object.freeze({ running: '运行中', done: '已完成', failed: '出错', idle: '已中断' })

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

/** 12 秒 / 1 分 5 秒 / 1 小时 5 分 — same reading as the company bridge. */
export function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(Number(ms ?? 0) / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  if (minutes < 60) return rest === 0 ? `${minutes} 分` : `${minutes} 分 ${rest} 秒`
  const hours = Math.floor(minutes / 60)
  return minutes % 60 === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes % 60} 分`
}

/** 11:27 — local time; the bridge runs on the user's own machine. */
export function hhmm(ts) {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
}

export class CardModel {
  /**
   * @param {{sessionName: string, now?: () => number}} options display name for the header.
   */
  constructor({ sessionName, now = Date.now }) {
    this.sessionName = sessionName
    this.now = now
    this.turn = 0
    this.state = 'running'
    this.startedAt = 0
    this.elapsed = undefined
    this.toolCount = 0
    this.outputs = []
    this.endDetail = ''
    this.lines = []
    this.calls = new Map()
    this.resultText = ''
    this.waiting = false
  }

  /** Combine the model into the plain fields the relay renders. */
  snapshot() {
    const elapsed = this.elapsed ?? (this.startedAt === 0 ? 0 : Math.max(0, this.now() - this.startedAt))
    const final = this.state !== 'running' && !this.waiting
    const word = STATE_WORD[this.state] ?? '进行中'
    const duration = formatDuration(elapsed)
    // The title carries a state word and one quantity. The session name is the
    // same on every card in the chat, so it lives in the subtitle instead of
    // pushing the有用 的部分 out of the phone's one-line header.
    let title
    if (this.waiting) title = `等你回 · ${this.sessionName}`
    else if (this.state === 'failed') title = `出错 · ${this.endDetail === '' ? '未知原因' : this.endDetail} · ${duration}`
    else if (this.state === 'idle') title = `已中断 · ${this.endDetail === '' ? duration : this.endDetail}`
    else if (final) title = `${word} · ${this.toolCount} 步 · 用时 ${duration}`
    else title = `${word} · ${this.toolCount} 步 · ${duration}`
    const subtitle = this.startedAt === 0 ? this.sessionName : `${this.sessionName} · ${hhmm(this.startedAt)} 开始`
    return {
      state: this.waiting ? 'waiting' : this.state,
      title,
      subtitle,
      // The answer follows as its own message: repeating its first line on the
      // card made the user read the same sentence twice, in two different styles.
      summary: '',
      lines: final ? [] : this.lines.slice(-VIEW_LINES),
      panels: final && this.toolCount > 0 ? [this.processPanel(elapsed)] : [],
      footer: '',
    }
  }

  /**
   * The single panel a finished card keeps: the steps, what the tools printed, the
   * answer length, and — for a turn that did not finish — why.
   *
   * Collapsed by default: it is there for the times the answer is surprising, not
   * for reading every time.
   */
  processPanel(elapsed) {
    const parts = [...this.lines]
    if (this.outputs.length > 0) {
      parts.push('')
      for (const item of this.outputs) parts.push(`**${item.name}${item.ok ? '' : ' ✗'}**\n${item.text}`)
    }
    parts.push('', `<font color='grey'>第 ${this.turn} 轮 · 回复 ${this.resultText.length} 字</font>`)
    return { title: `过程 · ${this.toolCount} 步 · 用时 ${formatDuration(elapsed)}`, body: parts.join('\n'), expanded: false }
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
        this.startedAt = this.now()
        this.elapsed = undefined
        this.toolCount = 0
        this.outputs = []
        this.endDetail = ''
        this.lines = []
        this.calls = new Map()
        this.resultText = ''
        this.waiting = false
        return { card: this.snapshot(), final: false }
      }
      case 'step/start': {
        // A step number on the card said nothing a tool line did not already say,
        // and each one cost a patch against the per-chat 5 QPS budget.
        return null
      }
      case 'tool/call': {
        const name = String(data.name ?? 'tool')
        const preview = previewArguments(data.arguments)
        this.toolCount += 1
        this.pushLine(`▸ ${name}${preview === '' ? '' : ` · ${preview}`}`)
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
          const text = failed ? String(data.error?.reason ?? '失败') : messageText(data.message)
          this.outputs.push({ name: call.name, ok: !failed, text: truncate(text, OUTPUT_PREVIEW_CHARS) })
          if (this.outputs.length > MAX_OUTPUTS) this.outputs.splice(0, this.outputs.length - MAX_OUTPUTS)
        } else {
          this.pushLine(`${mark} 工具返回`)
        }
        return { card: this.snapshot(), final: false }
      }
      case 'assistant/message': {
        const text = messageText(data.message)
        if (text !== '') {
          this.resultText = truncate(`${this.resultText}${this.resultText === '' ? '' : '\n\n'}${text}`, MAX_RESULT_CHARS)
        }
        return { card: this.snapshot(), final: false }
      }
      case 'turn/end': {
        this.state = stateForReason(data.reason)
        this.endDetail = reasonLabel(data.reason)
        this.elapsed = this.startedAt === 0 ? 0 : Math.max(0, this.now() - this.startedAt)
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

function truncate(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit)}…（截断）`
}
