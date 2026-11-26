// Unit tests for the pure half: state files, de-duplication, routing table,
// card sizing and answer parsing.
//
// The assertions that matter here are the ones that separate two causes with the
// same shape: "the file is missing" vs "the file is unparseable"; "the text is
// empty" vs "the text was never set"; a byte limit vs a character limit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ABSENT, CORRUPT, OK, RECOVERED, readState, writeState } from '../lib/jsonstore.js'
import { SeenStore, validateSeen, DEFAULT_RETENTION_MS } from '../lib/seen.js'
import { GroupsStore, validateGroups, STATE_VERSION, UNKNOWN_VERSION, LIVE, CLOSED } from '../lib/groups.js'
import { byteLength, splitForText, truncateBytes, progressCard, serialize, CARD_BYTE_LIMIT, RESULT_CHUNK_BYTES } from '../lib/cards.js'
import { parseInbound, parseAnswerText, applyClick, fromClicks } from '../lib/commands.js'
import { migrateState, stateBaseFor, STATE_DIR_NAME } from '../lib/paths.js'

function scratch(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `feishu-bridge-${name}-`))
  return { dir, file: path.join(dir, 'state.json') }
}

// ------------------------------------------------------------------ jsonstore

test('jsonstore: a missing file and an unparseable file are different outcomes', () => {
  const { file } = scratch('store')
  assert.equal(readState(file, () => null).kind, ABSENT)

  fs.writeFileSync(file, '{"broken":', 'utf8')
  const corrupt = readState(file, () => null)
  assert.equal(corrupt.kind, CORRUPT)
  assert.match(corrupt.detail, /not json/)

  fs.writeFileSync(file, '', 'utf8')
  assert.equal(readState(file, () => null).kind, CORRUPT, 'an empty file is corrupt, not absent')
})

test('jsonstore: a valid shape is accepted and a bad one is reported as corrupt', () => {
  const { file } = scratch('store2')
  writeState(file, { a: 1 })
  assert.equal(readState(file, () => null).kind, OK)
  assert.equal(readState(file, (value) => (value.a === 1 ? null : 'nope')).kind, OK)
  assert.equal(readState(file, () => 'wrong shape').kind, CORRUPT)
})

test('jsonstore: a corrupt primary is recovered from the rotated copy', () => {
  const { file } = scratch('store3')
  writeState(file, { version: 1 })
  writeState(file, { version: 2 })          // rotates v1 into .bak
  fs.writeFileSync(file, 'garbage', 'utf8')
  const state = readState(file, () => null)
  assert.equal(state.kind, RECOVERED)
  assert.deepEqual(state.value, { version: 1 })
  assert.match(String(state.source), /\.bak$/)
})

// ----------------------------------------------------------------------- seen

test('seen: the on-disk shape is a list of [message_id, epoch_ms] pairs', () => {
  assert.equal(validateSeen([['om_1', 1]]), null)
  assert.match(String(validateSeen({})), /expected an array/)
  assert.match(String(validateSeen([['om_1']])), /not a pair/)
  assert.match(String(validateSeen([['', 1]])), /non-empty string/)
  assert.match(String(validateSeen([['om_1', 'x']])), /not a number/)
})

test('seen: the record reaches disk before the caller continues', () => {
  const { file } = scratch('seen')
  const store = new SeenStore(file)
  store.load()
  assert.equal(store.begin('om_1', Date.now()), 'new')
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(onDisk.map((entry) => entry[0]), ['om_1'])
  assert.equal(store.begin('om_1', Date.now()), 'duplicate')
})

test('seen: retention is a time window, not a count', () => {
  const { file } = scratch('seen-retention')
  let now = 1_000_000
  const store = new SeenStore(file, { now: () => now, maxEntries: 100000 })
  store.load()
  store.begin('old', now)
  now += DEFAULT_RETENTION_MS + 1
  store.begin('fresh', now)
  assert.equal(store.size, 1, 'the old id falls out of the window')
  assert.equal(store.begin('old', now), 'new', 'and can be seen again — which is why the window must exceed the retry span')
})

test('seen: a corrupt file reports itself instead of pretending to be empty', () => {
  const { file } = scratch('seen-corrupt')
  fs.writeFileSync(file, 'not json', 'utf8')
  const store = new SeenStore(file)
  const loaded = store.load()
  assert.equal(loaded, CORRUPT)
  assert.equal(store.corrupt, true)
  assert.equal(store.size, 0)
})

// --------------------------------------------------------------------- groups

test('groups: both directions are written together', () => {
  const { file } = scratch('groups')
  const store = new GroupsStore(file)
  store.load()
  store.bind('sess-a', 'oc_1', 'DSH · A')
  store.persist()
  assert.equal(store.sessionForChat('oc_1'), 'sess-a')
  assert.equal(store.entryForSession('sess-a').state, LIVE)
  assert.deepEqual(store.inconsistencies(), [])
})

test('groups: rebinding a session to a new chat removes the stale reverse entry', () => {
  const { file } = scratch('groups-rebind')
  const store = new GroupsStore(file)
  store.load()
  store.bind('sess-a', 'oc_1', 'DSH · A')
  store.bind('sess-a', 'oc_2', 'DSH · A')
  assert.equal(store.sessionForChat('oc_1'), undefined)
  assert.equal(store.sessionForChat('oc_2'), 'sess-a')
  assert.deepEqual(store.inconsistencies(), [])
})

test('groups: unbind keeps the chat out of routing without touching Feishu', () => {
  const { file } = scratch('groups-unbind')
  const store = new GroupsStore(file)
  store.load()
  store.bind('sess-a', 'oc_1', 'DSH · A')
  assert.equal(store.unbind('sess-a'), true)
  assert.equal(store.sessionForChat('oc_1'), undefined)
  assert.equal(store.unbind('sess-a'), false)
})

test('groups: closed and dead are distinct states', () => {
  const { file } = scratch('groups-states')
  const store = new GroupsStore(file)
  store.load()
  store.bind('sess-a', 'oc_1', 'DSH · A')
  store.setState('sess-a', CLOSED)
  assert.equal(store.entryForSession('sess-a').state, CLOSED)
  assert.equal(store.sessionForChat('oc_1'), 'sess-a', 'a closed session still routes, so the bridge can answer with a reason')
})

test('groups: a damaged table is unusable rather than silently empty', () => {
  const { file } = scratch('groups-corrupt')
  fs.writeFileSync(file, '{"version":1,"groups":{', 'utf8')
  const store = new GroupsStore(file)
  assert.equal(store.load(), CORRUPT)
  assert.equal(store.unusable, true)
})

test('groups: an unknown version is refused, not guessed at', () => {
  const { file } = scratch('groups-version')
  writeState(file, { version: 99, groups: {}, byChat: {} })
  const store = new GroupsStore(file)
  assert.equal(store.load(), UNKNOWN_VERSION)
  assert.equal(store.unusable, true)
  assert.equal(validateGroups({ version: STATE_VERSION, groups: {}, byChat: {} }), null)
})

test('groups: an inconsistent table is reported row by row', () => {
  assert.match(String(validateGroups({ version: 1, groups: { a: { chatId: '' } }, byChat: {} })), /chatId is empty/)
  assert.match(String(validateGroups({ version: 1, groups: { a: { chatId: 'oc', state: 'weird' } }, byChat: { oc: 'a' } })), /live\|closed\|dead/)
})

// ---------------------------------------------------------------------- cards

test('cards: the limit is bytes, so CJK text truncates sooner than its character count', () => {
  const cjk = '中'.repeat(100)
  assert.equal(byteLength(cjk), 300)
  const cut = truncateBytes(cjk, 300)
  assert.equal(cut.truncated, false)
  const tight = truncateBytes(cjk, 100)
  assert.equal(tight.truncated, true)
  assert.ok(byteLength(tight.text) <= 100 + byteLength('\n…（已截断）'))
})

test('cards: splitting never exceeds the byte budget and loses nothing', () => {
  const text = `${'中'.repeat(5000)}\n${'a'.repeat(5000)}`
  const chunks = splitForText(text, RESULT_CHUNK_BYTES)
  assert.ok(chunks.length >= 1)
  for (const chunk of chunks) assert.ok(byteLength(chunk) <= RESULT_CHUNK_BYTES, 'each chunk fits')
  // The split may add nothing and drop nothing: rejoining reproduces the input.
  assert.equal(chunks.join(''), text)
})

test('cards: the progress card declares update_multi so it can be patched', () => {
  const card = progressCard({ title: '运行中', state: 'running', summary: 'hi', lines: ['第 1 步'] })
  assert.equal(card.schema, '2.0')
  assert.equal(card.config.update_multi, true)
  // 0.1.5 moved the running header off `blue`: that slab was louder than the state
  // it describes. `wathet` is the same blue family, one step lighter.
  assert.equal(card.header.template, 'wathet')
  assert.ok(card.body.elements.length >= 2)
})

test('cards: an oversized card is refused instead of being sent and rejected', () => {
  // The builder truncates each part, so the guard is tested on a card that is
  // large by construction — which is what a careless caller would produce.
  const huge = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'x'.repeat(CARD_BYTE_LIMIT + 100) }] } }
  assert.throws(() => serialize(huge), /over the 30720 byte limit/)
})

// ------------------------------------------------------------------- commands

test('commands: only known slash words are commands', () => {
  assert.deepEqual(parseInbound('/stop'), { kind: 'command', name: '/stop', args: '' })
  assert.deepEqual(parseInbound('/steer 先跑测试'), { kind: 'command', name: '/steer', args: '先跑测试' })
  assert.equal(parseInbound('/unknown').kind, 'text')
  assert.equal(parseInbound('看下 /stop 这个命令').kind, 'text')
})

test('commands: single, multi-question and free-text answers all parse', () => {
  const questions = [
    { id: 'q1', question: 'A 还是 B', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'q2', question: '写点什么' },
  ]
  assert.deepEqual(parseAnswerText('1.2', [{ id: 'q1', question: 'x', options: [{ label: 'A' }, { label: 'B' }] }]).answers, [{ id: 'q1', selected: ['B'] }])
  const both = parseAnswerText('#2 按你的判断继续', questions)
  assert.equal(both.ok, false, 'one of two questions is incomplete')

  const free = parseAnswerText('#1 随便', [{ id: 'q1', question: 'only', options: [] }])
  assert.deepEqual(free.answers, [{ id: 'q1', selected: [], custom: '随便' }])
})

test('commands: multi-select accumulates labels and rejects an out-of-range option', () => {
  const questions = [{ id: 'q1', question: '选几个', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }], multiSelect: true }]
  const parsed = parseAnswerText('1.1+1.3', questions)
  assert.deepEqual(parsed.answers[0].selected, ['A', 'C'])
  assert.equal(parseAnswerText('1.4', questions).ok, false)
  assert.equal(parseAnswerText('2.1', questions).ok, false)
})

test('commands: button clicks fold into one answer, and an empty selection is reported', () => {
  const questions = [{ id: 'q1', question: 'x', options: [{ label: 'A' }, { label: 'B' }] }, { id: 'q2', question: 'y', options: [{ label: 'C' }] }]
  let state = new Map()
  state = applyClick(state, { qid: 'q1', sel: ['A'], toggle: false })
  assert.equal(fromClicks(state, questions).ok, false)
  state = applyClick(state, { qid: 'q2', sel: ['C'], toggle: false })
  assert.deepEqual(fromClicks(state, questions).answers, [{ id: 'q1', selected: ['A'] }, { id: 'q2', selected: ['C'] }])
})

test('commands: toggling a multi-select option twice removes it', () => {
  let state = new Map()
  state = applyClick(state, { qid: 'q1', sel: ['A'], toggle: true })
  state = applyClick(state, { qid: 'q1', sel: ['B'], toggle: true })
  assert.deepEqual([...state.get('q1')], ['A', 'B'])
  state = applyClick(state, { qid: 'q1', sel: ['A'], toggle: true })
  assert.deepEqual([...state.get('q1')], ['B'])
})

test('jsonstore: five backup generations survive, so one bad write cannot erase the only table', () => {
  const { file } = scratch('gen')
  for (let index = 0; index < 7; index += 1) writeState(file, { generation: index })
  const generations = []
  for (let index = 0; index <= 4; index += 1) {
    const candidate = index === 0 ? `${file}.bak` : `${file}.bak.${index}`
    generations.push(fs.existsSync(candidate) ? index : -1)
  }
  assert.deepEqual(generations, [0, 1, 2, 3, 4], 'all five rotated copies exist')
  assert.equal(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')).generation, 5)
  assert.equal(JSON.parse(fs.readFileSync(`${file}.bak.4`, 'utf8')).generation, 1)
})

test('groups: a damaged primary is refused even when a valid backup exists', () => {
  const { file } = scratch('groups-strict')
  const store = new GroupsStore(file)
  store.load()
  store.bind('sess-a', 'oc_1', 'DSH · A')
  store.persist()
  fs.writeFileSync(file, '{"version":1,"groups":', 'utf8')
  const broken = new GroupsStore(file)
  assert.equal(broken.load(), CORRUPT, 'no silent fallback to the backup')
  assert.equal(broken.unusable, true)
  assert.equal(broken.sessionForChat('oc_1'), undefined, 'routing is refused rather than served from a stale copy')
})

test('groups: an unknown version blocks writes instead of being overwritten', () => {
  const { file } = scratch('groups-version')
  writeState(file, { version: 99, groups: { keep: { chatId: 'oc_keep' } }, byChat: { oc_keep: 'keep' } })
  const store = new GroupsStore(file)
  assert.equal(store.load(), UNKNOWN_VERSION)
  assert.equal(store.unusable, true)
})
test('state: a legacy directory is moved once, contents and all', () => {
  assert.equal(STATE_DIR_NAME, 'dsh-feishu')
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-migrate-'))
  const env = { LOCALAPPDATA: base }
  const legacy = path.join(base, 'cc-feishu-dsh')
  fs.mkdirSync(legacy, { recursive: true })
  fs.writeFileSync(path.join(legacy, 'groups.json'), '{"version":1,"groups":{}}', 'utf8')
  fs.writeFileSync(path.join(legacy, 'config.json'), '{"app_id":"cli_x"}', 'utf8')

  const result = migrateState(env)
  assert.equal(result.migrated, true)
  assert.equal(result.from, legacy)
  assert.equal(result.to, path.join(base, 'dsh-feishu'))
  assert.equal(fs.existsSync(legacy), false, 'the old directory is gone, not copied')
  assert.equal(fs.readFileSync(path.join(base, 'dsh-feishu', 'groups.json'), 'utf8'), '{"version":1,"groups":{}}')
  assert.equal(fs.readFileSync(path.join(base, 'dsh-feishu', 'config.json'), 'utf8'), '{"app_id":"cli_x"}')
  // Second start: nothing left to migrate.
  assert.deepEqual(migrateState(env), { migrated: false, skipped: 'no-legacy-directory' })
})

test('state: two directories are left alone rather than merged', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-migrate-both-'))
  const env = { LOCALAPPDATA: base }
  fs.mkdirSync(path.join(base, 'cc-feishu-dsh'), { recursive: true })
  fs.mkdirSync(path.join(base, 'dsh-feishu'), { recursive: true })
  fs.writeFileSync(path.join(base, 'cc-feishu-dsh', 'groups.json'), '{"version":1,"groups":{"a":1}}', 'utf8')
  fs.writeFileSync(path.join(base, 'dsh-feishu', 'groups.json'), '{"version":1,"groups":{"b":2}}', 'utf8')

  const result = migrateState(env)
  assert.equal(result.migrated, false)
  assert.equal(result.skipped, 'both-exist')
  assert.equal(fs.existsSync(path.join(base, 'cc-feishu-dsh', 'groups.json')), true, 'nothing was moved')
  assert.match(fs.readFileSync(path.join(base, 'dsh-feishu', 'groups.json'), 'utf8'), /"b":2/, 'and nothing was overwritten')
})

test('state: an explicit FEISHU_BRIDGE_STATE never migrates anything', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-migrate-env-'))
  fs.mkdirSync(path.join(base, 'cc-feishu-dsh'), { recursive: true })
  const result = migrateState({ LOCALAPPDATA: base, FEISHU_BRIDGE_STATE: path.join(base, 'elsewhere') })
  assert.deepEqual(result, { migrated: false, skipped: 'env-override' })
  assert.equal(fs.existsSync(path.join(base, 'cc-feishu-dsh')), true)
})

test('state: each platform gets its own conventional base directory', () => {
  const home = os.homedir()
  // Windows: %LOCALAPPDATA%, and the documented fallback when it is unset.
  assert.equal(stateBaseFor('win32', { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }), 'C:\\Users\\x\\AppData\\Local')
  assert.equal(stateBaseFor('win32', {}), path.join(home, 'AppData', 'Local'))
  // macOS: Application Support, and it must NOT honour XDG_STATE_HOME — a Mac
  // ignores that variable, so reading it would point the bridge somewhere nobody
  // looks (and where nothing else on the machine cleans up).
  assert.equal(stateBaseFor('darwin', { XDG_STATE_HOME: '/tmp/xdg' }), path.join(home, 'Library', 'Application Support'))
  assert.equal(stateBaseFor('darwin', { LOCALAPPDATA: '/tmp/win' }), path.join(home, 'Library', 'Application Support'))
  // Linux and the BSDs: XDG first, then the XDG default.
  assert.equal(stateBaseFor('linux', { XDG_STATE_HOME: '/tmp/xdg' }), '/tmp/xdg')
  assert.equal(stateBaseFor('linux', {}), path.join(home, '.local', 'state'))
  assert.equal(stateBaseFor('freebsd', {}), path.join(home, '.local', 'state'))
})
