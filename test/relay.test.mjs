// Relay-level behaviour: the pieces that only show up when two things happen at
// once, or when the host answers something the relay did not expect.
//
// The relay is imported (its entry point is guarded), so these run in-process
// against a recording fake Feishu client and a scripted channel.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { mkdtemp } from './tmp.mjs'
import { Readable } from 'node:stream'

// Keep every byte these tests write out of the live bridge state directory.
process.env.FEISHU_BRIDGE_STATE = mkdtemp('feishu-relay-state-')

import { Relay, renderChoices, short, choiceLine, rowLabel, labelWithId } from '../bridge/relay.mjs'
import { createFeishu } from '../bridge/feishu.mjs'
import { ACK } from '../lib/receipt.js'
import { files } from '../lib/paths.js'

function fakeFeishu({ slowCardMs = 5 } = {}) {
  const texts = []
  const cards = []
  const patches = []
  const reactions = []
  return {
    mode: 'mock',
    texts,
    cards,
    patches,
    reactions,
    async sendText(chatId, text) { texts.push({ chatId, text }); return { messageId: `om_text_${texts.length}` } },
    async sendCard(chatId, card) {
      // A real sendCard is a network round-trip; the delay is what the race needs.
      await new Promise((resolve) => setTimeout(resolve, slowCardMs))
      const messageId = `om_card_${cards.length + 1}`
      cards.push({ chatId, card, messageId })
      return { messageId }
    },
    async patchCard(messageId, card) { patches.push({ messageId, card }) },
    async react(messageId, emoji) {
      reactions.push({ kind: 'add', messageId, emoji })
      return { reactionId: `re_${reactions.length}` }
    },
    async unreact(messageId, reactionId) { reactions.push({ kind: 'remove', messageId, reactionId }) },
    async sendFile() { return { messageId: 'om_file' } },
  }
}

function fakeChannel(answers = {}) {
  const requests = []
  return {
    requests,
    closed: false,
    async request(method, params) {
      requests.push({ method, params })
      const answer = answers[method]
      if (answer === undefined) throw new Error('unsupported-method')
      return typeof answer === 'function' ? answer(params) : answer
    },
    notify() {},
    write() {},
  }
}

function makeRelay({ answers = {}, feishu = fakeFeishu() } = {}) {
  const channel = fakeChannel(answers)
  const config = {
    allowedOpenIds: ['ou_me'],
    seenMax: 2000,
    cardPatchMinIntervalMs: 0,
    quotaWarn: 900,
    defaultWorkspace: process.env.TEMP,
  }
  return { relay: new Relay({ config, feishu, channel }), channel, feishu }
}

const event = (overrides = {}) => ({
  messageId: 'om_user_1', chatId: 'oc_1', chatType: 'group', senderOpenId: 'ou_me',
  createTimeMs: Date.now(), text: '你好', resources: [], unsupported: undefined, ...overrides,
})

// --- F2: one card per session, even when updates arrive back to back ---------

test('cards: two concurrent updates for one session create exactly one card', async () => {
  const { relay, feishu } = makeRelay()
  const first = relay.applyCardUpdate({ sessionId: 's1', chatId: 'oc_1', card: { title: '运行中 · A' }, final: false })
  // Lands while the first create is still in flight — this is the window that
  // used to start a second create and leave the first card a permanent zombie.
  const second = relay.applyCardUpdate({ sessionId: 's1', chatId: 'oc_1', card: { title: '结束 · A' }, final: true })
  await Promise.all([first, second])
  assert.equal(feishu.cards.length, 1, 'one card, not two')
  assert.equal(relay.cards.get('s1').messageId, feishu.cards[0].messageId)
  // The patch for the update that arrived mid-create is scheduled, not synchronous.
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(feishu.patches.length >= 1, 'the update that arrived mid-create is rendered')
  assert.ok(feishu.patches.every((patch) => patch.messageId === feishu.cards[0].messageId), 'always the one card')
})

test('cards: three concurrent updates still create one card', async () => {
  const { relay, feishu } = makeRelay()
  await Promise.all([
    relay.applyCardUpdate({ sessionId: 's2', chatId: 'oc_1', card: { title: 'a' }, final: false }),
    relay.applyCardUpdate({ sessionId: 's2', chatId: 'oc_1', card: { title: 'b' }, final: false }),
    relay.applyCardUpdate({ sessionId: 's2', chatId: 'oc_1', card: { title: 'c' }, final: true }),
  ])
  assert.equal(feishu.cards.length, 1)
})

// --- F1: /status and /diag answer, and never ask the host for a method it lacks

test('commands: /status replies without asking the host for a usage method', async () => {
  const { relay, channel, feishu } = makeRelay({ answers: { resolveChat: { sessionId: 's1', sessionName: 'S' } } })
  await relay.commandStatus({ chatId: 'oc_1' })
  assert.equal(feishu.texts.length, 1)
  assert.match(feishu.texts[0].text, /飞书连接：/)
  assert.match(feishu.texts[0].text, /本群会话：S/)
  assert.equal(channel.requests.some((request) => request.method === 'usage'), false, 'no phantom usage request')
})

// --- 0.4.6: a session list a human can actually tell apart -------------------

test('short: a raw id and a session row resolve to the same readable fragment', () => {
  const id = 'session-6e7ce218-9f0a-4c33-8a11-0d2b1e5f7c90'
  // `id.slice(0, 8)` is the literal "session-" for every id the host hands out.
  assert.equal(short(id), '6e7ce218')
  assert.equal(short({ sessionId: id }), '6e7ce218')
  assert.equal(short({ sessionId: id, shortId: '6e7ce218' }), '6e7ce218')
  // Ids without the prefix (test fixtures, other hosts) keep their own shape.
  assert.equal(short('sess-abcdef12'), 'sess-abc')
  assert.equal(short(undefined), '')
})

test('bind: the offered list distinguishes rows instead of printing "session-" for all', async () => {
  const { relay, feishu } = makeRelay({
    answers: {
      listSessions: {
        sessions: [
          { sessionId: 'session-6e7ce218-aaaa', shortId: '6e7ce218', title: '统筹' },
          { sessionId: 'session-11112222-bbbb', shortId: '11112222', title: '收尾' },
        ],
      },
    },
  })
  await relay.commandBind('', event())
  const text = feishu.texts.at(-1).text
  assert.match(text, /（6e7ce218）/)
  assert.match(text, /（11112222）/)
  assert.equal(/（session-）/.test(text), false, 'no row is labelled with the shared prefix')
})

test('bind: a host that does not send shortId still gets a usable fragment', async () => {
  const { relay, feishu } = makeRelay({
    answers: { listSessions: { sessions: [{ sessionId: 'session-6e7ce218-aaaa', title: '统筹' }] } },
  })
  await relay.commandBind('', event())
  assert.match(feishu.texts.at(-1).text, /（6e7ce218）/)
})

test('bind: a long list is cut at 20 rows and says how many are left', async () => {
  const sessions = Array.from({ length: 25 }, (_, index) => ({
    sessionId: `session-${String(index).padStart(8, '0')}-xxxx`,
    title: `会话 ${index}`,
  }))
  const { relay, feishu } = makeRelay({ answers: { listSessions: { sessions } } })
  await relay.commandBind('', event())
  const text = feishu.texts.at(-1).text
  assert.equal((text.match(/^- /gm) ?? []).length, 20, 'twenty rows, not a wall of several hundred')
  assert.match(text, /还有 5 个没列出来/)
})

test('renderChoices: an empty list keeps the "nothing here" sentence', () => {
  assert.equal(renderChoices([]), '这台机器上还没有会话。')
  assert.equal(renderChoices(undefined, '空的'), '空的')
  assert.deepEqual(renderChoices([{ sessionId: 'sess-abcdef12', title: 'A' }]).split('\n'), ['- A（sess-abc）'])
})

// --- 0.4.7: each row prints its id exactly once -----------------------------
//
// The host stopped putting the id inside a fallback title; this side got the job
// of printing it. "Exactly once" is measured with a regex, not by eye: a line
// that mentions the id twice is the bug the user reported
// (`- default-workspace · 81f1d14b（81f1d14b）`), and a line with none is a row
// he cannot type back into `/bind`.

/**
 * How many times one row's eight-character id occurs in one rendered line.
 * @param {string} line one rendered row.
 * @param {{shortId?: unknown, sessionId?: unknown}} session the row it came from.
 * @returns {number} occurrence count.
 */
function idCount(line, session) {
  const id = short(session)
  assert.notEqual(id, '', 'a fixture whose id is empty measures nothing')
  return (String(line).match(new RegExp(id, 'g')) ?? []).length
}

test('choiceLine: every kind of row prints its eight-character id exactly once', () => {
  const rows = [
    // A cold session with a real title (the common case after 0.4.7).
    { sessionId: 'session-2fd7a3f8-1111', shortId: '2fd7a3f8', title: '统筹' },
    // A cold session with nothing but its workspace name.
    { sessionId: 'session-81f1d14b-2222', shortId: '81f1d14b', title: 'default-workspace', cwd: 'D:\\work\\default-workspace' },
    // No title at all: the renderer takes the workspace name off `cwd`.
    { sessionId: 'session-fbdb43c8-3333', shortId: 'fbdb43c8', title: '', cwd: 'D:\\work\\dsh-plugins\\' },
    // Neither title nor cwd.
    { sessionId: 'session-4444dddd-4444', shortId: '4444dddd' },
    // A binding stored by an older build: the id is already inside the name,
    // because the old fallback title carried it and the group was named after it.
    { sessionId: 'session-6e7ce218-5555', shortId: '6e7ce218', title: 'DSH · alpha · 6e7ce218' },
    // A user who named the session after an id fragment.
    { sessionId: 'session-7777aaaa-6666', shortId: '7777aaaa', title: '收尾 7777aaaa' },
    // No `shortId` in the row (an older host): the id comes off `sessionId`.
    { sessionId: 'session-8888bbbb-7777', title: '另一台机器' },
  ]
  for (const session of rows) {
    const line = choiceLine(session)
    assert.equal(idCount(line, session), 1, `${line} must carry its id once`)
    assert.match(line, /^- /)
    assert.doesNotMatch(line, /undefined|null/, `${line} must not leak a missing field`)
  }
  // Two of those rows have no newline in them and none of them collapses to the
  // same text: a list a user cannot tell apart is the bug this whole path exists
  // for.
  assert.equal(new Set(rows.map((session) => choiceLine(session))).size, rows.length)
})

test('choiceLine: the fallback line is the workspace name and one id, no more', () => {
  const session = { sessionId: 'session-81f1d14b-2222', shortId: '81f1d14b', title: 'default-workspace', cwd: 'D:\\work\\default-workspace' }
  // The exact text from before 0.4.7 is what must NOT appear any more.
  assert.equal(choiceLine(session), '- default-workspace（81f1d14b）')
  assert.doesNotMatch(choiceLine(session), /default-workspace · 81f1d14b/)
  // `/list` passes its mark as a suffix and inherits the same guarantee.
  const listed = choiceLine(session, ' · 群')
  assert.equal(listed, '- default-workspace（81f1d14b） · 群')
  assert.equal(idCount(listed, session), 1)
})

test('renderChoices: a cold list renders one id per row end to end', () => {
  const sessions = [
    { sessionId: 'session-2fd7a3f8-1111', shortId: '2fd7a3f8', title: '统筹' },
    { sessionId: 'session-81f1d14b-2222', shortId: '81f1d14b', title: 'default-workspace', cwd: 'D:\\work\\default-workspace' },
    { sessionId: 'session-fbdb43c8-3333', shortId: 'fbdb43c8', title: '', cwd: 'D:\\work\\dsh-plugins' },
  ]
  const lines = renderChoices(sessions).split('\n')
  assert.deepEqual(lines, ['- 统筹（2fd7a3f8）', '- default-workspace（81f1d14b）', '- dsh-plugins（fbdb43c8）'])
  lines.forEach((line, index) => assert.equal(idCount(line, sessions[index]), 1, line))
})

test('rowLabel: a title wins, an empty one leaves the workspace name, nothing leaves 未命名', () => {
  assert.equal(rowLabel({ title: '统筹', cwd: 'D:\\work\\alpha' }), '统筹')
  assert.equal(rowLabel({ title: '', cwd: 'D:\\work\\alpha' }), 'alpha')
  assert.equal(rowLabel({ title: null, cwd: '/home/dev/repo/' }), 'repo')
  assert.equal(rowLabel({ title: '   ', cwd: '' }), '未命名')
  assert.equal(rowLabel({}), '未命名')
})

test('labelWithId: the id is appended once, or not at all when the name has it', () => {
  assert.equal(labelWithId('S', 'session-6e7ce218-9f0a'), 'S（6e7ce218）')
  assert.equal(labelWithId('S（6e7ce218）', 'session-6e7ce218-9f0a'), 'S（6e7ce218）')
  // A binding made before 0.4.7 was named after the old fallback title.
  assert.equal(labelWithId('DSH · alpha · 6e7ce218', 'session-6e7ce218-9f0a'), 'DSH · alpha · 6e7ce218')
  assert.equal(labelWithId('', 'session-6e7ce218-9f0a'), '未命名（6e7ce218）')
})

test('commands: /status shows the readable fragment of the bound session', async () => {
  const { relay, feishu } = makeRelay({
    answers: { resolveChat: { sessionId: 'session-6e7ce218-9f0a', sessionName: 'S' } },
  })
  await relay.commandStatus({ chatId: 'oc_1' })
  assert.match(feishu.texts[0].text, /本群会话：S（6e7ce218）/)
})

test('commands: /status does not print an id its binding already carries', async () => {
  // A group bound before 0.4.7 was created as `DSH · alpha · 6e7ce218` — the old
  // fallback title went into the group name. Appending `（6e7ce218）` again gives
  // the duplicate the user reported, on the one line that names the binding.
  const session = { sessionId: 'session-6e7ce218-9f0a', sessionName: 'DSH · alpha · 6e7ce218' }
  const { relay, feishu } = makeRelay({ answers: { resolveChat: session } })
  await relay.commandStatus({ chatId: 'oc_1' })
  const line = feishu.texts[0].text.split('\n').find((row) => row.startsWith('本群会话：'))
  assert.equal(idCount(line, session), 1, line)
  assert.equal(line, '本群会话：DSH · alpha · 6e7ce218')
})

test('commands: /diag replies with the host ping result', async () => {
  const { relay, feishu } = makeRelay({ answers: { ping: { ok: true, side: 'plugin' } } })
  await relay.commandDiag({ chatId: 'oc_1' })
  assert.equal(feishu.texts.length, 1)
  assert.match(feishu.texts[0].text, /宿主：通/)
})

test('commands: a command that throws still answers the group', async () => {
  const { relay, feishu } = makeRelay({ answers: {} })
  relay.onInbound({
    event: { message: { message_id: 'om_cmd_1', chat_id: 'oc_1', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: '/status' }), create_time: String(Date.now()) }, sender: { sender_id: { open_id: 'ou_me' } } },
  })
  await new Promise((resolve) => setTimeout(resolve, 60))
  const reply = feishu.texts.find((item) => /这条没处理成功/.test(item.text))
  assert.ok(reply !== undefined, 'the failure is visible in the chat, not only in the log')
})

// --- F5 + receipts: a refused delivery is a cross, never "accepted" ---------

test('deliver: a host-side {ok:false} is a rejection, marked and explained', async () => {
  const { relay, feishu, channel } = makeRelay({ answers: { deliver: { ok: false, error: 'session/writer-held' } } })
  const inbound = event()
  await relay.deliver(inbound, 's1', '你好')
  assert.equal(feishu.texts.some((item) => /投递失败：session\/writer-held/.test(item.text)), true)
  assert.deepEqual(feishu.reactions.at(-1), { kind: 'add', messageId: 'om_user_1', emoji: ACK.refused })
  assert.equal(channel.requests.filter((request) => request.method === 'deliver').length, 1)
})

test('deliver: an accepted delivery is a check mark', async () => {
  const { relay, feishu } = makeRelay({ answers: { deliver: { ok: true, flushed: true } } })
  await relay.deliver(event(), 's1', '你好')
  assert.deepEqual(feishu.reactions.at(-1), { kind: 'add', messageId: 'om_user_1', emoji: ACK.delivered })
})

test('deliver: an ipc timeout claims nothing — no cross, the Typing comes off', async () => {
  const { relay, feishu } = makeRelay({ answers: { deliver: () => Promise.reject(new Error('ipc-timeout')) } })
  const inbound = event()
  // The user's message already carries the "seen it" mark from onInbound.
  await relay.mark(inbound, { emoji: ACK.received })
  await new Promise((resolve) => setTimeout(resolve, 0))
  await relay.deliver(inbound, 's1', '你好')
  assert.equal(feishu.reactions.some((item) => item.emoji === ACK.refused), false, 'never a cross on an unknown outcome')
  assert.equal(feishu.reactions.some((item) => item.kind === 'remove'), true, 'the received mark is taken off')
  assert.equal(feishu.texts.some((item) => /没送进去/.test(item.text)), false, 'and it does not tell the user to re-send')
})

// --- receipts: the invisible drop paths -------------------------------------

test('receipts: a stranger in a group is told why, in the group', async () => {
  const { relay, feishu } = makeRelay()
  relay.onInbound({
    event: { message: { message_id: 'om_stranger', chat_id: 'oc_1', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: '你好' }), create_time: String(Date.now()) }, sender: { sender_id: { open_id: 'ou_other' } } },
  })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(feishu.texts.some((item) => /白名单/.test(item.text)), true)
  assert.equal(feishu.reactions.length, 0, 'a stranger gets no mark on their message')
})

test('receipts: an unbound group is marked, and the sentence is throttled', async () => {
  const { relay, feishu } = makeRelay({ answers: { resolveChat: { unmapped: true } } })
  const inbound = event({ messageId: 'om_unbound' })
  await relay.ack(inbound, (await import('../lib/receipt.js')).receiptFor({ route: 'unmapped' }))
  assert.deepEqual(feishu.reactions.at(-1), { kind: 'add', messageId: 'om_unbound', emoji: ACK.refused })
  assert.equal(feishu.texts.length, 1)
  // A second message inside the throttle window: marked again, not re-explained.
  const second = event({ messageId: 'om_unbound_2' })
  await relay.ack(second, (await import('../lib/receipt.js')).receiptFor({ route: 'unmapped' }))
  assert.equal(feishu.texts.length, 1, 'the text is throttled per chat')
  assert.equal(feishu.reactions.filter((item) => item.kind === 'add').length, 2, 'the marks are not')
})

test('receipts: a reaction failure never breaks delivery', async () => {
  const feishu = fakeFeishu()
  feishu.react = async () => { throw new Error('231001 reaction failed') }
  const { relay } = makeRelay({ answers: { deliver: { ok: true, flushed: true } }, feishu })
  await relay.deliver(event(), 's1', '你好')  // must not throw
})

// --- result path: markdown renders only inside a card ------------------------

test('result: an answer goes out as a card, not as plain text', async () => {
  const { relay, feishu } = makeRelay()
  await relay.sendResult({ sessionId: 's1', chatId: 'oc_1', text: '# 结论\n\n**通了**：消息落进会话了。' })
  assert.equal(feishu.texts.length, 0, 'a text message would show ** and # as literal characters')
  assert.equal(feishu.cards.length, 1)
  const card = feishu.cards[0].card
  assert.equal(card.header.title.tag, 'plain_text')
  assert.equal(card.header.title.content, '结论', 'the header carries the answer, not a generic 回复')
  assert.equal(card.header.template, 'green')
  assert.equal(card.config.update_multi, true, 'a shared card, or patch would refuse it later')
})

test('result: a table in the answer becomes a table component', async () => {
  const { relay, feishu } = makeRelay()
  await relay.sendResult({ sessionId: 's1', chatId: 'oc_1', text: '对比：\n\n| 项 | 值 |\n| --- | --- |\n| a | 1 |\n' })
  const raw = JSON.stringify(feishu.cards[0].card)
  assert.match(raw, /"tag":"table"/, 'Feishu markdown renders pipes literally, so the table has to be a component')
})

test('result: a card that cannot be sent falls back to text', async () => {
  const feishu = fakeFeishu()
  feishu.sendCard = async () => { throw new Error('230099 card content is bad') }
  const { relay } = makeRelay({ feishu })
  await relay.sendResult({ sessionId: 's1', chatId: 'oc_1', text: '**粗体** 与 `code`' })
  assert.equal(feishu.cards.length, 0)
  assert.equal(feishu.texts.length, 1, 'a failed card must never swallow the answer')
  assert.match(feishu.texts[0].text, /\*\*粗体\*\*/, 'the pre-0.1.5 text path, unchanged')
})

test('result: a later card failing says so instead of repeating the answer', async () => {
  const feishu = fakeFeishu()
  let sent = 0
  const realSend = feishu.sendCard
  feishu.sendCard = async (chatId, card) => {
    sent += 1
    if (sent === 2) throw new Error('230099 card content is bad')
    return realSend(chatId, card)
  }
  const { relay } = makeRelay({ feishu })
  // Two pieces: 4000 characters per card is the split budget.
  await relay.sendResult({ sessionId: 's1', chatId: 'oc_1', text: `**一**\n${'正文。'.repeat(2000)}` })
  assert.equal(feishu.cards.length, 1, 'the first piece is already in the chat')
  assert.equal(feishu.texts.length, 1, 'one line of explanation, not the whole answer again')
  assert.match(feishu.texts[0].text, /第 2 段/)
})

// --- question cards: every ending says what actually happened -----------------

test('question: a timed-out card says it went back to the desktop, never "cancelled"', async () => {
  const { relay, feishu } = makeRelay()
  await relay.openQuestion({
    rid: 'q1', sessionId: 's1', chatId: 'oc_1', sessionName: '统筹',
    questions: [{ id: 'q', question: '走哪条路？', options: [{ label: 'A' }] }],
  })
  await relay.closeQuestion({ rid: 'q1', reason: 'handed-back' })
  const patch = feishu.patches.at(-1)
  const body = JSON.stringify(patch.card)
  // The host re-draws the question on the desktop, so the question is NOT over.
  assert.match(body, /已改回桌面作答/)
  assert.doesNotMatch(body, /已失效/, 'a sentence must not describe a state that does not exist')
})

test('question: an answer from the desktop is what the card says', async () => {
  const { relay, feishu } = makeRelay()
  await relay.openQuestion({
    rid: 'q2', sessionId: 's1', chatId: 'oc_1', sessionName: '统筹',
    questions: [{ id: 'q', question: '走哪条路？', options: [{ label: 'A' }] }],
  })
  await relay.closeQuestion({ rid: 'q2', reason: 'desktop' })
  assert.match(JSON.stringify(feishu.patches.at(-1).card), /已在电脑上回答/)
})

// --- 0.1.6: attachments --------------------------------------------------------

test('attachments: an inbound image is downloaded by the bridge, not the host', async () => {
  const feishu = fakeFeishu()
  feishu.downloadResource = async ({ messageId, fileKey }) => ({ buffer: Buffer.from(`${fileKey}:bytes`), name: 'shot.png' })
  const { relay, channel } = makeRelay({ feishu })
  const inbound = event({ messageId: 'om_img', resources: [{ fileKey: 'img_k', type: 'image', name: 'shot.png' }] })
  const saved = await relay.downloadAttachment(inbound, inbound.resources[0])
  assert.equal(fs.readFileSync(saved.path, 'utf8'), 'img_k:bytes')
  assert.match(saved.path, /inbox/, 'the bytes land in the shared inbox directory')
  assert.equal(channel.requests.some((request) => request.method === 'downloadResource'), false,
    'the host is not asked for a download method it does not have')
})

test('attachments: a failed download reads as a failure, not as a channel error', async () => {
  const feishu = fakeFeishu()
  feishu.downloadResource = async () => { throw new Error('234023: resource not found') }
  const { relay, channel } = makeRelay({ feishu, answers: { resolveChat: { sessionId: 's1', sessionName: 'S' }, deliver: { ok: true } } })
  await relay.dispatch(event({ messageId: 'om_img_fail', text: '这张图里是什么', resources: [{ fileKey: 'k', type: 'image', name: 'x.png' }] }))
  const delivered = channel.requests.find((request) => request.method === 'deliver')
  assert.ok(delivered !== undefined)
  assert.match(delivered.params.text, /\[image 下载失败：234023/)
  assert.doesNotMatch(delivered.params.text, /unsupported-method/, 'no channel error leaks into the chat')
  assert.doesNotMatch(delivered.params.text, /im:resource/, 'and no guessed permission is blamed')
})

test('attachments: a 33 MB file is offered as two pieces instead of just refused', async () => {
  const { relay, feishu } = makeRelay()
  // Inside a tracked temp dir instead of bare `os.tmpdir()`: a 33 MB sparse file
  // left behind per run is the same leak the scratch directories had.
  const big = path.join(mkdtemp('feishu-big-'), 'big.bin')
  const fd = fs.openSync(big, 'w')
  fs.writeSync(fd, Buffer.from([0]), 0, 1, 33 * 1024 * 1024)
  fs.closeSync(fd)
  await relay.sendFileToChat({ sessionId: 's1', chatId: 'oc_1', filePath: big, name: 'big.bin' })
  const notice = feishu.texts.at(-1)
  assert.match(notice.text, /超过飞书 30 MB 上限/)
  assert.match(notice.text, /切成 2 段/)
  assert.equal(feishu.cards.length, 0, 'nothing was uploaded')
})

// --- 0.1.6: a dead chat is only declared dead by Feishu ------------------------

const feishuError = (code) => {
  const error = new Error(`feishu code ${code}`)
  error.response = { data: { code } }
  return error
}

test('dead chat: a send failure with a gone code marks the binding dead', async () => {
  const feishu = fakeFeishu()
  feishu.sendText = async () => { throw feishuError(232006) }
  const { relay, channel } = makeRelay({ feishu })
  await relay.sendNotice({ sessionId: 's1', chatId: 'oc_1', text: 'hi' })
  const mark = channel.requests.find((request) => request.method === 'markChatDead')
  assert.ok(mark !== undefined, 'the host is told to close the binding')
  assert.deepEqual(mark.params, { sessionId: 's1', reason: 'send-failed' })
})

test('dead chat: a rate limit never marks anything dead', async () => {
  const feishu = fakeFeishu()
  feishu.sendText = async () => { throw feishuError(99991400) }
  const { relay, channel } = makeRelay({ feishu })
  await relay.sendNotice({ sessionId: 's1', chatId: 'oc_1', text: 'hi' })
  assert.equal(channel.requests.some((request) => request.method === 'markChatDead'), false)
})

test('dead chat: a notice without a session tells the host nothing', async () => {
  const feishu = fakeFeishu()
  feishu.sendText = async () => { throw feishuError(232006) }
  const { relay, channel } = makeRelay({ feishu })
  await relay.sendNotice({ chatId: 'oc_1', text: 'hi' })
  assert.equal(channel.requests.some((request) => request.method === 'markChatDead'), false,
    'no sessionId, so no binding to close')
})

test('attachments: a stream response is drained into a buffer before it is written', async () => {
  const feishu = fakeFeishu()
  // The real client returns the HTTP response; the failure this pins was handing
  // that object straight to writeFileSync.
  feishu.downloadResource = async () => ({
    stream: Readable.from([Buffer.from('part-one|'), Buffer.from('part-two')]),
    name: 'shot.png',
    declaredBytes: 17,
  })
  const { relay } = makeRelay({ feishu })
  const inbound = event({ messageId: 'om_stream', resources: [{ fileKey: 'k', type: 'image', name: 'shot.png' }] })
  const saved = await relay.downloadAttachment(inbound, inbound.resources[0])
  assert.equal(fs.readFileSync(saved.path, 'utf8'), 'part-one|part-two', 'both chunks land, in order')
})

test('attachments: a stream that breaks halfway leaves no file behind', async () => {
  const feishu = fakeFeishu()
  feishu.downloadResource = async () => ({
    stream: Readable.from((async function* broken() {
      yield Buffer.from('half-a-file')
      throw new Error('socket hang up')
    })()),
    name: 'shot.png',
  })
  const { relay } = makeRelay({ feishu })
  const inbound = event({ messageId: 'om_broken', resources: [{ fileKey: 'k', type: 'image', name: 'shot.png' }] })
  await assert.rejects(() => relay.downloadAttachment(inbound, inbound.resources[0]), /socket hang up/)
  const inbox = files().inbox
  const leftovers = fs.existsSync(inbox) ? fs.readdirSync(inbox).filter((name) => name.startsWith('om_broken')) : []
  assert.deepEqual(leftovers, [], 'a partial body never becomes a file')
})

test('attachments: a broken download reads as a failure with a reason in the chat', async () => {
  const feishu = fakeFeishu()
  feishu.downloadResource = async () => ({
    stream: Readable.from((async function* broken() {
      yield Buffer.from('x')
      throw new Error('socket hang up')
    })()),
    name: 'x.png',
  })
  const { relay, channel } = makeRelay({ feishu, answers: { resolveChat: { sessionId: 's1', sessionName: 'S' }, deliver: { ok: true } } })
  await relay.dispatch(event({ messageId: 'om_broken_dispatch', text: '看图', resources: [{ fileKey: 'k', type: 'image', name: 'x.png' }] }))
  const delivered = channel.requests.find((request) => request.method === 'deliver')
  assert.match(delivered.params.text, /\[image 下载失败：socket hang up\]/)
})

test('attachments: an inbound file takes the same drain path as an image', async () => {
  const feishu = fakeFeishu()
  const seen = []
  feishu.downloadResource = async ({ type }) => {
    seen.push(type)
    return { stream: Readable.from([Buffer.from('pdf-bytes')]), name: 'doc.pdf' }
  }
  const { relay } = makeRelay({ feishu })
  const inbound = event({ messageId: 'om_file', resources: [{ fileKey: 'k', type: 'file', name: 'doc.pdf' }] })
  const saved = await relay.downloadAttachment(inbound, inbound.resources[0])
  assert.equal(fs.readFileSync(saved.path, 'utf8'), 'pdf-bytes')
  assert.deepEqual(seen, ['file'])
})

// --- 0.1.8: /rename changes the group, not just the table ----------------------

const renameEvent = (chatId = 'oc_1') => event({ messageId: `om_rename_${Math.random()}`, chatId, text: '/rename 新群名' })

test('rename: the mapping and the group are both renamed', async () => {
  const feishu = fakeFeishu()
  const renamed = []
  feishu.updateChat = async (chatId, { name }) => { renamed.push({ chatId, name }); return { ok: true } }
  const { relay, channel, feishu: f } = makeRelay({
    feishu,
    answers: { resolveChat: { sessionId: 's1', sessionName: 'S' }, renameBinding: { ok: true } },
  })
  await relay.commandRename('新群名', renameEvent())
  assert.deepEqual(renamed, [{ chatId: 'oc_1', name: '新群名' }])
  assert.deepEqual(channel.requests.find((r) => r.method === 'renameBinding').params, { sessionId: 's1', name: '新群名' })
  assert.match(f.texts.at(-1).text, /飞书群名和映射里的显示名都改成「新群名」了/)
})

test('rename: a missing admin right says so instead of failing silently', async () => {
  const feishu = fakeFeishu()
  feishu.updateChat = async () => { throw Object.assign(new Error('no permission'), { response: { data: { code: 232002 } } }) }
  const { relay, feishu: f } = makeRelay({ feishu, answers: { resolveChat: { sessionId: 's1' }, renameBinding: { ok: true } } })
  await relay.commandRename('新名', renameEvent())
  assert.match(f.texts.at(-1).text, /映射里的显示名改成「新名」了/)
  assert.match(f.texts.at(-1).text, /我不是这个群的管理员/)
})

test('rename: a missing scope is named as a scope, not as a group problem', async () => {
  const feishu = fakeFeishu()
  feishu.updateChat = async () => { throw Object.assign(new Error('scope'), { response: { data: { code: 230027 } } }) }
  const { relay, feishu: f } = makeRelay({ feishu, answers: { resolveChat: { sessionId: 's1' }, renameBinding: { ok: true } } })
  await relay.commandRename('新名', renameEvent())
  assert.match(f.texts.at(-1).text, /im:chat:update/)
})

test('rename: any other code is shown as-is', async () => {
  const feishu = fakeFeishu()
  feishu.updateChat = async () => { throw Object.assign(new Error('odd'), { response: { data: { code: 232009 } } }) }
  const { relay, feishu: f } = makeRelay({ feishu, answers: { resolveChat: { sessionId: 's1' }, renameBinding: { ok: true } } })
  await relay.commandRename('新名', renameEvent())
  assert.match(f.texts.at(-1).text, /错误码 232009/)
})

test('rename: a refused mapping write stops before touching the group', async () => {
  const feishu = fakeFeishu()
  let called = 0
  feishu.updateChat = async () => { called += 1; return { ok: true } }
  const { relay, feishu: f } = makeRelay({ feishu, answers: { resolveChat: { sessionId: 's1' }, renameBinding: { ok: false } } })
  await relay.commandRename('新名', renameEvent())
  assert.equal(called, 0, 'the group is only renamed once the table write succeeded')
  assert.match(f.texts.at(-1).text, /映射里的名字没写进去/)
})

test('rename: a 70-character name is trimmed to Feishu’s 60', async () => {
  const feishu = fakeFeishu()
  const renamed = []
  feishu.updateChat = async (chatId, { name }) => { renamed.push(name); return { ok: true } }
  const { relay, channel } = makeRelay({ feishu, answers: { resolveChat: { sessionId: 's1' }, renameBinding: { ok: true } } })
  await relay.commandRename('x'.repeat(70), renameEvent())
  assert.equal(renamed[0].length, 60)
  assert.equal(channel.requests.find((r) => r.method === 'renameBinding').params.name.length, 60)
})

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const WEBP = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBPVP8 ', 'latin1')])
const UNKNOWN = Buffer.from('not an image at all', 'utf8')

test('attachments: PNG / JPEG / WebP / unknown bytes each land with the right extension', async () => {
  const mockDir = path.join(files().root, 'mock')
  const client = createFeishu({ mode: 'mock', mockDir })
  const { relay } = makeRelay({ feishu: client })
  // [bytes, the name the message carried, the extension expected on disk]
  const cases = [
    [PNG, 'image.png', '.png'],
    [JPEG, 'photo.png', '.jpg'],
    [WEBP, 'image.png', '.webp'],
    [UNKNOWN, 'notes.txt', '.txt'],
    [UNKNOWN, 'blob', '.bin'],
  ]
  for (const [bytes, name, extension] of cases) {
    client.__setResource({ bytes, contentType: undefined })
    const saved = await relay.downloadAttachment(event({ messageId: `om_${extension.slice(1)}_${name}` }), { fileKey: 'k', type: 'image', name })
    assert.ok(saved.path.endsWith(extension), `${name} -> ${extension}: got ${saved.path}`)
    assert.deepEqual(fs.readFileSync(saved.path), bytes, 'and the bytes are untouched')
  }
})

test('attachments: magic bytes beat a content-type that disagrees', async () => {
  const mockDir = path.join(files().root, 'mock')
  const client = createFeishu({ mode: 'mock', mockDir })
  const { relay } = makeRelay({ feishu: client })
  client.__setResource({ bytes: WEBP, contentType: 'image/png' })
  const saved = await relay.downloadAttachment(event({ messageId: 'om_conflict' }), { fileKey: 'k', type: 'image', name: 'image.png' })
  assert.ok(saved.path.endsWith('.webp'), 'the bytes win over the declaration')
})

test('attachments: a declared extension that disagrees is logged as extension-mismatch', async () => {
  const mockDir = path.join(files().root, 'mock')
  const client = createFeishu({ mode: 'mock', mockDir })
  const { relay } = makeRelay({ feishu: client })
  client.__setResource({ bytes: WEBP, contentType: undefined })
  const written = []
  const original = process.stderr.write
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true }
  try {
    await relay.downloadAttachment(event({ messageId: 'om_mismatch' }), { fileKey: 'k', type: 'image', name: 'photo.png' })
  } finally {
    process.stderr.write = original
  }
  const line = written.find((text) => text.includes('"event":"extension-mismatch"'))
  assert.ok(line !== undefined, 'the mismatch is visible in the log')
  assert.match(line, /"declared":"\.png"/)
  assert.match(line, /"actual":"\.webp"/)
})

// --- 0.2.1: approvals over Feishu ---------------------------------------------

const approvalCardOf = (sent) => sent.card

test('approval: the card asks for one decision, with the tool and its arguments on it', async () => {
  const { relay, feishu } = makeRelay()
  await relay.openApproval({
    rid: 'a1', sessionId: 's1', chatId: 'oc_1', sessionName: '统筹',
    toolName: 'pwsh', reason: '需要跑构建', callId: 'call_1', argsPreview: 'npm run build', timeoutMs: 120000,
  })
  assert.equal(feishu.cards.length, 1)
  const card = approvalCardOf(feishu.cards[0])
  const buttons = card.body.elements.filter((element) => element.tag === 'button')
  assert.equal(buttons.length, 2, 'exactly two answers, never a standing permission')
  assert.deepEqual(buttons.map((b) => b.behaviors[0].value.k), ['ap-allow', 'ap-cancel'])
  assert.equal(buttons[0].text.content, '允许一次')
  const flat = JSON.stringify(card)
  assert.match(flat, /pwsh/)
  assert.match(flat, /npm run build/)
  assert.match(flat, /需要跑构建/)
  assert.match(flat, /1（允许）\/ 2（取消）/)
})

test('approval: clicking 允许一次 sends allowed-once and retires the card', async () => {
  const { relay, feishu, channel } = makeRelay({ answers: { answerApproval: { ok: true } } })
  await relay.openApproval({ rid: 'a2', sessionId: 's1', chatId: 'oc_1', toolName: 'pwsh' })
  relay.onCardAction({ event: { operator: { open_id: 'ou_me' }, action: { value: { k: 'ap-allow', rid: 'a2' } } } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const answer = channel.requests.find((request) => request.method === 'answerApproval')
  assert.deepEqual(answer.params, { rid: 'a2', outcome: 'allowed-once' })
  assert.equal(feishu.patches.length, 1, 'the card is rebuilt as a closed one')
  assert.match(JSON.stringify(feishu.patches[0].card), /已允许一次/)
})

test('approval: clicking 取消 settles as cancelled, not as a refusal', async () => {
  const { relay, channel, feishu } = makeRelay({ answers: { answerApproval: { ok: true } } })
  await relay.openApproval({ rid: 'a3', sessionId: 's1', chatId: 'oc_1', toolName: 'pwsh' })
  relay.onCardAction({ event: { operator: { open_id: 'ou_me' }, action: { value: { k: 'ap-cancel', rid: 'a3' } } } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(channel.requests.find((r) => r.method === 'answerApproval').params, { rid: 'a3', outcome: 'cancelled' })
  assert.match(JSON.stringify(feishu.patches[0].card), /已取消/)
})

test('approval: typing 1 or 2 answers it too', async () => {
  const { relay, channel } = makeRelay({ answers: { answerApproval: { ok: true } } })
  await relay.openApproval({ rid: 'a4', sessionId: 's1', chatId: 'oc_1', toolName: 'pwsh' })
  const handled = await relay.tryAnswerText(event({ text: '1' }), 's1')
  assert.equal(handled, true)
  assert.deepEqual(channel.requests.find((r) => r.method === 'answerApproval').params, { rid: 'a4', outcome: 'allowed-once' })

  await relay.openApproval({ rid: 'a5', sessionId: 's1', chatId: 'oc_1', toolName: 'pwsh' })
  await relay.tryAnswerText(event({ text: '取消' }), 's1')
  assert.deepEqual(channel.requests.filter((r) => r.method === 'answerApproval').at(-1).params, { rid: 'a5', outcome: 'cancelled' })
})

test('approval: a timeout is announced as a cancellation, and the card says so', async () => {
  const { relay, feishu } = makeRelay()
  await relay.openApproval({ rid: 'a6', sessionId: 's1', chatId: 'oc_1', toolName: 'pwsh', timeoutMs: 120000 })
  await relay.closeApproval({ rid: 'a6', sessionId: 's1', reason: 'timeout' })
  assert.match(JSON.stringify(feishu.patches[0].card), /超时未答，已按取消处理/)
  const notice = feishu.texts.find((item) => /超时未答/.test(item.text))
  assert.ok(notice !== undefined, 'the group is told the silence is why')
  assert.match(notice.text, /pwsh/)
})

test('approval: no chat to ask in settles as cancelled instead of hanging', async () => {
  const { relay, channel } = makeRelay({ answers: { answerApproval: { ok: true } } })
  await relay.openApproval({ rid: 'a7', sessionId: 's-nowhere', toolName: 'pwsh' })
  const answer = channel.requests.find((r) => r.method === 'answerApproval')
  assert.deepEqual(answer.params, { rid: 'a7', outcome: 'cancelled' })
})

// --- 0.3.0: /compact goes through the host command registry ---------------------

test('compact: runs the host command, never an injected prompt', async () => {
  const { relay, feishu, channel } = makeRelay({
    answers: {
      resolveChat: { sessionId: 's1', sessionName: 'S' },
      runCommand: { ok: true, text: 'Compacted 37 history items (~12000 tokens).' },
    },
  })
  await relay.commandCompact('', event())
  const call = channel.requests.find((request) => request.method === 'runCommand')
  assert.deepEqual(call.params, { sessionId: 's1', line: '/compact' })
  // The whole point: a command must not become a user message.
  assert.equal(channel.requests.some((request) => request.method === 'deliver'), false)
  assert.match(feishu.texts.at(-1).text, /压完了，收掉 37 条历史（约 12k tokens）/)
})

test('compact: a deployment without the command says so in one sentence', async () => {
  const { relay, feishu } = makeRelay({
    answers: { resolveChat: { sessionId: 's1' }, runCommand: { ok: false, error: 'unknown-command' } },
  })
  await relay.commandCompact('', event())
  assert.match(feishu.texts.at(-1).text, /这台 DSH 没有 \/compact/)
})

test('compact: a busy session is the normal case, not an error to retry', async () => {
  const { relay, feishu } = makeRelay({
    answers: {
      resolveChat: { sessionId: 's1' },
      runCommand: { ok: false, error: 'command-failed', text: 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.' },
    },
  })
  await relay.commandCompact('', event())
  assert.match(feishu.texts.at(-1).text, /正忙/)
})

test('compact: the six host failure codes each get human wording', async () => {
  const { compactOutcomeText } = await import('../bridge/relay.mjs')
  const cases = [
    ['cancelled', 'Compaction cancelled.', /取消/],
    ['changed', 'The history selected for compaction changed before it could be replaced.', /再试一次/],
    ['summary', 'Compaction could not produce a useful summary.', /摘要/],
    ['commit', 'Compaction did not finish cleanly; some session history may have changed.', /没干净收尾/],
    ['persistence', 'Compaction finished, but the session could not be saved.', /没存下来/],
  ]
  for (const [, text, expected] of cases) {
    assert.match(compactOutcomeText({ ok: false, error: 'command-failed', text }), expected)
  }
  assert.match(compactOutcomeText({ ok: true, text: 'No compactable history yet.' }), /还太短/)
})

test('compact: the "no such command" sentence states the fact and names no plugins', async () => {
  const { compactOutcomeText } = await import('../bridge/relay.mjs')
  const text = compactOutcomeText({ ok: false, error: 'unknown-command' })
  assert.match(text, /这台 DSH 没有 \/compact 命令/)
  // Naming plugins here once sent people to "enable" rows that were already working.
  assert.doesNotMatch(text, /compaction-basic|command-compact/)
})

