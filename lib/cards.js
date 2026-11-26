// Card JSON for Feishu (Lark) message cards, schema 2.0 only.
//
// Constraints this file exists to satisfy (FEISHU-API.md §2, §3, §6):
//  * a card request body is capped at 30 KB, at 200 elements, at 5 tables, and at
//    five levels of container nesting;
//  * 2.0 rejects unknown properties, so 1.0 spellings (`wide_screen_mode`, `note`,
//    `tag: "action"`) must never appear;
//  * a markdown image whose source is not an `img_` key makes the WHOLE card fail
//    (230099 containing 200570), not just the image, so every model-produced
//    string is sanitized before it reaches an element;
//  * `form` may only sit at `body.elements` root, cannot be nested in a
//    collapsible panel, and every interactive child needs a `name`;
//  * `header.title.tag` accepts `plain_text`/`lark_md`, a panel title accepts
//    `plain_text`/`markdown`, and a checker's text accepts `lark_md` — three
//    different vocabularies that must not be mixed.
import { STATE_WORD } from './cardmodel.js'

export const CARD_BYTE_LIMIT = 30 * 1024
export const TEXT_BYTE_LIMIT = 150 * 1024
export const RESULT_CHUNK_BYTES = 100 * 1024
export const RESULT_CHUNK_CHARS = 4000
export const PANEL_BODY_BYTES = 8 * 1024
export const MAX_CARD_ELEMENTS = 200
export const MAX_TABLES = 5
export const MAX_TABLE_ROWS_PER_PAGE = 10

const HEADER_TEMPLATE = {
  // `wathet` is the light blue: `blue` is a saturated slab that shouts louder than
  // "still running" deserves, especially with two of them stacked in one chat.
  running: 'wathet',
  done: 'green',
  failed: 'red',
  waiting: 'orange',
  idle: 'grey',
}

/** Byte length of a string as UTF-8. Feishu limits are byte-based, not character-based. */
export function byteLength(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}

/**
 * Clean model-produced markdown until it can live in a card.
 *
 * Two repairs, both from observed failures: an image whose source is not an
 * `img_` key fails the entire card, and a code fence indented inside a list or a
 * quote is swallowed whole.
 * @param {string} raw markdown from a model or a tool result.
 */
export function sanitizeForCard(raw) {
  let text = String(raw ?? '')
  // Images: keep only real Feishu image keys; everything else becomes a label.
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (match, alt, src) => {
    if (/^img_[A-Za-z0-9_-]+$/.test(src)) return match
    const label = String(alt ?? '').trim()
    return `🖼 ${label === '' ? '图片' : label}：${src}`
  })
  // Fences: hoist any indented or quoted fence to column zero.
  text = text.replace(/^[ \t>]+(```|~~~)/gm, '$1')
  return text
}

const FENCE_LINE = /^\s*(```|~~~)/
// No `*` inside, on purpose: `.+?` used to swallow a line holding TWO bold spans
// (`**粗一**接着**粗二**`), turn the first marker into a heading marker, and leave
// the other two stranded — which reads as "the opening `**` vanished and the rest
// got pushed backwards". A section label is one span, so `[^*\n]+` is the fix.
const FULL_LINE_BOLD = /^\*\*([^*\n]+)\*\*[：:]?\s*$/
const EMPHASIS_MARKS = ['**', '__']

/**
 * The character ranges of a line that sit inside an inline code span.
 *
 * A `**` in there is code, not markup: pairing it with a real marker next to it
 * would shift both and break the span the user sees.
 * @param {string} line one line of markdown.
 * @returns {Array<[number, number]>} [start, end) ranges.
 */
function inlineCodeSpans(line) {
  const spans = []
  let cursor = 0
  while (cursor < line.length) {
    if (line[cursor] !== '`') { cursor += 1; continue }
    let run = 1
    while (line[cursor + run] === '`') run += 1
    const fence = '`'.repeat(run)
    const end = line.indexOf(fence, cursor + run)
    if (end < 0) { cursor += run; continue }
    spans.push([cursor, end + run])
    cursor = end + run
  }
  return spans
}

/**
 * Full-width punctuation that already carries its own breathing room.
 *
 * A space beside `，。：；！？、）》」』` is not a fix, it is a typo: `发图。` must not
 * become `发图 。`. The pair is never padded against these characters.
 */
const CJK_PUNCTUATION = '，。：；！？、）》」』' + '（《「『【'

/** True when a character is a neighbour that wants a space before/after a pair. */
function wantsSpace(character) {
  if (character === undefined) return false
  if (/\s/.test(character)) return false
  return !CJK_PUNCTUATION.includes(character)
}

/**
 * Put a space on the OUTSIDE of every bold span that hugs its neighbours.
 *
 * Feishu only renders bold when the syntax has a space beside it, but the space
 * must never land between a marker and the text it wraps — that does not add a
 * space, it destroys the pair and the marker shows up literally somewhere else.
 *
 * Pairing, not pattern matching: a regex cannot tell a closing `**` from an
 * opening one, so it happily inserted a space at `a** b **` boundaries and moved
 * real markers around. This walks the markers left to right, pairs them, and only
 * ever touches the character just outside each pair.
 *
 * Bold wrapping an inline code span is DOWNGRADED, not padded: the live card shows
 * `**` + code + `**` as three literal pieces, so the platform cannot nest a code
 * span inside bold (see `card-plan.md` §0.5 and the 0.1.9 note). Dropping the
 * markers keeps the code — which carries the information — instead of showing two
 * asterisks nobody can read.
 *
 * `***bold italic***` and `__`-written bold are paired on their own; a marker
 * inside inline code is skipped entirely. `carry` remembers a span left open at
 * the end of the previous line, so a bold that wraps a line break still gets its
 * closing side spaced.
 * @param {string} line one line of markdown.
 * @param {Record<string, boolean>} carry per-marker "a span is still open" state.
 */
function spaceAroundMarkers(line, carry) {
  const codeSpans = inlineCodeSpans(line)
  const inCode = (at) => codeSpans.some((span) => at >= span[0] && at < span[1])
  const edits = []   // { at, remove } — removal drops the marker, otherwise a space goes in
  for (const mark of EMPHASIS_MARKS) {
    const found = []
    let from = 0
    for (;;) {
      const at = line.indexOf(mark, from)
      if (at < 0) break
      from = at + mark.length
      // `***x***` is bold + italic: a different construct with its own rules.
      if (line[at + mark.length] === mark[0] || line[at - 1] === mark[0]) continue
      if (inCode(at)) continue
      found.push(at)
    }
    const closeFor = (open, close) => {
      // Does the span wrap a code span? Then bold cannot render, so it goes.
      // (A span carried in from the previous line has no known opener — never
      // strip its closer, that would leave an orphan behind.)
      const wrapped = open >= 0 && codeSpans.some((span) => span[0] > open && span[0] < close)
      if (wrapped) {
        edits.push({ at: open, remove: true }, { at: close, remove: true })
        return
      }
      if (open >= 0 && wantsSpace(line[open - 1])) edits.push({ at: open, remove: false })
      const after = close + mark.length
      if (wantsSpace(line[after])) edits.push({ at: after, remove: false })
    }
    let index = 0
    // A span left open on the previous line: its closer is the first marker here.
    if (carry[mark] === true && found.length > 0) {
      closeFor(-1, found[0])
      index = 1
      carry[mark] = false
    }
    for (; index + 1 < found.length; index += 2) closeFor(found[index], found[index + 1])
    // A marker with no partner yet: the span continues on the next line.
    if (index < found.length) carry[mark] = true
  }
  if (edits.length === 0) return line
  let text = line
  // Right to left, so an edit never invalidates a position still to come.
  for (const edit of edits.sort((left, right) => right.at - left.at)) {
    text = edit.remove === true
      ? `${text.slice(0, edit.at)}${text.slice(edit.at + 2)}`
      : `${text.slice(0, edit.at)} ${text.slice(edit.at)}`
  }
  return text
}

/**
 * Repair the markdown Feishu renders badly, in place, without changing meaning.
 *
 * Three repairs, all taken from the company bridge (cc-feishu `relay.mjs:445-456`),
 * where they run against real Feishu clients:
 *  * a line that is nothing but `**段名**：` is a section label, but Feishu shows the
 *    asterisks — a heading renders, so it becomes one;
 *  * bold hugging a non-space character shows the asterisks verbatim. Feishu's own
 *    note reads "若加粗效果未显示，请确保加粗语法前后保留一个空格". The space goes
 *    OUTSIDE the pair only — see `spaceAroundMarkers`;
 *  * two spaces of list indent is not a sub-list in Feishu (it wants four).
 *
 * Fenced code is never touched: a `**` inside it is source text, not markup.
 * @param {string} raw markdown from a model or a tool result.
 */
export function tidyMd(raw) {
  const out = []
  let fence = false
  // A bold span may wrap a line break; a blank line ends the paragraph, so the
  // carry has to be dropped there or the next paragraph inherits a phantom span.
  const carry = { '**': false, '__': false }
  for (let line of String(raw ?? '').split('\n')) {
    if (FENCE_LINE.test(line)) {
      fence = !fence
      carry['**'] = false
      carry['__'] = false
      out.push(line)
      continue
    }
    if (fence) { out.push(line); continue }
    if (line.trim() === '') {
      carry['**'] = false
      carry['__'] = false
      out.push(line)
      continue
    }
    if (/^\s*---+\s*$/.test(line)) { out.push('<hr>'); continue }
    // A section label is one bold span with no inline code in it: a heading with a
    // backtick in it would show the backtick literally, so those lines are left to
    // the downgrade path in `spaceAroundMarkers` instead.
    const heading = line.includes('`') ? null : line.match(FULL_LINE_BOLD)
    if (heading !== null) {
      carry['**'] = false
      out.push(`### ${heading[1]}`)
      continue
    }
    line = line.replace(/^ {2}(?=[-*]\s|\d+\.\s)/, '    ')
    out.push(spaceAroundMarkers(line, carry))
  }
  return out.join('\n')
}

/** How many times one marker appears outside code fences and inline code. */
function countMarkOutsideFences(text, mark) {
  let fence = false
  let total = 0
  for (const line of String(text ?? '').split('\n')) {
    if (FENCE_LINE.test(line)) { fence = !fence; continue }
    if (fence) continue
    const spans = inlineCodeSpans(line)
    let from = 0
    for (;;) {
      const at = line.indexOf(mark, from)
      if (at < 0) break
      from = at + mark.length
      if (spans.some((span) => at >= span[0] && at < span[1])) continue
      total += 1
    }
  }
  return total
}

/**
 * The emphasis marker this chunk ends in the middle of, or '' when nothing is cut.
 *
 * A fence that a cut falls inside gets closed and reopened; bold has the same
 * problem and no defence, so a cut inside `**…**` used to leave half a marker at
 * the end of one card and the other half at the top of the next — which renders
 * as literal asterisks on both. The caller closes the chunk with this marker and
 * reopens the next chunk with it, the same way it already does for fences.
 * @param {string} text one chunk, already closed for fences.
 */
export function mendEmphasis(text) {
  for (const mark of EMPHASIS_MARKS) {
    if (countMarkOutsideFences(text, mark) % 2 === 1) return mark
  }
  return ''
}

/** Truncate to a byte budget without splitting a multi-byte character. */
export function truncateBytes(text, limit) {
  const value = String(text ?? '')
  if (byteLength(value) <= limit) return { text: value, truncated: false }
  let low = 0
  let high = value.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (byteLength(value.slice(0, mid)) <= limit) low = mid
    else high = mid - 1
  }
  return { text: `${value.slice(0, Math.max(0, low - 1))}\n…（已截断）`, truncated: true }
}

/**
 * Split text into chunks that each fit one Feishu text message.
 *
 * Breaks at a line boundary; if a line is itself too long, falls back to the
 * largest character boundary that fits. With `keepFences`, an open code fence at
 * the cut is closed and reopened, so no chunk renders as half a code block.
 */
export function splitForText(text, limit = RESULT_CHUNK_BYTES, { keepFences = true } = {}) {
  const value = String(text ?? '')
  if (byteLength(value) <= limit) return [value]
  const chunks = []
  let rest = value
  let openFence = ''
  while (rest !== '') {
    if (byteLength(rest) <= limit) {
      chunks.push(openFence === '' ? rest : `${rest}\n${openFence}`)
      break
    }
    let low = 1
    let high = rest.length
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (byteLength(rest.slice(0, mid)) <= limit) low = mid
      else high = mid - 1
    }
    let cut = low
    const window = rest.slice(0, cut)
    const newline = window.lastIndexOf('\n')
    if (newline > Math.floor(window.length * 0.5)) cut = newline + 1
    let chunk = rest.slice(0, cut)
    rest = rest.slice(cut)
    if (keepFences) {
      if (openFence !== '') chunk = `${openFence}\n${chunk}`
      const fences = countFences(chunk)
      const shouldClose = fences % 2 === 1
      if (shouldClose) chunk = `${chunk}\n\`\`\``
      openFence = shouldClose ? '```' : ''
    }
    chunks.push(chunk)
  }
  return chunks
}

function countFences(text) {
  const matches = text.match(/^```/gm)
  return matches === null ? 0 : matches.length
}

/**
 * Split a long markdown body into card-sized pieces, remembering fence state.
 *
 * Both kinds of pairing survive a cut: a fence is closed and reopened (see
 * `mendEmphasis` for why bold needed the same treatment). Code is not parsed for
 * emphasis, so nothing carries across a fence boundary.
 * @param {string} markdown sanitized markdown.
 * @param {number} [charsPerCard] soft character budget per card.
 */
export function splitForCards(markdown, charsPerCard = RESULT_CHUNK_CHARS) {
  const value = String(markdown ?? '')
  if (value.length <= charsPerCard) return [value]
  const pieces = []
  let rest = value
  let openFence = ''
  let openEmphasis = ''
  while (rest !== '') {
    let cut = Math.min(rest.length, charsPerCard)
    const newline = rest.lastIndexOf('\n', cut)
    if (newline > Math.floor(cut * 0.5)) cut = newline + 1
    let piece = rest.slice(0, cut)
    rest = rest.slice(cut)
    if (openFence !== '') piece = `${openFence}\n${piece}`
    else if (openEmphasis !== '') piece = `${openEmphasis}${piece}`
    const odd = countFences(piece) % 2 === 1
    if (odd) {
      piece = `${piece}\n\`\`\``
      openFence = '```'
      openEmphasis = ''
    } else {
      openFence = ''
      const last = rest === ''
      const mark = last ? '' : mendEmphasis(piece)
      if (mark === '') {
        openEmphasis = ''
      } else if (piece.endsWith(mark)) {
        // The chunk ends ON an opening marker with nothing after it. Closing it
        // here would produce `****`, which Feishu renders as literal text, so the
        // marker moves to the next chunk instead of being duplicated.
        piece = piece.slice(0, -mark.length)
        openEmphasis = mark
      } else {
        piece = `${piece}${mark}`
        openEmphasis = mark
      }
    }
    pieces.push(piece)
  }
  return pieces
}

// ------------------------------------------------------------------- elements

/** Strip an intentionally-unsafe-looking string down to what a header accepts. */
function plain(text, limit = 200) {
  return { tag: 'plain_text', content: truncateBytes(String(text ?? ''), limit).text }
}

/** One markdown element, sanitized. */
export function md(content) {
  return { tag: 'markdown', content: sanitizeForCard(content) }
}

/**
 * One markdown element of prose a model wrote: tidied for Feishu first.
 *
 * Kept separate from `md()` on purpose — `questionCard` builds option labels and
 * question text with `md()`, and that card has not been seen on a real device yet,
 * so it keeps its current rendering until someone complains.
 */
function prose(content) {
  return md(tidyMd(content))
}

/**
 * Grey small text, because 2.0 has no `note` component.
 *
 * `text_size: 'notation'` is the documented 12px "auxiliary" size. Without it grey
 * text is body-sized and reads as content rather than as an aside.
 */
export function subtle(content) {
  return { tag: 'markdown', content: `<font color='grey'>${sanitizeForCard(content)}</font>`, text_size: 'notation' }
}

/** One collapsible panel with a byte-bounded body. No `form` inside — the API forbids it. */
export function panel({ title, body, expanded = false }) {
  const safe = truncateBytes(sanitizeForCard(body), PANEL_BODY_BYTES)
  return {
    tag: 'collapsible_panel',
    expanded,
    header: { title: { tag: 'plain_text', content: truncateBytes(title, 120).text } },
    border: { color: 'grey', corner_radius: '5px' },
    vertical_spacing: '4px',
    padding: '6px 6px 6px 6px',
    elements: [md(safe.text)],
  }
}

/**
 * One callback button.
 * @param {{text: string, value: unknown, type?: string, submit?: boolean, name?: string}} input button.
 */
export function button({ text, value, type = 'default', submit = false, name }) {
  const element = {
    tag: 'button',
    text: { tag: 'plain_text', content: truncateBytes(text, 100).text },
    type,
    behaviors: [{ type: 'callback', value }],
  }
  if (name !== undefined) element.name = name
  if (submit) element.form_action_type = 'submit'
  return element
}

/** A button row, kept flat: 2.0 has no `action` module, so buttons sit in `elements`. */
export function buttonRow(buttons) {
  return { tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px', columns: buttons.map((element) => ({ tag: 'column', width: 'auto', elements: [element] })) }
}

/** A checker for a multi-select option; `name` is mandatory inside a form. */
export function checker({ name, text, description, checked = false, value }) {
  const content = description === undefined || description === ''
    ? `**${sanitizeForCard(text)}**`
    : `**${sanitizeForCard(text)}**\n<font color='grey'>${sanitizeForCard(description)}</font>`
  const element = {
    tag: 'checker',
    name,
    checked,
    text: { tag: 'lark_md', content },
    behaviors: value === undefined ? [] : [{ type: 'callback', value }],
  }
  return element
}

/** A multiline free-text input for a form. */
export function textInput({ name, placeholder }) {
  return {
    tag: 'input',
    name,
    placeholder: { tag: 'plain_text', content: truncateBytes(placeholder, 100).text },
    input_type: 'multiline_text',
    rows: 2,
    auto_resize: true,
    max_rows: 8,
    max_length: 1000,
    width: 'fill',
  }
}

/** A form container; only legal at `body.elements` root. */
export function form({ name, elements }) {
  return { tag: 'form', name, elements }
}

/** A horizontal rule. */
export function divider() {
  return { tag: 'hr' }
}

/**
 * Convert simple pipe tables into `table` components.
 * Feishu markdown does not render tables at all — the pipes show up literally.
 * @param {string} markdown sanitized markdown.
 * @returns {{elements: object[], rest: string[]} | null}
 */
export function tableFromMarkdown(markdown) {
  const lines = String(markdown ?? '').split('\n')
  const headerIndex = lines.findIndex((line, index) => /^\s*\|/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[index + 1] ?? ''))
  if (headerIndex < 0) return null
  const headerCells = splitRow(lines[headerIndex])
  if (headerCells.length === 0) return null
  const rows = []
  let cursor = headerIndex + 2
  while (cursor < lines.length && /^\s*\|/.test(lines[cursor])) {
    const cells = splitRow(lines[cursor])
    if (cells.length === 0) break
    rows.push(cells)
    cursor += 1
  }
  const columns = headerCells.map((name, index) => ({ name: `c${index}`, display_name: truncateBytes(name, 40).text, data_type: 'lark_md' }))
  return {
    table: {
      tag: 'table',
      page_size: MAX_TABLE_ROWS_PER_PAGE,
      columns,
      rows: rows.map((cells) => Object.fromEntries(cells.map((cell, index) => [`c${index}`, sanitizeForCard(cell)]))),
    },
    before: lines.slice(0, headerIndex),
    after: lines.slice(cursor),
  }
}

function splitRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map((cell) => cell.trim())
}

// ----------------------------------------------------------------------- cards

/**
 * Build the long-lived progress card body.
 *
 * The card answers one question — "what is it doing right now" — so it carries a
 * state word, one quantity, and the tool lines; everything else is either folded
 * into a panel or dropped. `subtitle` is where the session name belongs: it is the
 * same on every card of the same chat, so it must not compete with the state word.
 * @param {{title: string, subtitle?: string, state?: string, summary?: string, lines?: string[], panels?: {title: string, body: string, expanded?: boolean}[], footer?: string}} input card content.
 */
export function progressCard(input) {
  const state = input.state ?? 'running'
  const elements = []
  if (typeof input.summary === 'string' && input.summary !== '') elements.push(prose(input.summary))
  if (Array.isArray(input.lines) && input.lines.length > 0) {
    // One element for the whole step list keeps the element count stable across
    // patches, which is what makes the refresh look like an in-place edit.
    elements.push(prose(input.lines.join('\n')))
  }
  for (const item of input.panels ?? []) elements.push(panel({ ...item, body: tidyMd(item.body) }))
  if (typeof input.footer === 'string' && input.footer !== '') elements.push(subtle(input.footer))
  const header = { template: HEADER_TEMPLATE[state] ?? 'grey', title: plain(input.title) }
  // Assembled conditionally: 2.0 rejects properties it does not know, and "no
  // subtitle" has to be an absent key rather than an empty one.
  if (typeof input.subtitle === 'string' && input.subtitle !== '') header.subtitle = plain(input.subtitle, 120)
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'fill', summary: { content: truncateBytes(input.title, 120).text } },
    header,
    body: { direction: 'vertical', elements: elements.slice(0, MAX_CARD_ELEMENTS - 1) },
  }
}

/**
 * Build the question card for one pending user-questions request.
 *
 * Single-select questions use one button per option. Multi-select questions must
 * use a form at body root with checkers and a submit button — and therefore must
 * not be wrapped in a collapsible panel.
 * @param {{rid: string, sessionName: string, questions: any[], note?: string}} input the request.
 */
export function questionCard(input) {
  const elements = []
  const multiple = input.questions.length > 1
  let tableBudget = MAX_TABLES
  input.questions.forEach((question, index) => {
    elements.push(md(multiple ? `**${index + 1}. ${question.question}**` : `**${question.question}**`))
    if (typeof question.detail === 'string' && question.detail !== '') {
      // A plan-review detail can be a whole document: it goes into a panel, and
      // `sanitizeForCard` keeps an embedded image from failing the card.
      elements.push(panel({ title: '详情', body: question.detail }))
    }
    const options = Array.isArray(question.options) ? question.options : []
    if (options.length === 0) {
      elements.push(subtle('这道题没有预设选项，直接回一条文本作答。'))
      elements.push(subtle(`回复格式：#${index + 1} 你的回答`))
      return
    }
    if (question.multiSelect === true) {
      const children = options.map((option, slot) => checker({
        name: `opt_${index}_${slot}`,
        text: `${index + 1}.${slot + 1} ${option.label}`,
        description: typeof option.description === 'string' ? option.description : undefined,
      }))
      children.push(textInput({ name: `free_${index}`, placeholder: '都不合适？写你的答案' }))
      children.push(button({
        text: '提交',
        type: 'primary_filled',
        submit: true,
        name: `submit_${index}`,
        value: { k: 'uq-submit', rid: input.rid, qid: question.id, qindex: index },
      }))
      // A form cannot live inside a panel, and a panel cannot hold a form.
      elements.push(form({ name: `form_${index}`, elements: children }))
      elements.push(subtle('勾选后点「提交」。'))
      return
    }
    const buttons = options.map((option, slot) => button({
      text: `${index + 1}.${slot + 1} ${option.label}`,
      type: 'primary_filled',
      value: { k: 'uq-pick', rid: input.rid, qid: question.id, qindex: index, sel: [option.label] },
    }))
    for (const item of buttons) elements.push(item)
    if (options.some((option) => typeof option.description === 'string' && option.description !== '')) {
      elements.push(subtle(options.map((option, slot) => `${index + 1}.${slot + 1} ${option.label}：${option.description ?? ''}`).join('\n')))
    }
  })
  if (typeof input.note === 'string' && input.note !== '') elements.push(subtle(input.note))
  elements.push(divider())
  elements.push(subtle('也可以直接回文字：1.1 选第一题第一项，多选用 1.1+1.3，自由回答用 #1 内容。'))
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'fill', summary: { content: `等你回：${truncateBytes(input.questions[0]?.question ?? '提问', 60).text}` } },
    header: {
      template: 'orange',
      title: plain(`等你回 · ${input.sessionName}`),
      subtitle: plain(multiple ? `共 ${input.questions.length} 题` : ''),
    },
    body: { direction: 'vertical', elements: elements.slice(0, MAX_CARD_ELEMENTS - 1) },
  }
}

/**
 * The approval card: who is asking for what, and two ways to answer.
 *
 * Two buttons only. The host also knows `allowed-always`, and this bridge never
 * offers it: one tap must not turn a single decision into a standing permission.
 * The wait is printed on the card so the user knows how long the silence lasts —
 * and that the silence is read as "cancelled", not as a refusal.
 */
export function approvalCard(input) {
  const elements = []
  elements.push(md(`**${input.toolName ?? '工具'}** 想要执行一次操作。`))
  if (typeof input.argsPreview === 'string' && input.argsPreview !== '') {
    elements.push(md(`\`${truncateBytes(input.argsPreview, 160).text}\``))
  }
  if (typeof input.reason === 'string' && input.reason !== '') {
    elements.push(subtle(`理由：${truncateBytes(input.reason, 300).text}`))
  }
  elements.push(subtle(`会话：${input.sessionName ?? ''}${input.callId === undefined ? '' : ` · 调用 ${String(input.callId).slice(0, 12)}`}`))
  elements.push(button({ text: '允许一次', type: 'primary_filled', value: { k: 'ap-allow', rid: input.rid } }))
  elements.push(button({ text: '取消', type: 'danger', value: { k: 'ap-cancel', rid: input.rid } }))
  elements.push(divider())
  const minutes = Math.max(1, Math.round(Number(input.timeoutMs ?? 120_000) / 60_000))
  elements.push(subtle(`也可以回文字：1（允许）/ 2（取消）。${minutes} 分钟内不答，按取消处理——没答不等于拒绝。`))
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'fill', summary: { content: `等你批：${truncateBytes(input.toolName ?? '工具', 40).text}` } },
    header: {
      template: 'red',
      title: plain(`等你批 · ${input.sessionName ?? ''}`),
      subtitle: plain('审批请求'),
    },
    body: { direction: 'vertical', elements: elements.slice(0, MAX_CARD_ELEMENTS - 1) },
  }
}

/** A one-shot notification card. */
export function noticeCard({ title, body, state = 'idle' }) {
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'fill' },
    header: { template: HEADER_TEMPLATE[state] ?? 'grey', title: plain(title) },
    body: { direction: 'vertical', elements: [md(truncateBytes(body, PANEL_BODY_BYTES).text)] },
  }
}

/** Everything markdown-shaped removed, for measuring and for a plain preview. */
export function plainText(markdown) {
  let fence = false
  const parts = []
  for (let line of String(markdown ?? '').split('\n')) {
    if (FENCE_LINE.test(line)) { fence = !fence; continue }
    if (fence) continue
    // A table row is never a preview: `| 项 | 值 |` as a chat-list line is noise.
    if (/^\s*\|/.test(line)) continue
    line = line
      .replace(/<[^>]+>/g, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^\s*(#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)、]\s+)/, '')
      .replace(/[*_`~]/g, '')
      .replace(/^\s*[-=|:]+\s*$/, '')
      .trim()
    if (line !== '') parts.push(line)
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

export const TITLE_LIMIT = 20
/** Under this much plain text (one paragraph), a card needs no header at all. */
const SHORT_ANSWER_CHARS = 60

/**
 * The header title for an answer card, or '' when the answer does not need one.
 *
 * The live card showed the same sentence twice: once as a big coloured heading,
 * once as the first line of the body. So the header only exists when it can say
 * something the body does not immediately repeat:
 *  * a short answer (one paragraph, under `SHORT_ANSWER_CHARS`) gets NO header —
 *    the body is right there and a title would just be a duplicate;
 *  * otherwise the title is the answer's first real sentence, capped at
 *    `TITLE_LIMIT` characters, with every markdown marker stripped — a `**` or a
 *    backtick in a header renders literally and reads like a bug;
 *  * when no sentence can be extracted at all, it falls back to the state word plus
 *    the session name (`已完成 · 统筹`), which is what the progress card says.
 * @param {string} markdown the answer.
 * @param {{state?: string, sessionName?: string}} [options] what the card says about itself.
 */
export function answerTitle(markdown, { state = 'done', sessionName = '' } = {}) {
  const body = String(markdown ?? '')
  const plainBody = plainText(body)
  const paragraphs = body.split(/\n\s*\n/).filter((part) => part.trim() !== '')
  if (paragraphs.length <= 1 && plainBody.length <= SHORT_ANSWER_CHARS) return ''
  // Table rows are not sentences: skip them when looking for the first real one,
  // so an answer that opens with a table is titled by the sentence below it.
  const prose = body.split('\n').filter((line) => !/^\s*\|/.test(line)).join('\n')
  const gist = plainText(gistOf(prose, TITLE_LIMIT + 10))
  if (gist !== '') return gist.length > TITLE_LIMIT ? `${gist.slice(0, TITLE_LIMIT - 1)}…` : gist
  const word = STATE_WORD[state] ?? '回答'
  return sessionName === '' ? word : `${word} · ${sessionName}`
}

/**
 * Build a result card from a long answer, splitting into as many cards as needed.
 *
 * The header is derived here from the markdown rather than passed in, so every
 * caller gets the same title policy (`answerTitle`). A short answer produces a
 * card with NO `header` key at all — 2.0 allows it, and an absent key is the only
 * way to say "no title" without leaving an empty one behind.
 * @param {{markdown: string, state?: string, sessionName?: string, title?: string}} input result content.
 */
export function resultCards({ markdown, state = 'done', sessionName = '' }) {
  const pieces = splitForCards(tidyMd(sanitizeForCard(markdown)))
  const head = answerTitle(markdown, { state, sessionName })
  const preview = head === '' ? plainText(markdown) : head
  return pieces.map((piece, index) => {
    const label = pieces.length > 1 ? `${head === '' ? '回答' : head}（${index + 1}/${pieces.length}）` : head
    const elements = []
    const table = tableFromMarkdown(piece)
    if (table === null) {
      elements.push(md(piece))
    } else {
      for (const line of table.before) if (line.trim() !== '') elements.push(md(line))
      elements.push(table.table)
      for (const line of table.after) if (line.trim() !== '') elements.push(md(line))
    }
    const card = {
      schema: '2.0',
      config: { update_multi: true, width_mode: 'fill', summary: { content: truncateBytes(preview === '' ? '回答' : preview, 120).text } },
      body: { direction: 'vertical', elements: elements.slice(0, MAX_CARD_ELEMENTS - 1) },
    }
    if (label !== '') card.header = { template: HEADER_TEMPLATE[state] ?? 'grey', title: plain(label) }
    return card
  })
}

/** Count every `tag` node, which is what the 200-element cap counts. */
export function countElements(node) {
  if (node === null || typeof node !== 'object') return 0
  let total = 0
  if (typeof node.tag === 'string') total += 1
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const item of value) total += countElements(item)
    else if (value !== null && typeof value === 'object') total += countElements(value)
  }
  return total
}

/** Serialize a card for the message API, refusing one that cannot be sent. */
export function serialize(card) {
  const content = JSON.stringify(card)
  const bytes = byteLength(content)
  if (bytes > CARD_BYTE_LIMIT) {
    throw new Error(`card is ${bytes} bytes, over the ${CARD_BYTE_LIMIT} byte limit`)
  }
  const elements = countElements(card)
  if (elements > MAX_CARD_ELEMENTS) {
    throw new Error(`card has ${elements} elements, over the ${MAX_CARD_ELEMENTS} element limit`)
  }
  return content
}

/**
 * The one-line gist of an answer: its first real sentence, markdown stripped.
 *
 * The card header is the only part of a long message a phone shows in the chat
 * list and in a notification, so it carries the answer's opening sentence rather
 * than a generic "回复". Adapted from the company bridge (`relay.mjs:3198-3210`).
 * @param {string} markdown the answer.
 * @param {number} [limit] max characters before an ellipsis.
 */
export function gistOf(markdown, limit = 40) {
  let fence = false
  for (let line of String(markdown ?? '').split('\n')) {
    if (FENCE_LINE.test(line)) { fence = !fence; continue }
    if (fence) continue
    line = line
      .replace(/<[^>]+>/g, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^\s*(#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)、]\s*)/, '')
      .replace(/[*_`~]/g, '')
      .replace(/^\s*[-=|:]+\s*$/, '')
      .trim()
    if (line === '') continue
    const sentence = line.match(/^(.+?[。！？!?；])/)
    let gist = (sentence === null ? line : sentence[1]).replace(/[。；]$/, '').trim()
    if (gist.length > limit) gist = `${gist.slice(0, limit - 1)}…`
    return gist
  }
  return ''
}

/** True when a Feishu error code means "the content is bad", not "the chat is gone". */
export function isContentError(code) {
  const numeric = Number(code)
  if (!Number.isFinite(numeric)) return false
  return numeric === 230099 || numeric === 230025 || numeric === 99992402 || numeric === 11310 || (numeric >= 200500 && numeric < 201000)
}
