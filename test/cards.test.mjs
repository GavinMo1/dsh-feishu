// Card-layer and cadence tests: the parts where a wrong constant produces a
// card that never renders, or a refresh loop that starves the answer.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  sanitizeForCard, splitForText, splitForCards, truncateBytes, byteLength,
  progressCard, questionCard, resultCards, serialize, countElements,
  tidyMd, mendEmphasis, gistOf, subtle, answerTitle, plainText, TITLE_LIMIT,
  CARD_BYTE_LIMIT, MAX_CARD_ELEMENTS, isContentError,
} from '../lib/cards.js'
import { ChatRateLimiter } from '../lib/ratelimit.js'
import { CardModel, reasonLabel, stateForReason, messageText, formatDuration } from '../lib/cardmodel.js'

// Every property 2.0 rejects when it is present. A single stray 1.0 field fails
// the whole send, so this is an allowlist check rather than a spot fix.
const FORBIDDEN_KEYS = ['wide_screen_mode', 'use_customized_collapse', 'action_type']
const FORBIDDEN_TAGS = ['note', 'action']

function walk(node, visit) {
  if (node === null || typeof node !== 'object') return
  visit(node)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const item of value) walk(item, visit)
    else if (value !== null && typeof value === 'object') walk(value, visit)
  }
}

function findTag(node, tag) {
  const hits = []
  walk(node, (item) => { if (item.tag === tag) hits.push(item) })
  return hits
}

// ------------------------------------------------------------------ sanitize

test('sanitize: a markdown image with a local path becomes text, not an image', () => {
  // Feishu resolves the source as an img_key; a path fails the WHOLE card (230099/200570).
  const clean = sanitizeForCard('see ![shot](C:/tmp/a.png) here')
  assert.ok(!clean.includes('!['), clean)
  assert.match(clean, /🖼 shot：C:\/tmp\/a\.png/)
})

test('sanitize: a real img_ key is preserved', () => {
  const original = '![x](img_v2_abc-123)'
  assert.equal(sanitizeForCard(original), original)
})

test('sanitize: an indented or quoted code fence is hoisted to column zero', () => {
  assert.equal(sanitizeForCard('- item\n  ```js\n  x\n  ```'), '- item\n```js\n  x\n```')
  assert.equal(sanitizeForCard('> ```\n> y\n> ```'), '```\n> y\n```')
})

// ------------------------------------------------------------------- splitting

test('split: a cut inside a code fence closes and reopens it', () => {
  const markdown = ['```js', ...Array.from({ length: 400 }, (_, index) => `const v${index} = ${index}`), '```'].join('\n')
  const pieces = splitForCards(markdown, 2000)
  assert.ok(pieces.length > 1)
  for (const piece of pieces) {
    const fences = (piece.match(/^```/gm) ?? []).length
    assert.equal(fences % 2, 0, `unbalanced fences in a piece:\n${piece.slice(0, 80)}`)
  }
})

test('split: text splitting is byte-bounded and lossless', () => {
  const text = `${'中'.repeat(6000)}\nplain tail`
  const chunks = splitForText(text, 4096)
  for (const chunk of chunks) assert.ok(byteLength(chunk) <= 4096 + 4, 'each chunk fits its budget')
  assert.equal(chunks.join(''), text, 'nothing is dropped and nothing is duplicated')
})

test('truncate: never splits a multi-byte character', () => {
  const cut = truncateBytes('中'.repeat(100), 40)
  assert.equal(cut.truncated, true)
  assert.ok(Buffer.from(cut.text, 'utf8').toString('utf8') === cut.text)
})

// ---------------------------------------------------------------- card hygiene

test('cards: no 1.0 property or tag leaks into a 2.0 card', () => {
  const cards = [
    progressCard({ title: 't', state: 'running', summary: 's', lines: ['l'], panels: [{ title: 'p', body: 'b' }], footer: 'f' }),
    questionCard({ rid: 'q1', sessionName: 's', questions: [{ id: 'q', question: 'Q', options: [{ label: 'A' }, { label: 'B' }] }] }),
    resultCards({ title: 'r', markdown: '# hi' })[0],
  ]
  for (const card of cards) {
    assert.equal(card.schema, '2.0')
    walk(card, (node) => {
      for (const key of FORBIDDEN_KEYS) assert.equal(key in node, false, `forbidden key ${key}`)
      if (typeof node.tag === 'string') assert.equal(FORBIDDEN_TAGS.includes(node.tag), false, `forbidden tag ${node.tag}`)
    })
    assert.ok(Array.isArray(card.body.elements), 'elements live under body')
    assert.equal('elements' in card, false, 'never at the root')
  }
})

test('cards: the three title vocabularies are not mixed', () => {
  const card = progressCard({ title: 't', panels: [{ title: 'p', body: 'b' }] })
  assert.equal(card.header.title.tag, 'plain_text')
  const panel = findTag(card, 'collapsible_panel')[0]
  assert.equal(panel.header.title.tag, 'plain_text')
})

test('cards: a multi-select question is a root-level form with named checkers and a submit button', () => {
  const card = questionCard({
    rid: 'q1', sessionName: 's',
    questions: [{ id: 'q1', question: '选几个', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }],
  })
  const forms = findTag(card, 'form')
  assert.equal(forms.length, 1, 'exactly one form')
  assert.ok(card.body.elements.includes(forms[0]), 'the form must sit at body root, not inside a panel')
  const checkers = findTag(card, 'checker')
  assert.equal(checkers.length, 2)
  for (const item of checkers) assert.equal(typeof item.name, 'string', 'a checker without a name fails the submit (200530)')
  assert.equal(checkers[0].text.tag, 'lark_md')
  const submit = findTag(card, 'button').find((item) => item.form_action_type === 'submit')
  assert.ok(submit !== undefined, 'multi-select needs a submit button')
  for (const panel of findTag(card, 'collapsible_panel')) {
    assert.equal(findTag(panel, 'form').length, 0, 'a form may not be nested in a panel')
  }
})

test('cards: a single-select question uses buttons and no form', () => {
  const card = questionCard({ rid: 'q1', sessionName: 's', questions: [{ id: 'a', question: 'Q', options: [{ label: 'A' }] }] })
  assert.equal(findTag(card, 'form').length, 0)
  const buttons = findTag(card, 'button')
  assert.equal(buttons.length, 1)
  assert.deepEqual(buttons[0].behaviors[0].value.sel, ['A'])
  assert.equal(buttons[0].text.tag, 'plain_text')
})

test('cards: an option-less question asks for free text instead of rendering nothing', () => {
  const card = questionCard({ rid: 'q1', sessionName: 's', questions: [{ id: 'a', question: '随便说说', options: [] }] })
  assert.equal(findTag(card, 'button').length, 0)
  const text = JSON.stringify(card)
  assert.match(text, /直接回一条文本作答/)
})

test('cards: the element and byte guards fire before the send', () => {
  const many = progressCard({ title: 't', lines: Array.from({ length: 400 }, (_, index) => `line ${index}`) })
  assert.ok(countElements(many) <= MAX_CARD_ELEMENTS)
  const huge = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'x'.repeat(CARD_BYTE_LIMIT + 10) }] } }
  assert.throws(() => serialize(huge), /over the 30720 byte limit/)
})

test('cards: a content error is told apart from a missing chat', () => {
  assert.equal(isContentError(230099), true)
  assert.equal(isContentError(230025), true)
  assert.equal(isContentError(11310), true)
  assert.equal(isContentError(230002), false)
})

// --------------------------------------------------------------- rate limiting

test('rate limiter: a chat cannot exceed its burst, and priority still queues', async () => {
  let clock = 0
  const sleeps = []
  const limiter = new ChatRateLimiter({
    qps: 4, burst: 2,
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms },
  })
  await limiter.take('oc_1')
  await limiter.take('oc_1')
  assert.equal(sleeps.length, 0, 'the first burst needs no waiting')
  await limiter.take('oc_1')
  assert.equal(sleeps.length, 1, 'the third call waits for a refill')
  assert.ok(sleeps[0] >= 200 && sleeps[0] <= 300, `expected ~250ms for a 4 QPS bucket, got ${sleeps[0]}`)
  assert.equal(limiter.tokens('oc_2'), 2, 'buckets are per chat')
})

// ------------------------------------------------------------------ card model

test('card model: a turn produces few visible lines and one bounded result', () => {
  const model = new CardModel({ sessionName: '统筹' })
  model.apply({ type: 'turn/start', data: { turn: 1 } })
  for (let step = 1; step <= 30; step += 1) {
    model.apply({ type: 'step/start', data: { turn: 1, step } })
    model.apply({ type: 'tool/call', data: { turn: 1, step, callId: `c${step}`, name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
    model.apply({ type: 'tool/result', data: { turn: 1, step, callId: `c${step}`, message: { content: [{ type: 'text', text: `out ${step}` }] } } })
  }
  const snap = model.snapshot()
  // 0.1.5: eight lines, because the card face is a "what now" strip, not a log.
  assert.ok(snap.lines.length <= 8, 'the line list stays bounded')
  assert.equal(snap.panels.length, 0, 'a running card carries no panel — that is what kept the patch from reflowing')
  assert.equal(snap.state, 'running')
})

test('card model: a reason maps to a stable label and state', () => {
  assert.equal(reasonLabel({ kind: 'completed' }), 'completed')
  assert.equal(reasonLabel({ kind: 'aborted', reason: { kind: 'feishu-stop' } }), 'aborted:feishu-stop')
  assert.equal(reasonLabel('legacy'), 'legacy')
  assert.equal(stateForReason({ kind: 'completed' }), 'done')
  assert.equal(stateForReason({ kind: 'aborted', reason: { kind: 'feishu-stop' } }), 'idle')
  assert.equal(stateForReason({ kind: 'error', error: { code: 'X' } }), 'failed')
})

test('card model: assistant text is extracted from the content array, not from a string cast', () => {
  assert.equal(messageText({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }), 'ab')
  assert.equal(messageText({ content: 'plain' }), 'plain')
  assert.equal(messageText({}), '')
})

test('card model: reasoning blocks never reach the visible text', () => {
  // The live symptom: the chat showed the model's thinking above the answer.
  // A reasoning block carries `text` too, so "collect every block with a text
  // field" put both in the result body.
  const message = {
    content: [
      { type: 'reasoning', text: 'The bridge works. Now: report success...' },
      { type: 'text', text: '通了 —— 你这条消息就是它落在 DSH 里的原样。' },
    ],
  }
  assert.equal(messageText(message), '通了 —— 你这条消息就是它落在 DSH 里的原样。')
  const model = new CardModel({ sessionName: '统筹' })
  model.apply({ type: 'turn/start', data: { turn: 1 } })
  model.apply({ type: 'assistant/message', data: { message } })
  assert.equal(model.resultText, '通了 —— 你这条消息就是它落在 DSH 里的原样。')
  assert.doesNotMatch(model.resultText, /report success/)
})

test('card model: a type-less block still counts as text (older shapes)', () => {
  assert.equal(messageText({ content: [{ text: 'a' }, { type: 'text', text: 'b' }] }), 'ab')
})

test('card model: two assistant messages append, reasoning still excluded', () => {
  const model = new CardModel({ sessionName: 's' })
  model.apply({ type: 'turn/start', data: { turn: 1 } })
  model.apply({ type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'think-1' }, { type: 'text', text: 'one' }] } } })
  model.apply({ type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'think-2' }, { type: 'text', text: 'two' }] } } })
  assert.equal(model.resultText, 'one\n\ntwo')
})

// ------------------------------------------------------------ markdown hygiene
//
// The live symptom: `**加粗**` showed up as literal asterisks. Not because the
// element was the wrong type — it was `markdown` all along — but because Feishu
// only renders bold when the syntax has a space on both sides, and because a cut
// inside a bold span leaves half a marker at each end.

test('CASE cards: tidyMd puts a space around bold that hugs text', () => {
  console.log('CASE cards: tidyMd puts a space around bold that hugs text')
  assert.equal(tidyMd('这是**重点**内容'), '这是 **重点** 内容')
  assert.equal(tidyMd('中文**粗体**中文'), '中文 **粗体** 中文')
  // 0.1.9: full-width punctuation carries its own spacing, so nothing is added —
  // the live card showed `发图 。` and that is a typo, not a fix.
  assert.equal(tidyMd('**通了**：这是回答'), '**通了**：这是回答')
  // Already spaced: leave it alone rather than doubling the space.
  assert.equal(tidyMd('已经 **留白** 的'), '已经 **留白** 的')
})

test('CASE cards: tidyMd lifts a bold-only line into a heading and a rule into hr', () => {
  console.log('CASE cards: tidyMd lifts a bold-only line into a heading and a rule into hr')
  assert.equal(tidyMd('**小结**：\n---\n正文'), '### 小结\n<hr>\n正文')
  // Two spaces of indent is not a sub-list in Feishu; four is.
  assert.equal(tidyMd('  - 子项'), '    - 子项')
  assert.equal(tidyMd('- 顶层'), '- 顶层')
})

test('CASE cards: tidyMd never rewrites fenced code', () => {
  console.log('CASE cards: tidyMd never rewrites fenced code')
  const code = '```js\nconst a = **b**\n```'
  assert.equal(tidyMd(code), code)
  // A bold-looking line inside a fence is source text, not a heading.
  assert.equal(tidyMd('```\n**not a heading**\n```'), '```\n**not a heading**\n```')
})

test('CASE cards: prose stays a markdown element and keeps its markers', () => {
  console.log('CASE cards: prose stays a markdown element and keeps its markers')
  const card = progressCard({
    title: '已完成 · 1 步 · 用时 3 秒',
    summary: '结论：**通了**，见 `cards.js` 与 [说明](https://open.feishu.cn)',
    lines: ['▸ bash · npm test', '✓ bash · npm test'],
    panels: [{ title: '过程', body: '**输出**：\n```js\nconst a = 1\n```' }],
  })
  const summary = card.body.elements[0]
  assert.equal(summary.tag, 'markdown', 'prose must never degrade to plain_text')
  assert.equal(typeof summary.content, 'string')
  assert.match(summary.content, /\*\*通了\*\*，/, 'bold survives next to a Chinese comma, with no added space')
  assert.match(summary.content, /`cards\.js`/, 'inline code survives')
  assert.match(summary.content, /\[说明\]\(https:\/\/open\.feishu\.cn\)/, 'a link survives with its schema')
  const panel = findTag(card, 'collapsible_panel')[0]
  assert.match(panel.elements[0].content, /### 输出/, 'a bold-only line inside a panel becomes a heading too')
  assert.match(panel.elements[0].content, /```js/, 'the fence survives')
})

test('CASE cards: the question card keeps its current rendering', () => {
  console.log('CASE cards: the question card keeps its current rendering')
  // Scoped on purpose (2026-11-26): tidyMd covers the progress and result cards
  // only; the question card has not been seen on a real device yet.
  const card = questionCard({ rid: 'q1', sessionName: 's', questions: [{ id: 'a', question: '**要不要**改？', options: [{ label: 'A' }] }] })
  const raw = JSON.stringify(card)
  assert.match(raw, /\*\*要不要\*\*/, 'no injected spaces in the question text')
  assert.doesNotMatch(raw, /###/, 'a bold-only question line must not become a heading')
})

test('CASE cards: a split keeps every bold marker paired', () => {
  console.log('CASE cards: a split keeps every bold marker paired')
  // Measured before the fix: three pieces carrying 1, 1, 0 markers.
  const markdown = `开头一行\nmd 中间\n**${'很长的粗体'.repeat(80)}\n还是粗体**\n结尾一行`
  const pieces = splitForCards(markdown, 400)
  assert.equal(pieces.length, 3, 'the fixture has to straddle three pieces')
  for (const [index, piece] of pieces.entries()) {
    const markers = (piece.match(/\*\*/g) ?? []).length
    assert.equal(markers % 2, 0, `piece ${index + 1} carries ${markers} markers:\n${piece.slice(0, 60)}`)
  }
  // Only markers were added, no words: the text itself is unchanged.
  assert.equal(pieces.join('').replace(/\*\*/g, ''), markdown.replace(/\*\*/g, ''))
})

test('CASE cards: fences and emphasis both survive the same cut', () => {
  console.log('CASE cards: fences and emphasis both survive the same cut')
  const lines = ['开头', '**' + '粗体'.repeat(120), '仍粗体**', '```js', ...Array.from({ length: 120 }, (_, i) => `const v${i} = ${i}`), '```', '结尾']
  const pieces = splitForCards(lines.join('\n'), 600)
  assert.ok(pieces.length > 2)
  for (const [index, piece] of pieces.entries()) {
    assert.equal(((piece.match(/\*\*/g) ?? []).length) % 2, 0, `piece ${index + 1} unbalanced bold`)
    assert.equal(((piece.match(/^```/gm) ?? []).length) % 2, 0, `piece ${index + 1} unbalanced fence`)
  }
})

test('CASE cards: mendEmphasis reports the marker a chunk was cut inside', () => {
  console.log('CASE cards: mendEmphasis reports the marker a chunk was cut inside')
  assert.equal(mendEmphasis('**未闭合'), '**')
  assert.equal(mendEmphasis('**已闭合**'), '')
  assert.equal(mendEmphasis('__未闭合'), '__')
  assert.equal(mendEmphasis('普通文字'), '')
  // A `**` inside a fence is source text, never a pairing to mend.
  assert.equal(mendEmphasis('```\n**literal\n```'), '')
})

// ------------------------------------------------- 0.1.7: markers stay paired
//
// The live regression: `**`Typing`**` came back as `Typing ** ,` — the opening
// marker gone, the rest pushed after the content, the span broken in the middle.
// Two causes, both from matching text instead of pairing markers: a whole-line
// bold regex with `.+?` could swallow a line holding two spans (and eat the first
// marker as a heading marker), and a `\S` regex could put a space BETWEEN a marker
// and what it wraps. The rule is now: spaces go outside a pair, never inside.

/** Markers paired left to right; reports any whitespace sitting INSIDE a pair. */
function innerSpaces(text) {
  const bad = []
  for (const mark of ['**', '__']) {
    const at = []
    let from = 0
    for (;;) {
      const index = text.indexOf(mark, from)
      if (index < 0) break
      from = index + mark.length
      at.push(index)
    }
    at.forEach((index, slot) => {
      const opening = slot % 2 === 0
      const after = text[index + mark.length] ?? 'x'
      const before = text[index - 1] ?? 'x'
      if (opening && /\s/.test(after)) bad.push(text.slice(index, index + 8))
      if (!opening && /\s/.test(before)) bad.push(text.slice(Math.max(0, index - 8), index + 2))
    })
  }
  return bad
}

test('CASE cards: bold wrapping inline code is downgraded to the code alone', () => {
  console.log('CASE cards: bold wrapping inline code is downgraded to the code alone')
  // 0.1.9: the live card shows `**` + code + `**` as three literal pieces — the
  // platform cannot nest a code span inside bold, so pairing was never the issue.
  // Dropping the markers keeps the code, which is the part that carries meaning.
  assert.equal(tidyMd('换成 **`Typing`**。'), '换成 `Typing`。')
  assert.equal((tidyMd('换成 **`Typing`**。').match(/\*\*/g) ?? []).length, 0, 'no literal asterisks left')
  assert.equal(tidyMd('x**`c`**y'), 'x`c`y')
  // Mixed content loses the decoration too, and keeps every word.
  assert.equal(tidyMd('**先用 `Typing` 再删**'), '先用 `Typing` 再删')
  // A code span of its own is untouched, and so is plain bold next to it.
  assert.equal(tidyMd('`**字面**` 与 **真粗**'), '`**字面**` 与 **真粗**')
})

test('CASE cards: bold hugging Chinese still gets a space, outside only', () => {
  console.log('CASE cards: bold hugging Chinese still gets a space, outside only')
  // The 0.1.5 rule that must not regress: a letter beside the pair gets a space.
  assert.equal(tidyMd('这是一个**重点**，'), '这是一个 **重点**，')
  assert.equal(tidyMd('前文**重点**后文'), '前文 **重点** 后文')
})

test('CASE cards: two bold spans on one line never become a heading', () => {
  console.log('CASE cards: two bold spans on one line never become a heading')
  // `.+?` used to match across both spans: the first marker was eaten as a
  // heading marker and the rest were stranded mid-line.
  for (const line of ['**粗一**接着**粗二**', '**a** b **c**', '**a** and **b**']) {
    const out = tidyMd(line)
    assert.doesNotMatch(out, /^###/, `${line} is a paragraph, not a section label`)
    assert.equal((out.match(/\*\*/g) ?? []).length, 4, `both pairs survive in ${line}`)
    assert.deepEqual(innerSpaces(out), [])
  }
  // A line that really is one label still becomes a heading.
  assert.equal(tidyMd('**小结**：'), '### 小结')
})

test('CASE cards: full-width punctuation gets no space on either side', () => {
  console.log('CASE cards: full-width punctuation gets no space on either side')
  // 0.1.9: `发图。` became `发图 。` on the live card. These characters already
  // carry their own breathing room in CJK typesetting, so the pair is not padded
  // against them — on either side.
  for (const punct of ['，', '。', '：', '；', '！', '？', '、', '）', '》', '」', '』']) {
    assert.equal(tidyMd(`前文**重点**${punct}后文`), `前文 **重点**${punct}后文`, `no space after ${punct}`)
    assert.equal(tidyMd(`${punct}**重点**后文`), `${punct}**重点** 后文`, `no space before ${punct}`)
  }
  // A letter still gets its space, so the pair is padded only where it matters.
  assert.equal(tidyMd('前文**重点**后文'), '前文 **重点** 后文')
})

test('CASE cards: a bold span that wraps a line break closes with its space', () => {
  console.log('CASE cards: a bold span that wraps a line break closes with its space')
  const out = tidyMd('**跨行粗体\n第二行还是粗体**结束')
  assert.equal(out, '**跨行粗体\n第二行还是粗体** 结束')
  assert.deepEqual(innerSpaces(out), [])
  // A blank line ends the paragraph: the next one must not inherit an open span.
  assert.equal(tidyMd('**没闭合\n\n新段落**x'), '**没闭合\n\n新段落**x', 'nothing is invented across a paragraph break')
})

test('CASE cards: __ written bold is paired like the asterisk form', () => {
  console.log('CASE cards: __ written bold is paired like the asterisk form')
  assert.equal(tidyMd('__下划线粗体__后面'), '__下划线粗体__ 后面')
  assert.equal(tidyMd('前面__下划线粗体__'), '前面 __下划线粗体__')
  assert.deepEqual(innerSpaces(tidyMd('前面__下划线粗体__后面')), [])
})

test('CASE cards: a marker inside inline code is text, not a marker', () => {
  console.log('CASE cards: a marker inside inline code is text, not a marker')
  const line = '`**字面**` 与 **真粗**'
  assert.equal(tidyMd(line), line, 'the code span keeps its asterisks and gets no inner space')
  // `***x***` is bold+italic, a different construct: leave the run alone.
  assert.equal(tidyMd('***粗斜体***'), '***粗斜体***')
})

test('CASE cards: a cut right after an opening marker moves it instead of doubling it', () => {
  console.log('CASE cards: a cut right after an opening marker moves it instead of doubling it')
  // Appending a closer to a chunk that already ends with the opener gives `****`,
  // which Feishu shows as literal text.
  const pieces = splitForCards(`${'a'.repeat(118)}**${'b'.repeat(200)}**`, 120)
  assert.ok(pieces.length > 1)
  assert.equal((pieces[0].match(/\*\*/g) ?? []).length, 0, 'the dangling opener left')
  assert.ok(pieces[1].startsWith('**'), 'and reopened the next chunk')
  for (const piece of pieces) assert.equal((piece.match(/\*\*/g) ?? []).length % 2, 0, 'every chunk balanced')
})

test('CASE cards: mendEmphasis ignores a marker inside inline code', () => {
  console.log('CASE cards: mendEmphasis ignores a marker inside inline code')
  assert.equal(mendEmphasis('`**` 两个字面星号'), '', 'a code span is not an open bold')
  assert.equal(mendEmphasis('**真的没闭合'), '**')
})

test('CASE cards: no marker hugs its own content anywhere in a result card', () => {
  console.log('CASE cards: no marker hugs its own content anywhere in a result card')
  const markdown = [
    '换成 **`Typing`**。语义是"正在处理"',
    '并且要求它**先用真凭据验一次加+删**，确认这个 emoji key 合法再写死',
    '**粗一**接着**粗二**',
    '**跨行粗体',
    '第二行还是粗体**结束',
    '__下划线粗体__后面',
    '`**字面**` 与 **真粗**',
  ].join('\n')
  const card = resultCards({ title: 't', markdown })[0]
  const content = card.body.elements.map((element) => element.content ?? '').join('\n')
  assert.deepEqual(innerSpaces(content), [], 'a space between a marker and its content breaks the span')
  assert.equal((content.match(/\*\*/g) ?? []).length % 2, 0, 'every marker still paired')
  assert.doesNotMatch(content, /^###/m, 'no paragraph was mistaken for a section label')
})
//
// ------------------------------------------------------- 0.1.5: presentation
//
// The card used to be a transcript: turn counter, step numbers, answer length, end
// reason and a footer, all at body size, plus up to four expanded output panels.
// Two of those cards stacked in a chat read as a wall. These cases pin the split
// between "what the card face says" and "what the process panel keeps".

/** A model on a fake clock, so a duration is a number and not a wall-clock race. */
function clockModel(sessionName = '统筹') {
  let now = 1_700_000_000_000
  const model = new CardModel({ sessionName, now: () => now })
  return { model, tick: (ms) => { now += ms } }
}

/** The card face: everything the user sees without expanding anything. */
const faceOf = (card) => card.body.elements
  .filter((element) => element.tag !== 'collapsible_panel')
  .map((element) => element.content ?? '')
  .join('\n')

test('CASE cards: every state maps to its own template', () => {
  console.log('CASE cards: every state maps to its own template')
  const templateOf = (state) => progressCard({ title: 't', state }).header.template
  assert.equal(templateOf('running'), 'wathet', 'running is the light blue, not the saturated blue slab')
  assert.equal(templateOf('done'), 'green')
  assert.equal(templateOf('failed'), 'red')
  assert.equal(templateOf('waiting'), 'orange')
  assert.equal(templateOf('idle'), 'grey')
  const all = ['running', 'done', 'failed', 'waiting', 'idle'].map(templateOf)
  assert.equal(new Set(all).size, all.length, 'no two states share a colour')
})

test('CASE cards: a subtitle is plain_text and absent when empty', () => {
  console.log('CASE cards: a subtitle is plain_text and absent when empty')
  const withSub = progressCard({ title: 't', subtitle: '统筹 · 11:27 开始' })
  assert.equal(withSub.header.subtitle.tag, 'plain_text')
  assert.equal(withSub.header.subtitle.content, '统筹 · 11:27 开始')
  // 2.0 rejects what it does not know: "no subtitle" must be an absent key.
  const without = progressCard({ title: 't', subtitle: '' })
  assert.equal('subtitle' in without.header, false)
})

test('CASE cards: grey small text uses the notation size', () => {
  console.log('CASE cards: grey small text uses the notation size')
  const element = subtle('每做一步刷新一次')
  assert.equal(element.tag, 'markdown')
  assert.equal(element.text_size, 'notation', 'notations is the documented 12px auxiliary size')
  assert.match(element.content, /color='grey'/)
})

test('CASE cards: gistOf takes the first real sentence', () => {
  console.log('CASE cards: gistOf takes the first real sentence')
  assert.equal(gistOf('**通了**：消息落进会话了。后面还有。'), '通了：消息落进会话了')
  assert.equal(gistOf('# 标题\n\n第一句正文。第二句。'), '标题')
  assert.equal(gistOf('```js\nconst a = 1\n```\n正文第一句。'), '正文第一句', 'fenced code never becomes the gist')
  assert.equal(gistOf('[说明](https://open.feishu.cn) 说完了。'), '说明 说完了')
  assert.equal(gistOf(''), '')
  assert.equal(gistOf('很长'.repeat(50)), `${'很长'.repeat(50).slice(0, 39)}…`)
})

test('CASE card model: durations read well on a phone', () => {
  console.log('CASE card model: durations read well on a phone')
  assert.equal(formatDuration(0), '0 秒')
  assert.equal(formatDuration(12_400), '12 秒')
  assert.equal(formatDuration(65_000), '1 分 5 秒')
  assert.equal(formatDuration(120_000), '2 分')
  assert.equal(formatDuration(3_900_000), '1 小时 5 分')
})

test('CASE card model: the title carries the state and one quantity', () => {
  console.log('CASE card model: the title carries the state and one quantity')
  const { model, tick } = clockModel()
  const start = model.apply({ type: 'turn/start', data: { turn: 100 } })
  assert.equal(start.card.title, '运行中 · 0 步 · 0 秒')
  assert.match(start.card.subtitle, /^统筹 · \d{2}:\d{2} 开始$/, 'the session name and start time live in the subtitle')
  for (let index = 1; index <= 3; index += 1) {
    model.apply({ type: 'tool/call', data: { callId: `c${index}`, name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
  }
  tick(12_000)
  assert.equal(model.snapshot().title, '运行中 · 3 步 · 12 秒')
  const end = model.apply({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(end.card.title, '已完成 · 3 步 · 用时 12 秒')
  assert.doesNotMatch(end.card.title, /第 100 轮|统筹|completed/)
})

test('CASE card model: the turn counter, step numbers and end reason stay off the card', () => {
  console.log('CASE card model: the turn counter, step numbers and end reason stay off the card')
  const { model, tick } = clockModel()
  model.apply({ type: 'turn/start', data: { turn: 100 } })
  model.apply({ type: 'step/start', data: { step: 1 } })
  model.apply({ type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
  model.apply({ type: 'tool/result', data: { callId: 'c1', message: { content: [{ type: 'text', text: 'out' }] } } })
  model.apply({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '通了。' }] } } })
  tick(3000)
  const end = model.apply({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  const card = progressCard(end.card)
  const face = faceOf(card)
  assert.doesNotMatch(face, /第 100 轮/, 'the turn counter is internal bookkeeping')
  assert.doesNotMatch(face, /第 1 步/, 'a step number repeated the tool line')
  assert.doesNotMatch(face, /▶ 第 .* 轮开始/, 'the turn banner is gone')
  assert.doesNotMatch(face, /completed/, 'the green header already said it finished')
  assert.doesNotMatch(JSON.stringify(card), /对话 .*第 .* 轮/, 'the footer is gone entirely')
  // Still recoverable for whoever has to explain a turn afterwards.
  const panel = card.body.elements.find((element) => element.tag === 'collapsible_panel')
  assert.match(panel.elements[0].content, /第 100 轮/)
  assert.match(panel.elements[0].content, /回复 3 字/)
})

test('CASE card model: a finished turn folds its steps into one collapsed panel', () => {
  console.log('CASE card model: a finished turn folds its steps into one collapsed panel')
  const { model, tick } = clockModel()
  model.apply({ type: 'turn/start', data: { turn: 1 } })
  for (let index = 1; index <= 5; index += 1) {
    model.apply({ type: 'tool/call', data: { callId: `c${index}`, name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
    model.apply({ type: 'tool/result', data: { callId: `c${index}`, message: { content: [{ type: 'text', text: `out ${index}` }] } } })
  }
  tick(12_000)
  const end = model.apply({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  const card = progressCard(end.card)
  const panels = card.body.elements.filter((element) => element.tag === 'collapsible_panel')
  assert.equal(panels.length, 1, 'one panel, not one per tool')
  assert.equal(panels[0].expanded, false, 'collapsed by default: the answer follows in its own message')
  assert.match(panels[0].header.title.content, /^过程 · 5 步 · 用时 12 秒$/)
  assert.match(panels[0].elements[0].content, /✓ bash/, 'the tool lines are inside the panel')
  assert.match(panels[0].elements[0].content, /out 5/, 'so are the tool outputs')
  // Whatever the process panel holds, the card face never shows it.
  assert.equal(faceOf(card), '')
})

test('CASE card model: a running card keeps a constant element count', () => {
  console.log('CASE card model: a running card keeps a constant element count')
  const { model } = clockModel()
  model.apply({ type: 'turn/start', data: { turn: 1 } })
  model.apply({ type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{"command":"a"}' } })
  const one = countElements(progressCard(model.snapshot()))
  for (let index = 2; index <= 30; index += 1) {
    model.apply({ type: 'tool/call', data: { callId: `c${index}`, name: 'bash', arguments: '{"command":"a"}' } })
  }
  const many = countElements(progressCard(model.snapshot()))
  assert.equal(many, one, 'a stable element count is what makes a patch look like an in-place edit')
})

test('CASE card model: a failed turn puts the reason in the title', () => {
  console.log('CASE card model: a failed turn puts the reason in the title')
  const { model } = clockModel()
  model.apply({ type: 'turn/start', data: { turn: 7 } })
  const end = model.apply({ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'rate_limit' } } } })
  assert.equal(end.card.title, '出错 · error:rate_limit · 0 秒')
  assert.equal(progressCard(end.card).header.template, 'red')
  // An aborted turn is grey and named, not green and silent.
  const { model: second } = clockModel()
  second.apply({ type: 'turn/start', data: { turn: 1 } })
  const aborted = second.apply({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'feishu-stop' } } } })
  assert.equal(aborted.card.title, '已中断 · aborted:feishu-stop')
})

test('CASE card model: a step on its own wakes nobody', () => {
  console.log('CASE card model: a step on its own wakes nobody')
  const model = new CardModel({ sessionName: 's' })
  model.apply({ type: 'turn/start', data: { turn: 1 } })
  assert.equal(model.apply({ type: 'step/start', data: { step: 1 } }), null)
  let updates = 0
  for (let index = 1; index <= 30; index += 1) {
    if (model.apply({ type: 'step/start', data: { step: index } }) !== null) updates += 1
    if (model.apply({ type: 'tool/call', data: { callId: `c${index}`, name: 'bash', arguments: '{"command":"x"}' } }) !== null) updates += 1
  }
  // Half the patches of the pre-0.1.5 model, which answered every step as well.
  assert.equal(updates, 30)
})

// -------------------------------------------------- 0.1.9: the answer's header
//
// The live card showed the answer's first sentence twice: once as a big coloured
// heading, once as the first line of the body right underneath it. The header now
// has to earn its place — a short answer gets none at all, a long one gets at most
// twenty characters of plain text, and a useless first line falls back to the
// state word plus the session name.

const LONG_ANSWER = [
  '**结论**：`Typing` 是最贴切的回报表情，因为它的语义就是"正在处理"。',
  '',
  '第二条理由是它比 `OnIt` 更容易一眼认出，不需要额外的解释文字。',
  '',
  '最后补充一条边界：已撤回的消息不能加表情，这种情形保持静默。',
].join('\n')

test('CASE cards: an answer title is twenty characters at most', () => {
  console.log('CASE cards: an answer title is twenty characters at most')
  const title = answerTitle(LONG_ANSWER)
  assert.ok(title !== '', 'a long answer deserves a header')
  assert.ok(title.length <= TITLE_LIMIT, `title is ${title.length} characters: ${title}`)
  assert.ok(title.length <= 20)
})

test('CASE cards: an answer title carries no markdown markers', () => {
  console.log('CASE cards: an answer title carries no markdown markers')
  const title = answerTitle(LONG_ANSWER)
  assert.doesNotMatch(title, /\*\*/, 'no bold markers in a plain_text header')
  assert.doesNotMatch(title, /[`_~#[\]]/, `no markup of any kind: ${title}`)
  // The neighbouring paragraphs must not leak in either.
  assert.doesNotMatch(title, /第二条理由/, 'the title is the first sentence, not the summary of everything')
})

test('CASE cards: a short answer gets no header at all', () => {
  console.log('CASE cards: a short answer gets no header at all')
  for (const markdown of ['通了。', '```js\nconst a = 1\n```']) {
    const card = resultCards({ markdown })[0]
    assert.equal('header' in card, false, `${JSON.stringify(markdown.slice(0, 12))} needs no title`)
    assert.ok(card.body.elements.length > 0, 'the body is still there')
    assert.ok(card.config.summary.content !== '', 'the chat list still has a preview')
  }
  // And a long answer does get one, so the rule is a threshold and not a blanket.
  assert.equal('header' in resultCards({ markdown: LONG_ANSWER })[0], true)
})

test('CASE cards: a first line that is not a sentence falls back to state and session', () => {
  console.log('CASE cards: a first line that is not a sentence falls back to state and session')
  const table = '| 项 | 值 |\n| --- | --- |\n| a | 1 |\n\n| 项 | 值 |\n| --- | --- |\n| b | 2 |\n| c | 3 |\n| d | 4 |'
  assert.equal(answerTitle(table, { state: 'done', sessionName: '统筹' }), '已完成 · 统筹')
  assert.equal(answerTitle(table, { state: 'failed' }), '出错')
  // A table that opens a normal answer is skipped, not used as the title.
  const tableFirst = `| 项 | 值 |\n| --- | --- |\n| a | 1 |\n\n${'第二段说明为什么这样选，以及还有哪些边界需要注意。'.repeat(2)}`
  assert.match(answerTitle(tableFirst), /^第二段说明/, 'the sentence below the table is the title')
})

test('CASE card model: no undefined value leaks into a card', () => {
  console.log('CASE card model: no undefined value leaks into a card')
  // Host JSON is lossless: an `undefined` property is a schema violation waiting
  // to happen, so every optional field has to be dropped rather than nulled.
  const { model, tick } = clockModel()
  model.apply({ type: 'turn/start', data: { turn: 1 } })
  model.apply({ type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: '{"path":"a.js"}' } })
  model.apply({ type: 'tool/result', data: { callId: 'c1', error: { reason: 'ENOENT' } } })
  tick(2000)
  const end = model.apply({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  walk(progressCard(end.card), (node) => {
    for (const [key, value] of Object.entries(node)) assert.notEqual(value, undefined, `${key} must not be undefined`)
  })
})
