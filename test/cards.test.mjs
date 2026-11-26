// Card-layer and cadence tests: the parts where a wrong constant produces a
// card that never renders, or a refresh loop that starves the answer.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  sanitizeForCard, splitForText, splitForCards, truncateBytes, byteLength,
  progressCard, questionCard, resultCards, serialize, countElements,
  CARD_BYTE_LIMIT, MAX_CARD_ELEMENTS, isContentError,
} from '../lib/cards.js'
import { ChatRateLimiter } from '../lib/ratelimit.js'
import { CardModel, reasonLabel, stateForReason, messageText } from '../lib/cardmodel.js'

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
  assert.ok(snap.lines.length <= 24, 'the line list stays bounded')
  assert.ok(snap.panels.length <= 4, 'the panel list stays bounded')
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
