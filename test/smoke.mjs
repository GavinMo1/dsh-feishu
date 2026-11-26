#!/usr/bin/env node
// Drives one end-to-end scenario through the mock Feishu client and the mock
// Host, over the real NDJSON transport. Everything asserted here is observable
// in the relay's own log or in the mock client's state files.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const rootOverride = process.env.FEISHU_BRIDGE_STATE
const root = rootOverride ?? path.join(process.env.TEMP ?? '/tmp', 'feishu-smoke')
// The fixture dir is ours to create: on a machine that never ran this before the
// directory does not exist yet, and the config.json write below would ENOENT.
fs.mkdirSync(root, { recursive: true })
// …and ours to remove. A fixed name under %TEMP% that nobody cleans up is how
// 1000+ `feishu*` directories piled up (swept by hand on 2026-11-26). Never remove
// a directory the caller named with FEISHU_BRIDGE_STATE — that one is theirs.
if (rootOverride === undefined) {
  process.once('exit', () => {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // A leftover fixture is not worth turning a green smoke into a failure.
    }
  })
}
const relayEntry = path.join(HERE, '..', 'bridge', 'relay.mjs')

const logLines = []
const frames = []
const children = []

function start() {
  const child = spawn(process.execPath, [relayEntry, '--host=mock', '--feishu=mock', '--fast=true'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', FEISHU_BRIDGE_STATE: root },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.push(child)
  child.stdout.setEncoding('utf8')
  let buffer = ''
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.trim() === '') continue
      try { frames.push(JSON.parse(line)) } catch { /* ignore */ }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim() === '') continue
      logLines.push(line)
    }
  })
  return child
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const events = () => logLines.map((line) => { try { return JSON.parse(line) } catch { return { raw: line } } })
const hasEvent = (name) => events().some((entry) => entry.event === name)

function send(child, frame) {
  child.stdin.write(`${JSON.stringify(frame)}\n`)
}

async function waitFor(predicate, timeoutMs = 8000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await wait(50)
  }
  return false
}

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${detail})`}\n`)
}

async function main() {
  fs.rmSync(path.join(root, 'seen.json'), { force: true })
  fs.rmSync(path.join(root, 'seen.json.bak'), { force: true })
  fs.rmSync(path.join(root, 'mock'), { recursive: true, force: true })

  // A tiny patch interval keeps the in-place refresh observable inside one turn;
  // with a realistic interval the updates coalesce (that is the point of the
  // throttle) and a single turn would show only one patch.
  fs.writeFileSync(path.join(root, 'config.json'), `${JSON.stringify({
    app_id: 'cli_test', app_secret: 'secret-test', allowed_open_ids: ['ou_owner'],
    owner_open_id: 'ou_owner', card_patch_min_interval_ms: 1, quota_warn: 8000,
  }, null, 2)}\n`, 'utf8')
  const child = start()
  const ready = await waitFor(() => hasEvent('ready'))
  check('relay becomes ready', ready)
  check('mock host produced no crash', !hasEvent('mock-host-exit'))

  // 1. bind the 统筹 session from a private chat
  send(child, { t: 'test', name: 'feishu-message', payload: message('om_1', 'oc_p2p', 'ou_owner', '/bind 统筹', Date.now()) })
  const bound = await waitFor(() => hasEvent('bound'))
  check('command /bind creates a group and a mapping', bound, bound ? '' : lastLines(6))

  const mockChats = JSON.parse(fs.readFileSync(path.join(root, 'mock', 'chats.json'), 'utf8'))
  check('exactly one group was created', mockChats.length === 1, `chats=${mockChats.length}`)
  const chatId = mockChats[0]?.chatId

  // 2. an allowed message in the bound group is delivered
  send(child, { t: 'test', name: 'feishu-message', payload: message('om_2', chatId, 'ou_owner', '你好', Date.now()) })
  const delivered = await waitFor(() => hasEvent('deliver-accepted'))
  check('a whitelisted group message is delivered', delivered, delivered ? '' : lastLines(6))

  // 3. a duplicate id is dropped, and the record is on disk
  send(child, { t: 'test', name: 'feishu-message', payload: message('om_2', chatId, 'ou_owner', '你', Date.now()) })
  const dup = await waitFor(() => hasEvent('dup-dropped'))
  check('a repeated message id is dropped', dup, dup ? '' : lastLines(6))
  const seenRaw = JSON.parse(fs.readFileSync(path.join(root, 'seen.json'), 'utf8'))
  check('seen.json holds [id, ms] pairs', Array.isArray(seenRaw) && Array.isArray(seenRaw[0]) && seenRaw.every((entry) => typeof entry[0] === 'string' && typeof entry[1] === 'number'), JSON.stringify(seenRaw).slice(0, 120))

  // 4. a stranger is refused even inside a bound group
  send(child, { t: 'test', name: 'feishu-message', payload: message('om_3', chatId, 'ou_stranger', 'rm -rf /', Date.now()) })
  const denied = await waitFor(() => events().some((entry) => entry.event === 'denied' && entry.openId === 'ou_stranger'))
  check('a non-whitelisted sender is refused in a group too', denied, denied ? '' : lastLines(6))

  // 5. the progress card is patched in place, never re-sent
  const patched = await waitFor(() => events().some((entry) => entry.event === 'card-patched'))
  check('the progress card is patched in place', patched, patched ? '' : lastLines(6))
  const messages = JSON.parse(fs.readFileSync(path.join(root, 'mock', 'messages.json'), 'utf8'))
  const cards = messages.filter((item) => item.chatId === chatId && item.kind === 'card')
  // 0.1.5: the answer is its own card now, so "one card" has to mean "one card
  // that keeps being patched" — a second *progress* card is still the bug.
  const patchedCards = cards.filter((item) => (item.patched ?? 0) > 0)
  check('one progress card carries many patches', patchedCards.length === 1 && (patchedCards[0].patched ?? 0) >= 2, `cards=${cards.length} patched=${patchedCards.length} patches=${patchedCards[0]?.patched ?? 0}`)
  const texts = messages.filter((item) => item.chatId === chatId && item.kind === 'text')
  // 0.1.5: the answer travels as a card, because a text message shows markdown
  // source (`**`, `|`, ```) instead of rendering it.
  const answerCards = cards.filter((item) => JSON.stringify(item.card).includes('测试通过'))
  check('the final result arrives as a card, not as text', answerCards.length === 1 && !texts.some((item) => item.text.includes('测试通过')), `cards=${cards.length} answered=${answerCards.length} texts=${texts.length}`)

  // 6. an unmapped chat is refused, once per 10 minutes
  send(child, { t: 'test', name: 'feishu-message', payload: message('om_4', 'oc_unknown', 'ou_owner', '你好', Date.now()) })
  const unmapped = await waitFor(() => events().some((entry) => entry.event === 'denied' || entry.event === 'deliver-accepted'))
  check('an unmapped chat does not reach a session', !events().some((entry) => entry.event === 'deliver-accepted' && entry.messageId === 'om_4'), unmapped ? '' : 'no dispatch')

  // 7. a question card is raised and answered by a button click
  send(child, { t: 'test', name: 'host', payload: { name: 'question', payload: { text: '走哪条路？' } } })
  const opened = await waitFor(() => hasEvent('question-opened'))
  check('a user-questions request becomes a card', opened, opened ? '' : lastLines(6))
  const questionFrame = frames.concat([])
  send(child, { t: 'test', name: 'feishu-card', payload: cardAction('ou_owner', chatId, { k: 'uq', rid: 'q1', qid: 'q1', sel: ['改现有代码'], toggle: false }) })
  const answered = await waitFor(() => hasEvent('question-answered'))
  check('a button click answers the question', answered, answered ? '' : lastLines(6))

  // 8. an oversized result becomes a file plus a readable preview
  send(child, { t: 'test', name: 'result', payload: { chatId, bytes: 200000 } })
  const asFile = await waitFor(() => hasEvent('result-as-file'))
  check('a result over 150 KB is sent as a file', asFile, asFile ? '' : lastLines(6))
  const afterLong = JSON.parse(fs.readFileSync(path.join(root, 'mock', 'messages.json'), 'utf8'))
  const files = afterLong.filter((item) => item.chatId === chatId && item.kind === 'file')
  check('the mock client received a file message', files.length === 1, 'files=' + files.length)
  const preview = afterLong.filter((item) => item.chatId === chatId && item.kind === 'text').at(-1)
  check('a preview still arrives as text', preview !== undefined && preview.text.includes('超过飞书单条上限'), preview === undefined ? 'none' : preview.text.slice(0, 30))

  send(child, { t: 'test', name: 'state' })
  const state = await waitFor(() => frames.some((frame) => frame.name === 'test/state'))
  check('state snapshot is reachable', state)

  child.stdin.end()
  await wait(200)
  const exited = child.exitCode
  check('relay exits 0 when its stdin closes', exited === 0, `exit=${exited}`)

  if (process.env.FEISHU_BRIDGE_VERBOSE === '1') {
    process.stdout.write(`\n--- log ---\n${logLines.join('\n')}\n`)
  }
  const failed = results.filter((item) => !item.ok)
  process.stdout.write(`\n${results.length - failed.length}/${results.length} checks passed\n`)
  process.exit(failed.length === 0 ? 0 : 1)
}

function lastLines(count) {
  return logLines.slice(-count).map((line) => line.slice(0, 200)).join(' | ')
}

function message(messageId, chatId, openId, text, createTime) {
  return {
    sender: { sender_id: { open_id: openId }, sender_type: 'user' },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'group',
      message_type: 'text',
      create_time: String(createTime),
      content: JSON.stringify({ text }),
    },
  }
}

function cardAction(openId, chatId, value) {
  return {
    operator: { open_id: openId },
    action: { value },
    context: { open_chat_id: chatId, open_message_id: 'om_card' },
  }
}

main().catch((error) => {
  process.stdout.write(`FAIL  smoke driver threw: ${String(error && error.stack)}\n`)
  process.exit(1)
})
