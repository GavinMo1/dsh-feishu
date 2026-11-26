// Command and answer-text parsing. Pure, so the interesting cases are testable
// without a Feishu connection or a DSH host.

export const COMMANDS = ['/bind', '/unbind', '/rebind', '/list', '/new', '/stop', '/rename', '/status', '/help', '/steer', '/diag', '/compact', '/delivery']

/**
 * Split an inbound group message into a command or plain text.
 * @param {string} text trimmed message body.
 * @returns {{kind: 'command', name: string, args: string} | {kind: 'text', text: string}}
 */
export function parseInbound(text) {
  const body = text.trim()
  if (!body.startsWith('/')) return { kind: 'text', text: body }
  const match = /^(\/[a-z]+)(?:\s+([\s\S]*))?$/.exec(body)
  if (match === null) return { kind: 'text', text: body }
  const name = match[1]
  if (!COMMANDS.includes(name)) return { kind: 'text', text: body }
  return { kind: 'command', name, args: (match[2] ?? '').trim() }
}

/**
 * Parse a typed answer into the DSH answer shape.
 *
 * Accepted forms:
 *   `1.2`            question 1, option 2
 *   `1.2+1.4`        question 1, options 2 and 4 (multi-select)
 *   `1.2 3.1`        two questions at once
 *   `#1 some text`   free text for question 1
 *   `#`              free text for the only question
 *
 * @param {string} text typed answer.
 * @param {any[]} questions the pending questions, in order.
 * @returns {{ok: true, answers: {id: string, selected: string[], custom?: string}[], unknown: boolean}
 *   | {ok: false, reason: string}}
 */
export function parseAnswerText(text, questions) {
  const body = text.trim()
  if (body === '') return { ok: false, reason: 'empty' }
  if (questions.length === 0) return { ok: false, reason: 'no-questions' }

  /** @type {Map<number, {selected: string[], custom?: string}>} */
  const chosen = new Map()

  const free = /^#(\d*)\s*([\s\S]+)$/.exec(body)
  if (free !== null) {
    const index = free[1] === '' ? 1 : Number(free[1])
    if (!Number.isSafeInteger(index) || index < 1 || index > questions.length) return { ok: false, reason: 'question-out-of-range' }
    chosen.set(index, { selected: [], custom: free[2].trim() })
    return finish(chosen, questions)
  }

  for (const token of body.split(/[\s+,、]+/).filter((part) => part !== '')) {
    const pair = /^(\d+)\.(\d+)$/.exec(token)
    if (pair === null) return { ok: false, reason: `unparsable:${token}` }
    const questionIndex = Number(pair[1])
    const optionIndex = Number(pair[2])
    const question = questions[questionIndex - 1]
    if (question === undefined) return { ok: false, reason: 'question-out-of-range' }
    const options = Array.isArray(question.options) ? question.options : []
    const option = options[optionIndex - 1]
    if (option === undefined) return { ok: false, reason: 'option-out-of-range' }
    const slot = chosen.get(questionIndex) ?? { selected: [] }
    if (question.multiSelect !== true) slot.selected = [option.label]
    else if (!slot.selected.includes(option.label)) slot.selected = [...slot.selected, option.label]
    chosen.set(questionIndex, slot)
  }
  return finish(chosen, questions)
}

function finish(chosen, questions) {
  if (chosen.size !== questions.length) return { ok: false, reason: 'incomplete' }
  const answers = questions.map((question, index) => {
    const slot = chosen.get(index + 1)
    const item = { id: question.id, selected: slot.selected }
    if (typeof slot.custom === 'string' && slot.custom !== '') item.custom = slot.custom
    return item
  })
  return { ok: true, answers, unknown: false }
}

/**
 * Fold button clicks into one partial answer set.
 * @param {Map<string, string[]>} state accumulated selections keyed by question id.
 * @param {{qid: string, sel: string[], toggle: boolean}} click one button press.
 */
export function applyClick(state, click) {
  const next = new Map(state)
  const current = next.get(click.qid) ?? []
  if (click.toggle === true) {
    next.set(click.qid, current.includes(click.sel[0]) ? current.filter((label) => label !== click.sel[0]) : [...current, click.sel[0]])
  } else {
    next.set(click.qid, [click.sel[0]])
  }
  return next
}

/**
 * Turn accumulated clicks into an answer, or explain what is still missing.
 * @param {Map<string, string[]>} state accumulated selections keyed by question id.
 * @param {any[]} questions the pending questions.
 */
export function fromClicks(state, questions) {
  const missing = questions.filter((question) => (state.get(question.id) ?? []).length === 0)
  if (missing.length > 0) return { ok: false, reason: 'incomplete', missing: missing.map((question) => question.id) }
  return {
    ok: true,
    answers: questions.map((question) => ({ id: question.id, selected: state.get(question.id) ?? [] })),
    unknown: false,
  }
}
