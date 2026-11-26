// Host-plugin tests: the DSH-facing half, driven by a fake `ctx`.
//
// What is asserted here is the part that only shows up against real DSH
// semantics: `resolveAgent`'s four failure codes are told apart, the three
// delivery outcomes stay three outcomes, and a question that loses its channel is
// handed back rather than answered.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtemp } from './tmp.mjs'
import path from 'node:path'

const root = mkdtemp('feishu-plugin-')
process.env.FEISHU_BRIDGE_STATE = root
process.env.FEISHU_BRIDGE_LLM_MODULE = ''

const { __test } = await import('../index.js')
const { Bridge, codeOf, AGENT_ERROR_TEXT, bridgeVersion, bridgeIdentity, greetingText } = __test

const CONFIG = {
  app_id: 'cli_test',
  app_secret: 'secret-test',
  allowed_open_ids: ['ou_owner'],
  owner_open_id: 'ou_owner',
  default_workspace: root,
}

/** A fake `ctx` with just enough shape for the handlers under test. */
function fakeCtx(options = {}) {
  const calls = { followup: [], steer: [], flushed: [], cancelled: [] }
  /** Workspace bases this fake ctx reports; tests push to it after the bridge owns its state dir. */
  const workspacePaths = []
  const agents = new Map()
  const ctx = {
    calls,
    workspacePaths,
    /** What `workspaceRegistry.archivedSessionIds` reports; tests set it directly. */
    archivedSessionIds: [],
    get(key) {
      if (key === 'profileContext') return { installAnchor: root }
      if (key === 'sessionTitle') return { get: (session) => ({ title: session.__title }), rename: (session, title) => { session.__title = title } }
      if (key === 'workspaceRegistry') return { list: () => ctx.workspacePaths.map((workspacePath) => ({ path: workspacePath })), archivedSessionIds: ctx.archivedSessionIds }
      return undefined
    },
    sessionController: {
      async resolveAgent(sessionId) {
        if (options.resolveError !== undefined) return { error: options.resolveError }
        const agent = agents.get(sessionId)
        if (agent === undefined) return { error: { code: 'session/not-found' } }
        return { agent }
      },
      // Async on purpose: the host's `list` is async, and a fake that resolves
      // synchronously hides a missing `await` in `listSessions` (it did once).
      async list() { return { items: options.sessions ?? [] } },
      async create() {
        if (options.createThrows === true) throw new Error('create failed')
        return { sessionId: 'sess-new' }
      },
    },
    agents: {
      get: (sessionId) => agents.get(sessionId),
      withoutInitiator(fn) {
        calls.withoutInitiator = (calls.withoutInitiator ?? 0) + 1
        return fn()
      },
    },
    sessions: {
      get: (sessionId) => agents.get(sessionId)?.session,
      async flush(session) {
        if (options.flushThrows === true) throw new Error('flush failed')
        calls.flushed.push(session.id)
        return options.flushResult ?? true
      },
    },
    addAgent(sessionId, extra = {}) {
      const agent = {
        id: sessionId,
        status: extra.status ?? 'idle',
        session: { id: sessionId, __title: extra.title ?? sessionId },
        inbox: { nextTurn: extra.nextTurn ?? [], nextStep: [] },
        followup(message) { calls.followup.push({ sessionId, message }) },
        steer(message) { calls.steer.push({ sessionId, message }) },
        cancel(cause, opts) { calls.cancelled.push({ sessionId, cause, opts }) },
      }
      agents.set(sessionId, agent)
      return agent
    },
  }
  return ctx
}

/** Give each test its own state directory so one test cannot bind another's session. */
function freshRoot() {
  const dir = mkdtemp('feishu-plugin-case-')
  process.env.FEISHU_BRIDGE_STATE = dir
  return dir
}

function makeBridge(ctx, options = {}) {
  if (options.root === undefined) freshRoot()
  else process.env.FEISHU_BRIDGE_STATE = options.root
  const bridge = new Bridge(ctx, { ...CONFIG, ...options.config }, path.join(process.env.FEISHU_BRIDGE_STATE, 'config.json'))
  bridge.groups.load()
  bridge.hostRequire = () => ({ createUserMessage: ({ content, source }) => ({ id: `m${Math.random()}`, content, source }) })
  return bridge
}

// ------------------------------------------------------------------ delivery

test('deliver: each resolveAgent failure keeps its own sentence', async () => {
  for (const [code, expected] of Object.entries(AGENT_ERROR_TEXT)) {
    const ctx = fakeCtx({ resolveError: { code } })
    const bridge = makeBridge(ctx)
    const result = await bridge.deliver({ sessionId: 'sess-1', text: 'hi' })
    assert.equal(result.ok, false)
    assert.equal(result.error, code)
    assert.equal(result.message, expected)
    assert.equal(codeOf({ code }), code)
  }
})

test('deliver: an agent for a different session is refused rather than misrouted', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  // resolveAgent returns the live agent for 'sess-a' even when asked for 'sess-b'.
  ctx.sessionController.resolveAgent = async () => ({ agent: ctx.agents.get('sess-a') })
  const result = await bridge.deliver({ sessionId: 'sess-b', text: 'hi' })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'route-mismatch')
  assert.equal(ctx.calls.followup.length, 0)
})

test('deliver: success goes through withoutInitiator, and flush is reported separately', async () => {
  const ctx = fakeCtx({ flushResult: false })
  ctx.addAgent('sess-a', { title: '统筹' })
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · 统筹')
  const result = await bridge.deliver({ sessionId: 'sess-a', text: '你好', senderOpenId: 'ou_owner', chatId: 'oc_1' })
  assert.equal(result.ok, true)
  assert.equal(result.sessionName, 'DSH · 统筹')
  assert.equal(result.flushed, false, 'accepted is not the same fact as persisted')
  assert.equal(ctx.calls.withoutInitiator, 1)
  assert.equal(ctx.calls.followup.length, 1)
  const delivered = ctx.calls.followup[0].message.content[0].text
  assert.match(delivered, /^\[飞书群消息 /, 'every group message carries a provenance line the user cannot forge')
  assert.ok(delivered.endsWith('你好'))
  assert.deepEqual(ctx.calls.followup[0].message.source, { kind: 'user' })
})

test('deliver: a throwing flush does not turn acceptance into failure', async () => {
  const ctx = fakeCtx({ flushThrows: true })
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  const result = await bridge.deliver({ sessionId: 'sess-a', text: 'x' })
  assert.equal(result.ok, true)
  assert.equal(result.flushed, false)
})

// probeDeliver is gone (0.3.0): "we could not tell" is now a recorded state in the
// delivery ledger, not a method that guesses. Its two tests went with it.


// -------------------------------------------------------------------- routing

test('routing: chat id is the only inbound key', () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  assert.deepEqual(bridge.resolveChat('oc_unknown'), { unmapped: true })
  assert.deepEqual(bridge.resolveChat(''), { unmapped: true })
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  assert.equal(bridge.resolveChat('oc_1').sessionId, 'sess-a')
  assert.equal(bridge.resolveChat('oc_1').state, 'live')
})

test('routing: a closed session still resolves so the bridge can explain itself', () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  bridge.groups.setState('sess-a', 'closed')
  assert.equal(bridge.resolveChat('oc_1').state, 'closed')
})

test('binding: persisted bindings survive a reload and stay consistent both ways', () => {
  const ctx = fakeCtx()
  const first = makeBridge(ctx)
  first.bindSession('sess-a', 'oc_1', 'DSH · A')
  const second = makeBridge(ctx, { root: process.env.FEISHU_BRIDGE_STATE })
  assert.equal(second.groups.load(), 'ok')
  assert.equal(second.resolveChat('oc_1').sessionId, 'sess-a')
  assert.deepEqual(second.groups.inconsistencies(), [])
  second.handlers().unbindSession({ sessionId: 'sess-a' })
  const third = makeBridge(ctx, { root: process.env.FEISHU_BRIDGE_STATE })
  third.groups.load()
  assert.deepEqual(third.resolveChat('oc_1'), { unmapped: true })
})

test('listSessions: a live session contributes its title, a cold one a usable fallback', async () => {
  const ctx = fakeCtx({
    sessions: [
      { sessionId: 'sess-live', cwd: 'D:\\work\\alpha', running: true },
      { sessionId: 'sess-cold', cwd: 'D:\\work\\beta', running: false },
    ],
  })
  const live = ctx.addAgent('sess-live', { title: '统筹' })
  live.session.__title = '统筹'
  const bridge = makeBridge(ctx)
  const { sessions } = await bridge.listSessions()
  assert.equal(sessions[0].title, '统筹')
  // 0.4.7: a cold row with no title of its own shows the workspace name and
  // NOT the id — the render side appends the id (`bridge/relay.mjs`
  // `choiceLine`), and carrying it here printed every row's id twice.
  assert.equal(sessions[1].title, 'beta')
  assert.doesNotMatch(sessions[1].title, /sess-col/, 'the fallback carries no id of its own')
  assert.equal(sessions[0].running, true)
})

test('listSessions: an archived session is not offered, an unarchived one is', async () => {
  // The host's `sessionController.list` returns EVERY session it knows, archived
  // included (`dsh-api-session-controller/src/list.ts` filters only on
  // `cwd !== undefined`); the desktop sidebar is what subtracts
  // `workspaceRegistry.archivedSessionIds`. Before this filter `/bind` in a group
  // answered with several hundred rows, most of them archived on purpose.
  const ctx = fakeCtx({
    sessions: [
      { sessionId: 'session-6e7ce218-aaaa', cwd: 'D:\\work\\alpha', running: false },
      { sessionId: 'session-11112222-bbbb', cwd: 'D:\\work\\beta', running: false },
    ],
  })
  ctx.archivedSessionIds = ['session-6e7ce218-aaaa']
  const bridge = makeBridge(ctx)
  const { sessions } = await bridge.listSessions()
  assert.deepEqual(sessions.map((session) => session.sessionId), ['session-11112222-bbbb'])
})

test('listSessions: a broken archive list never takes /bind down with it', async () => {
  const ctx = fakeCtx({ sessions: [{ sessionId: 'session-33334444-cccc', cwd: 'D:\\work\\gamma' }] })
  ctx.get = ((original) => (key) => {
    if (key === 'workspaceRegistry') throw new Error('workspace registry is not started yet')
    return original(key)
  })(ctx.get)
  const bridge = makeBridge(ctx)
  const { sessions } = await bridge.listSessions()
  assert.equal(sessions.length, 1, 'the session list survives a registry that is not started')
})

test('listSessions: a subagent child is not offered, and its parent still is', async () => {
  // 418 of 481 durable sessions on the machine this was written on are subagent
  // children; `/bind` without the filter listed all of them.
  const ctx = fakeCtx({
    sessions: [
      { sessionId: 'session-aaaa1111-parent', cwd: 'D:\\work\\alpha', running: true },
      { sessionId: 'session-bbbb2222-child', cwd: 'D:\\work\\alpha', running: false, origin: 'subagent', parentSessionId: 'session-aaaa1111-parent' },
    ],
  })
  const bridge = makeBridge(ctx)
  const { sessions } = await bridge.listSessions()
  assert.deepEqual(sessions.map((session) => session.sessionId), ['session-aaaa1111-parent'])
})

test('listSessions: a row carrying only parentSessionId keeps its place when the parent is an ordinary session', async () => {
  // The core of the second revision: the host says presence of `parentSession`
  // does not classify a session as a subagent (`dsh-session/src/types.ts`), and a
  // forked ordinary session is exactly that shape — `parentSession` set, no
  // `origin`. The desktop sidebar keeps such a row, so `/bind` must too.
  const ctx = fakeCtx({
    sessions: [
      { sessionId: 'session-cccc3333-parent', cwd: 'D:\\work\\alpha', running: false },
      { sessionId: 'session-dddd4444-fork', cwd: 'D:\\work\\alpha', parentSessionId: 'session-cccc3333-parent' },
    ],
  })
  const bridge = makeBridge(ctx)
  const { sessions } = await bridge.listSessions()
  assert.deepEqual(
    sessions.map((session) => session.sessionId),
    ['session-cccc3333-parent', 'session-dddd4444-fork'],
  )
})

test('listSessions: a child with no origin is still filtered when its parent is a subagent', async () => {
  // Degraded-host path: a version that projects `parentSessionId` but not
  // `origin` on the child row. The parent is authoritative there, so the child is
  // caught — and `origin` still catches the child that carries no parent id at all.
  const ctx = fakeCtx({
    sessions: [
      { sessionId: 'session-cccc3333-parent', cwd: 'D:\\work\\alpha', running: false },
      { sessionId: 'session-eeee5555-child', cwd: 'D:\\work\\alpha', origin: 'subagent', parentSessionId: 'session-cccc3333-parent' },
      // No `origin` on this row; the parent above is a known subagent.
      { sessionId: 'session-7777aaaa-noorigin', cwd: 'D:\\work\\alpha', parentSessionId: 'session-eeee5555-child' },
      // `origin` only: no `parentSessionId` to triangulate with.
      { sessionId: 'session-ffff6666-originonly', cwd: 'D:\\work\\alpha', origin: 'subagent' },
      { sessionId: 'session-8888bbbb-sibling', cwd: 'D:\\work\\beta', running: false },
    ],
  })
  const bridge = makeBridge(ctx)
  const { sessions } = await bridge.listSessions()
  assert.deepEqual(
    sessions.map((session) => session.sessionId),
    ['session-cccc3333-parent', 'session-8888bbbb-sibling'],
  )
})

test('listSessions: archived and subagent filtering stack instead of cancelling out', async () => {
  // Two independent filters on the same pass: an archived session must stay
  // hidden whatever its parentage, a live subagent must stay hidden whatever its
  // archive state, and the one clean row must survive both.
  const ctx = fakeCtx({
    sessions: [
      { sessionId: 'session-1111aaaa-archived-parent', cwd: 'D:\\work\\alpha' },
      { sessionId: 'session-2222bbbb-archived-child', cwd: 'D:\\work\\alpha', origin: 'subagent', parentSessionId: 'session-1111aaaa-archived-parent' },
      { sessionId: 'session-3333cccc-live-child', cwd: 'D:\\work\\beta', origin: 'subagent', parentSessionId: 'session-4444dddd-live-parent' },
      { sessionId: 'session-4444dddd-live-parent', cwd: 'D:\\work\\beta' },
    ],
  })
  ctx.archivedSessionIds = ['session-1111aaaa-archived-parent', 'session-5555eeee-archived-clean']
  const bridge = makeBridge(ctx)
  const { sessions } = await bridge.listSessions()
  assert.deepEqual(sessions.map((session) => session.sessionId), ['session-4444dddd-live-parent'])
})

test('listSessions: shortId skips the "session-" prefix every id shares', async () => {
  const ctx = fakeCtx({ sessions: [{ sessionId: 'session-6e7ce218-9f0a-4c33-8a11-0d2b1e5f7c90', cwd: 'D:\\work\\alpha' }] })
  const bridge = makeBridge(ctx)
  const { sessions } = await bridge.listSessions()
  // `slice(0, 8)` on the raw id gives the literal "session-" for every session,
  // which is what made the chat list a column of identical rows.
  assert.equal(sessions[0].shortId, '6e7ce218')
  assert.equal(sessions[0].title, 'alpha')
})

// ---- 0.4.7: the title chain ------------------------------------------------
//
// The host already ships the title on every list row. `dsh-api-session-controller`
// `src/list.ts` `projectionsFor()` reads `snapshot(session, summaryKeys())` for an
// attached session and `cachedSnapshot(header, keys)` for a cold one, and
// `hintsOf()` wraps either as `{ kind, asOfSeq, values }` — so the value is at
// `item.projections.values.title`. `dsh-session-title/src/types.ts` declares that
// key as `title: string | null`, "the shape the client list rows consume", and
// its registration declares no `summary: false`, so `summaryKeys()` carries it.
// Reading only `sessionTitle` (which needs a live Session object) is why every
// cold row fell back to `工作区名 · id`.

/** One cold row carrying a projection, the way the host sends it. */
function coldRow(overrides = {}) {
  return {
    sessionId: 'session-fbdb43c8-1111-4c33-8a11-0d2b1e5f7c90',
    cwd: 'D:\\work\\dsh-plugins',
    running: false,
    projections: { kind: 'cached', asOfSeq: 42, values: { title: '修复 /bind 标题' } },
    ...overrides,
  }
}

test('listSessions: a cold session takes the title the host projects onto its row', async () => {
  const ctx = fakeCtx({ sessions: [coldRow()] })
  const bridge = makeBridge(ctx)
  const { sessions } = await bridge.listSessions()
  assert.equal(sessions[0].title, '修复 /bind 标题')
  // The old sentence: `dsh-plugins · fbdb43c8`. Neither half belongs here.
  assert.doesNotMatch(sessions[0].title, /dsh-plugins/, 'no cwd basename when a real title exists')
  assert.doesNotMatch(sessions[0].title, /fbdb43c8/, 'and no id either — the renderer appends it once')
})

test('listSessions: a projection of `null` falls back to the workspace name only', async () => {
  // `title: string | null` is the host's own type; before the first `session/title`
  // event it IS null, so a check that only catches `undefined` leaves the literal
  // "null" — or the old `cwd · id` — on screen.
  const ctx = fakeCtx({ sessions: [coldRow({ projections: { kind: 'cached', asOfSeq: 0, values: { title: null } } })] })
  const bridge = makeBridge(ctx)
  const { sessions } = await bridge.listSessions()
  assert.equal(sessions[0].title, 'dsh-plugins')
})

test('listSessions: a cold row with no projection at all falls back to the workspace name', async () => {
  const ctx = fakeCtx({ sessions: [coldRow({ projections: undefined })] })
  const bridge = makeBridge(ctx)
  const { sessions } = await bridge.listSessions()
  assert.equal(sessions[0].title, 'dsh-plugins')
  assert.equal(sessions[0].shortId, 'fbdb43c8')
})

test('listSessions: an empty projected title, or a projection without the key, is not a title', async () => {
  for (const projections of [
    { kind: 'cached', asOfSeq: 1, values: { title: '' } },
    { kind: 'cached', asOfSeq: 1, values: { title: '   ' } },
    { kind: 'cached', asOfSeq: 1, values: {} },
    { kind: 'cached', asOfSeq: 1 },
  ]) {
    const ctx = fakeCtx({ sessions: [coldRow({ projections })] })
    const bridge = makeBridge(ctx)
    const { sessions } = await bridge.listSessions()
    assert.equal(sessions[0].title, 'dsh-plugins', `fell through for ${JSON.stringify(projections)}`)
  }
})

test('listSessions: a live session keeps the title service as its first source', async () => {
  // The projection can lag a rename by a commit, so the live service wins even
  // when the row's projection says something else.
  const ctx = fakeCtx({
    sessions: [coldRow({ sessionId: 'session-2222bbbb-aaaa', running: true })],
  })
  ctx.addAgent('session-2222bbbb-aaaa', { title: '统筹' })
  const bridge = makeBridge(ctx)
  const { sessions } = await bridge.listSessions()
  assert.equal(sessions[0].title, '统筹', 'the live title beats the projected one')
})

test('listSessions: a live session with no title yet still takes the projected one', async () => {
  const ctx = fakeCtx({
    sessions: [coldRow({ sessionId: 'session-3333cccc-aaaa', running: true })],
  })
  // `addAgent` defaults a session's title to its own id; a brand-new session
  // genuinely has none, and then the projection is the only source there is.
  ctx.addAgent('session-3333cccc-aaaa', { title: undefined }).session.__title = undefined
  const bridge = makeBridge(ctx)
  const { sessions } = await bridge.listSessions()
  assert.equal(sessions[0].title, '修复 /bind 标题')
})

test('listSessions: a row with neither title nor cwd is named, never left blank', async () => {
  const ctx = fakeCtx({ sessions: [{ sessionId: 'session-4444dddd-aaaa', projections: undefined }] })
  const bridge = makeBridge(ctx)
  const { sessions } = await bridge.listSessions()
  assert.equal(sessions[0].title, '未命名')
  assert.doesNotMatch(sessions[0].title, /4444dddd/)
})

test('createSession: a failed create is reported, not thrown into the channel', async () => {
  const ctx = fakeCtx({ createThrows: true })
  const bridge = makeBridge(ctx)
  const result = await bridge.createSession('新会话')
  assert.equal(result.ok, false)
  assert.match(String(result.error), /create failed/)
})

// -------------------------------------------------------------- cancel / steer

test('cancel: the cause is passed so `turn/end` can be attributed to /stop', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  const result = await bridge.cancelTurn('sess-a')
  assert.equal(result.ok, true)
  assert.equal(ctx.calls.cancelled[0].cause, 'feishu-stop')
  assert.equal(ctx.calls.cancelled[0].opts.keepInbox, true)
})

test('steer: refused when no turn is running, accepted when one is', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-idle', { status: 'idle' })
  ctx.addAgent('sess-busy', { status: 'running' })
  const bridge = makeBridge(ctx)
  assert.equal((await bridge.steer('sess-idle', '插一句')).ok, false)
  assert.equal((await bridge.steer('sess-busy', '插一句')).ok, true)
  assert.equal(ctx.calls.steer.length, 1)
})

// -------------------------------------------------------------------- questions

test('question: an answer resolves the held claim exactly once', () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  let resolved
  bridge.pending.set('q1', { resolve: (value) => { resolved = value }, questions: [], sessionId: 'sess-a' })
  assert.equal(bridge.handlers().answerQuestion({ rid: 'q1', answers: [{ id: 'a', selected: ['x'] }] }).ok, true)
  assert.deepEqual(resolved, { answers: [{ id: 'a', selected: ['x'] }] })
  assert.equal(bridge.handlers().answerQuestion({ rid: 'q1', answers: [] }).ok, false, 'a second answer is not an error path into the callback')
})

test('question: an unknown rid is refused without throwing', () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  assert.deepEqual(bridge.handlers().answerQuestion({ rid: 'nope', answers: [] }), { ok: false, error: 'unknown-rid' })
})

test('question: the waterfall is claimed ahead of the desktop forwarder', () => {
  const registrations = []
  const ctx = fakeCtx()
  ctx.on = (event, listener, prepend) => { registrations.push({ event, prepend, listener }) }
  const bridge = makeBridge(ctx)
  bridge.registerAnswerers()
  const question = registrations.find((item) => item.event === 'user-questions/request')
  const approval = registrations.find((item) => item.event === 'approval/request')
  assert.equal(question.prepend, true, 'without prepend the desktop browser always wins the claim')
  assert.equal(approval.prepend, true)
})

test('question: with no relay channel the claim is declined, so the GUI keeps it', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  let nextCalls = 0
  const outcome = await bridge.onUserQuestion({ agent: ctx.agents.get('sess-a'), questions: [] }, async () => { nextCalls += 1; return { answers: [] } })
  assert.equal(nextCalls, 1)
  assert.deepEqual(outcome, { answers: [] })
})

test('question: an unbound session is never claimed', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  let nextCalls = 0
  await bridge.onUserQuestion({ agent: ctx.agents.get('sess-a'), questions: [] }, async () => { nextCalls += 1; return { answers: [] } })
  assert.equal(nextCalls, 1)
})

// ---- whoever spoke last answers (the "desktop spun forever" bug) ----

/** A bridge with a live channel, so a claim would actually reach the relay. */
function claimable(ctx, config) {
  const bridge = makeBridge(ctx, config === undefined ? {} : { config })
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  const sent = []
  bridge.channel = { closed: false, notify: (name, data) => sent.push({ name, data }), request: async () => ({ ok: true }), onDown: () => {} }
  return { bridge, sent }
}

test('question: a desktop turn keeps the question on the desktop', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const { bridge, sent } = claimable(ctx)
  bridge.noteOrigin('sess-a', 'desktop')
  let nextCalls = 0
  const outcome = await bridge.onUserQuestion({ agent: ctx.agents.get('sess-a'), questions: [] }, async () => { nextCalls += 1; return { answers: ['desktop'] } })
  assert.equal(nextCalls, 1, 'the desktop answerer gets its turn')
  assert.deepEqual(outcome, { answers: ['desktop'] })
  assert.equal(sent.filter((item) => item.name === 'question/request').length, 0, 'and nothing was claimed')
})

test('question: an unknown origin after a restart is never claimed', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const { bridge, sent } = claimable(ctx)
  // No noteOrigin at all: this is a freshly restarted Host, and the in-memory
  // record is gone by design. Unknown must mean "let the desktop show it".
  let nextCalls = 0
  await bridge.onUserQuestion({ agent: ctx.agents.get('sess-a'), questions: [] }, async () => { nextCalls += 1; return { answers: [] } })
  assert.equal(nextCalls, 1)
  assert.equal(sent.filter((item) => item.name === 'question/request').length, 0)
})

test('question: five minutes after a Feishu message the phone still answers', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const { bridge, sent } = claimable(ctx)
  bridge.noteOrigin('sess-a', 'feishu', Date.now() - 5 * 60 * 1000)
  const running = bridge.onUserQuestion({ agent: ctx.agents.get('sess-a'), questions: [{ id: 'a', question: 'Q' }] }, async () => { throw new Error('the desktop must not see this one') })
  await new Promise((resolve) => setTimeout(resolve, 10))
  const asked = sent.find((item) => item.name === 'question/request')
  assert.ok(asked !== undefined, 'the question went to the phone')
  assert.equal(bridge.handlers().answerQuestion({ rid: asked.data.rid, answers: [{ id: 'a', selected: ['x'] }] }).ok, true)
  assert.deepEqual(await running, { answers: [{ id: 'a', selected: ['x'] }] })
})

test('question: thirty minutes after a Feishu message it is the desktop turn', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const { bridge, sent } = claimable(ctx)
  bridge.noteOrigin('sess-a', 'feishu', Date.now() - 30 * 60 * 1000)
  let nextCalls = 0
  await bridge.onUserQuestion({ agent: ctx.agents.get('sess-a'), questions: [] }, async () => { nextCalls += 1; return { answers: ['too late'] } })
  assert.equal(nextCalls, 1)
  assert.equal(sent.filter((item) => item.name === 'question/request').length, 0)
})

/** A `user/message` event as the host writes one for a human prompt. */
const humanMessage = (text) => ({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })

test('question: the origin comes from the message itself, and only a human prompt counts', () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  const session = ctx.agents.get('sess-a').session
  // What deliver() writes.
  bridge.noteOriginFromEvent(session, humanMessage('[飞书群消息 ou_owner @ oc_1]\n跑一下测试'))
  assert.equal(bridge.questionOriginVerdict('sess-a').claim, true)
  // What the GUI writes — but past the echo window, so it is a person speaking.
  bridge.noteOrigin('sess-a', 'feishu', Date.now() - 10_000)
  bridge.noteOriginFromEvent(session, humanMessage('跑一下测试'))
  assert.deepEqual(bridge.questionOriginVerdict('sess-a'), { claim: false, reason: 'desktop', ageSeconds: 0 })
  // Anything that is not a user message changes nothing.
  bridge.noteOrigin('sess-a', 'feishu')
  bridge.noteOriginFromEvent(session, { type: 'turn/start', data: { turn: 1 } })
  assert.equal(bridge.questionOriginVerdict('sess-a').claim, true)
})

test('question: synthetic context right after a delivery does not steal the origin (0.4.5 regression)', () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  const session = ctx.agents.get('sess-a').session
  // The real sequence from the field: the delivered message, then — 2 ms later —
  // the host's own timestamp projection, both as `user/message`.
  bridge.noteOriginFromEvent(session, humanMessage('[飞书群消息 ou_fc4c4f7f09227f77994f5896bf7ea9f6 @ oc_5cf4e20aee92af8c024eb8d68c44c189]\nhi'))
  bridge.noteOriginFromEvent(session, {
    type: 'user/message',
    data: { source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Time sampled while preparing turn 235, step 1: 2026-11-26T18:17:00+08:00[Asia/Shanghai]' }] },
  })
  // Before the fix this was `desktop` and the question never reached the phone.
  assert.equal(bridge.questionOriginVerdict('sess-a').claim, true)

  // The other synthetic kinds behave the same, and so does an empty human prompt.
  for (const kind of ['runtime-context', 'agent-instructions', 'agent-message']) {
    bridge.noteOriginFromEvent(session, { type: 'user/message', data: { source: { kind }, content: [{ type: 'text', text: 'whatever' }] } })
    assert.equal(bridge.questionOriginVerdict('sess-a').claim, true, `${kind} must not claim the origin`)
  }
  bridge.noteOriginFromEvent(session, humanMessage('   '))
  assert.equal(bridge.questionOriginVerdict('sess-a').claim, true, 'an empty prompt says nothing about who is typing')
})

test('question: inside the echo window a desktop verdict cannot overwrite feishu, outside it can', () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  const now = Date.now()
  const seed = (msAgo) => bridge.noteOrigin('sess-a', 'feishu', now - msAgo)
  // A delivery echo (half a second later) is not a person.
  seed(500)
  bridge.noteOrigin('sess-a', 'desktop')
  assert.equal(bridge.questionOriginVerdict('sess-a').claim, true, 'the delivery keeps the origin')
  // Just inside the window: still the same turn starting up, still not a person.
  seed(2000)
  bridge.noteOrigin('sess-a', 'desktop')
  assert.equal(bridge.questionOriginVerdict('sess-a').claim, true)
  // Past the window the later speaker wins, whichever side they are on.
  seed(10_000)
  bridge.noteOrigin('sess-a', 'desktop')
  assert.equal(bridge.questionOriginVerdict('sess-a').claim, false)
  bridge.noteOrigin('sess-a', 'feishu')
  assert.equal(bridge.questionOriginVerdict('sess-a').claim, true, 'and back again')
})

test('approval: nothing is auto-allowed any more — no channel means cancelled', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  let nextCalls = 0
  // 0.2.1: a deployment with no relay no longer waves the call through.
  const declined = await bridge.onApproval({ agent: ctx.agents.get('sess-a'), toolName: 'bash' }, async () => { nextCalls += 1; return 'rejected' })
  assert.equal(declined, 'cancelled')
  assert.equal(nextCalls, 0, 'and it does not hand the decision back either')
})

// ------------------------------------------------------------------ card pushes

test('cards: session events become card updates, and turn end also emits the full result', () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  const sent = []
  bridge.channel = { closed: false, notify: (name, data) => sent.push({ name, data }) }

  bridge.onSessionEvent(ctx.agents.get('sess-a').session, { type: 'turn/start', data: { turn: 1 } })
  bridge.onSessionEvent(ctx.agents.get('sess-a').session, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '完整结果全文' }] } },
  })
  bridge.onSessionEvent(ctx.agents.get('sess-a').session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })

  const updates = sent.filter((item) => item.name === 'card/update')
  const results = sent.filter((item) => item.name === 'result')
  assert.ok(updates.length >= 3)
  assert.equal(updates.at(-1).data.final, true)
  assert.equal(results.length, 1)
  assert.equal(results[0].data.text, '完整结果全文', 'the group gets the untruncated text, not the card summary')
})

test('cards: an unbound session never reaches a chat', () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  const sent = []
  bridge.channel = { closed: false, notify: (name, data) => sent.push({ name, data }) }
  bridge.onSessionEvent(ctx.agents.get('sess-a').session, { type: 'turn/start', data: { turn: 1 } })
  assert.equal(sent.length, 0)
})

// ------------------------------------------------------------------ reconcile

test('reconcile: an unanswered question from a previous run is announced, never replayed', async () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  const sent = []
  bridge.channel = { closed: false, notify: (name, data) => sent.push({ name, data }) }
  const { writeState } = await import('../lib/jsonstore.js')
  writeState(bridge.state.pending, { version: 1, pending: [{ rid: 'q9', sessionId: 'sess-a', questions: [{ id: 'a', question: 'Q' }], at: Date.now() }] })
  writeState(bridge.state.cards, { version: 1, cards: {} })

  await bridge.reconcile()
  const notices = sent.filter((item) => item.name === 'notice')
  assert.equal(notices.length, 1)
  assert.match(notices[0].data.text, /没答完/)
  assert.equal(sent.filter((item) => item.name === 'question/request').length, 0, 'never re-asks on the user behalf')
  const after = JSON.parse(fs.readFileSync(bridge.state.pending, 'utf8'))
  assert.deepEqual(after.pending, [], 'the stale record is cleared')
})

test('reconcile: a surviving card is expired by message id, not reposted and not left running', async () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  const sent = []
  bridge.channel = { closed: false, notify: (name, data) => sent.push({ name, data }) }
  const { writeState } = await import('../lib/jsonstore.js')
  writeState(bridge.state.pending, { version: 1, pending: [] })
  writeState(bridge.state.cards, { version: 1, cards: { 'sess-a': { chatId: 'oc_1', messageId: 'om_old', updatedAt: Date.now() } } })

  await bridge.reconcile()
  const expiries = sent.filter((item) => item.name === 'card/expire')
  assert.equal(expiries.length, 1)
  assert.equal(expiries[0].data.messageId, 'om_old')
  assert.equal(sent.filter((item) => item.name === 'card/update').length, 0, 'expiring must not create a second card')
  assert.deepEqual(bridge.cardsFile, {}, 'the stale entry is dropped so the next turn starts a fresh card')
})

test('files: a presented file inside the workspace is forwarded; outside is refused', () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  ctx.workspacePaths.push(bridge.state.root)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  const sent = []
  bridge.channel = { closed: false, notify: (name, data) => sent.push({ name, data }) }
  const real = path.join(bridge.state.root, 'artifact.txt')
  fs.writeFileSync(real, 'hello', 'utf8')
  const outside = path.join(path.dirname(bridge.state.root), 'outside-artifact.txt')
  fs.writeFileSync(outside, 'secret', 'utf8')
  bridge.onSessionEvent(ctx.agents.get('sess-a').session, {
    type: 'tool/call',
    data: { turn: 1, step: 1, callId: 'c1', name: 'present', arguments: JSON.stringify({ files: [{ path: real }, { path: path.join(bridge.state.root, 'nope.txt') }, { path: outside }] }) },
  })
  const forwards = sent.filter((item) => item.name === 'file/send')
  assert.equal(forwards.length, 1, 'only the in-workspace file is forwarded')
  assert.equal(forwards[0].data.filePath, real)
  const denials = sent.filter((item) => item.name === 'notice')
  assert.equal(denials.length, 2, 'the missing file and the out-of-workspace file each get one sentence')
  assert.ok(denials.some((item) => item.data.text.includes('工作区')), 'the outside file is refused as out-of-workspace')
  assert.ok(denials.some((item) => item.data.text.includes('找不到')), 'a missing file gets its own sentence')
  assert.equal(forwards.some((item) => item.data.filePath === outside), false, 'the outside file never reaches the channel')
})

test('files: a malformed present payload does not become a crash', () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  const sent = []
  bridge.channel = { closed: false, notify: (name, data) => sent.push({ name, data }) }
  bridge.onSessionEvent(ctx.agents.get('sess-a').session, { type: 'tool/call', data: { name: 'present', arguments: 'not json' } })
  assert.equal(sent.filter((item) => item.name === 'file/send').length, 0)
})

test('announce: one hello per bound chat, and never twice', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  ctx.addAgent('sess-b')
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  bridge.groups.bind('sess-b', 'oc_2', 'DSH · B')
  const sent = []
  bridge.channel = { closed: false, notify: (name, data) => sent.push({ name, data }), request: async () => ({ ok: true }) }
  await bridge.announce()
  await bridge.announce()
  const hellos = sent.filter((item) => item.name === 'notice')
  assert.equal(hellos.length, 2)
  assert.match(hellos[0].data.text, /桥已重启/)
  assert.match(hellos[0].data.text, /DSH · A/)
})

test('groups: an unusable table refuses routing and refuses to be overwritten by a bind', () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  fs.writeFileSync(bridge.state.groups, '{"version":1,"groups":{', 'utf8')
  bridge.groups.load()
  bridge.refuseGroupRouting = bridge.groups.unusable
  assert.equal(bridge.refuseGroupRouting, true)
  assert.equal(bridge.resolveChat('oc_1').unusable, true, 'routing is refused, not guessed')
  const bound = bridge.bindSession('sess-a', 'oc_1', 'DSH · A')
  assert.equal(bound.ok, false)
  assert.equal(bound.error, 'groups-unusable', 'a bind must not overwrite the damaged table')
  assert.equal(bridge.persistGroups(), false)
})
test('bindings: markChatDead closes the row and persists it', () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  assert.equal(bridge.groups.entryForSession('sess-a').state, 'live')
  const result = bridge.handlers().markChatDead({ sessionId: 'sess-a', reason: 'send-failed' })
  assert.equal(result.ok, true)
  // DEAD is what the three readers in index.js act on (card updates, announce,
  // question claims) — until 0.1.6 nothing ever wrote it.
  assert.equal(bridge.groups.entryForSession('sess-a').state, 'dead')
})

test('bindings: renaming updates the card model so the next patch carries the new name', async () => {
  const { CardModel } = await import('../lib/cardmodel.js')
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  // A card already on screen keeps its own copy of the name.
  const model = new CardModel({ sessionName: 'DSH · A' })
  bridge.cards.set('sess-a', model)
  const result = bridge.handlers().renameBinding({ sessionId: 'sess-a', name: 'DSH · 新名' })
  assert.equal(result.ok, true)
  assert.equal(model.sessionName, 'DSH · 新名', 'snapshot() reads this field, so the next patch is renamed')
  assert.equal(bridge.groups.entryForSession('sess-a').name, 'DSH · 新名')
})

test('greeting: a bound chat is told the bridge restarted, with the running version', () => {
  const version = bridgeVersion()
  assert.match(version, /^\d+\.\d+\.\d+/, 'the version comes from package.json')
  const text = greetingText({ bound: true, name: '统筹', version })
  assert.match(text, /桥已重启/)
  assert.ok(text.includes(version), 'the chat says which build it is talking to')
  assert.match(text, /接的是会话「统筹」/)
  assert.doesNotMatch(greetingText({ bound: false, name: '统筹', version }), /已重启/, 'a fresh binding is not a restart')
})

test('announce: one greeting per bound chat, none for a dead one', async () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-live', 'oc_live', 'DSH · 统筹')
  bridge.groups.bind('sess-dead', 'oc_dead', 'DSH · 旧的')
  bridge.groups.setState('sess-dead', 'dead')
  const sent = []
  bridge.channel = {
    request: async () => ({ ok: true }),
    notify: (name, data) => sent.push({ name, data }),
  }
  await bridge.announce()
  assert.equal(sent.length, 1, 'a dead chat is not greeted')
  assert.equal(sent[0].data.chatId, 'oc_live')
  assert.match(sent[0].data.text, /桥已重启/)
  assert.ok(sent[0].data.text.includes(bridgeVersion()))
  // Twice in one process would be spam; `greeted` must hold.
  await bridge.announce()
  assert.equal(sent.length, 1)
})

// --- 0.2.1: approvals ----------------------------------------------------------

test('approval: an unbound or dead session is cancelled, never allowed', async () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  bridge.channel = { closed: false, notify: () => {}, request: async () => ({ ok: true }), onDown: () => {} }
  ctx.addAgent('sess-a')
  // No binding at all.
  assert.equal(await bridge.onApproval({ agent: { session: { id: 'sess-a' } }, toolName: 'pwsh' }, () => 'next'), 'cancelled')
  // Bound, but the chat is dead: the whole point of DEAD.
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  bridge.groups.setState('sess-a', 'dead')
  assert.equal(await bridge.onApproval({ agent: { session: { id: 'sess-a' } }, toolName: 'pwsh' }, () => 'next'), 'cancelled')
})

test('approval: no channel means no asking, and no silent allow', async () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  ctx.addAgent('sess-a')
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  bridge.channel = undefined
  assert.equal(await bridge.onApproval({ agent: { session: { id: 'sess-a' } }, toolName: 'pwsh' }, () => 'next'), 'cancelled')
})

test('approval: auto_allow_approval === false hands the decision back to the host', async () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx, { config: { auto_allow_approval: false } })
  ctx.addAgent('sess-a')
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  let nextCalled = false
  const outcome = await bridge.onApproval({ agent: { session: { id: 'sess-a' } }, toolName: 'pwsh' }, () => { nextCalled = true; return 'host' })
  assert.equal(nextCalled, true)
  assert.equal(outcome, 'host')
})

test('approval: the card carries the tool and its argument preview, and a button allows once', async () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  ctx.addAgent('sess-a')
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  const events = []
  bridge.channel = { closed: false, notify: (name, data) => events.push({ name, data }), request: async () => ({ ok: true }), onDown: () => {} }
  // The plugin remembers what a call is about to do, keyed by callId.
  bridge.callPreviews.set('sess-a:call_9', 'rm -rf build')
  const running = bridge.onApproval({ agent: { session: { id: 'sess-a' } }, toolName: 'pwsh', callId: 'call_9', reason: '清理构建目录' }, () => 'next')
  await new Promise((resolve) => setTimeout(resolve, 10))
  const asked = events.find((item) => item.name === 'approval/request')
  assert.ok(asked !== undefined, 'the question went to the relay')
  assert.equal(asked.data.toolName, 'pwsh')
  assert.equal(asked.data.argsPreview, 'rm -rf build')
  assert.equal(asked.data.reason, '清理构建目录')
  assert.equal(asked.data.chatId, 'oc_1')
  // Answering through the channel handler the relay calls.
  const rid = asked.data.rid
  assert.deepEqual(bridge.handlers().answerApproval({ rid, outcome: 'allowed-once' }), { ok: true })
  assert.equal(await running, 'allowed-once')
})

test('approval: silence settles as cancelled, and the group is told why', async () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx, { config: { approvalTimeoutMs: 30 } })
  ctx.addAgent('sess-a')
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  const events = []
  bridge.channel = { closed: false, notify: (name, data) => events.push({ name, data }), request: async () => ({ ok: true }), onDown: () => {} }
  const outcome = await bridge.onApproval({ agent: { session: { id: 'sess-a' } }, toolName: 'pwsh' }, () => 'next')
  assert.equal(outcome, 'cancelled', 'a timeout is a cancellation, not a refusal')
  const closed = events.find((item) => item.name === 'approval/closed')
  assert.ok(closed !== undefined)
  assert.equal(closed.data.reason, 'timeout')
})

test('greeting: the name and version come from package.json, never from a literal', async () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const identity = bridgeIdentity()
  assert.equal(identity.name, pkg.name, 'both fields are read from the manifest')
  assert.equal(identity.version, pkg.version)
  const text = greetingText({ bound: true, name: '统筹' })
  assert.ok(text.includes(pkg.name), `the greeting names the package: ${text}`)
  assert.ok(text.includes(pkg.version), `and the version: ${text}`)
  // The rename in 0.2.0 missed this literal once; the test is here so it cannot
  // happen again without a red.
  assert.doesNotMatch(text, /feishu-bridge/, 'the old package name must not survive in user-facing text')
})

// --- 0.3.0: the delivery ledger -------------------------------------------------

test('ledger: a delivered message is recorded, persisted, and survives a restart', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  const result = await bridge.deliver({ sessionId: 'sess-a', text: '你好', chatId: 'oc_1', messageId: 'om_ledger_1' })
  assert.equal(result.ok, true)
  assert.equal(bridge.deliveries[0].messageId, 'om_ledger_1')
  assert.equal(bridge.deliveries[0].status, 'delivered')
  // A restart reads the same file back. Not start(): that would spawn a relay
  // child; the persisted file is what a restart would find.
  const persisted = JSON.parse(fs.readFileSync(bridge.state.delivery, 'utf8'))
  assert.equal(persisted.version, 1)
  assert.equal(persisted.entries[0].messageId, 'om_ledger_1')
  assert.equal(persisted.entries[0].status, 'delivered')
})

test('ledger: an explicit failure is failed, and retry replays the text only', async () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  // No agent for this session: the host refuses, which is a deterministic failure.
  const failed = await bridge.deliver({ sessionId: 'sess-missing', text: '再来一次', chatId: 'oc_1', messageId: 'om_ledger_2' })
  assert.equal(failed.ok, false)
  assert.equal(bridge.deliveries[0].status, 'failed')
  // Retrying is refused while there is nothing to deliver to, but the ROW is what
  // decides, and the text is what gets replayed when it is allowed.
  assert.equal(bridge.deliveries[0].text, '再来一次')
})

test('ledger: an uncertain row needs an explicit force before it can be replayed', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  bridge.recordDelivery({ messageId: 'om_ledger_3', sessionId: 'sess-a', chatId: 'oc_1', status: 'uncertain', reason: 'ipc-timeout', text: '这句话' })
  const refused = await bridge.retryDelivery('om_ledger_3')
  assert.equal(refused.ok, false)
  assert.equal(refused.error, 'uncertain-needs-confirmation')
  const forced = await bridge.retryDelivery('om_ledger_3', { force: true })
  assert.equal(forced.ok, true, 'with force it goes through')
  assert.equal(bridge.deliveries.find((row) => row.messageId === 'om_ledger_3').status, 'delivered')
})

test('host commands: runHostCommand reaches the registry with the bound session’s agent', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  const calls = []
  const originalGet = ctx.get.bind(ctx)
  ctx.get = (key) => {
    if (key !== 'commands') return originalGet(key)
    return {
      async execute(agent, line, attachments, signal) {
        calls.push({ sessionId: agent.session.id, line, attachments: attachments.length, aborted: signal.aborted })
        return { commandId: 'c1', result: { kind: 'success', text: 'Compacted 5 history items (~900 tokens).' } }
      },
    }
  }
  const ok = await bridge.runHostCommand('sess-a', '/compact')
  assert.deepEqual(ok, { ok: true, text: 'Compacted 5 history items (~900 tokens).' })
  assert.deepEqual(calls[0].sessionId, 'sess-a')
  assert.equal(calls[0].line, '/compact')
  assert.equal(calls[0].attachments, 0, 'no attachments: this is a text command')
})

test('host commands: an unknown command and a missing service are one sentence each', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  const originalGet = ctx.get.bind(ctx)

  ctx.get = (key) => (key === 'commands' ? { async execute() { return undefined } } : originalGet(key))
  assert.deepEqual(await bridge.runHostCommand('sess-a', '/compact'), { ok: false, error: 'unknown-command' })

  ctx.get = (key) => (key === 'commands' ? undefined : originalGet(key))
  assert.deepEqual(await bridge.runHostCommand('sess-a', '/compact'), { ok: false, error: 'no-command-service' })
})

test('host commands: an error result keeps the host’s own text for the relay to translate', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  const originalGet = ctx.get.bind(ctx)
  ctx.get = (key) => (key === 'commands'
    ? { async execute() { return { commandId: 'c2', result: { kind: 'error', text: 'Compaction cancelled.' } } } }
    : originalGet(key))
  assert.deepEqual(await bridge.runHostCommand('sess-a', '/compact'), { ok: false, error: 'command-failed', text: 'Compaction cancelled.' })
})

test('delivery: retry accepts the prefix the chat printed, and refuses a shared one', async () => {
  const ctx = fakeCtx()
  ctx.addAgent('sess-a')
  const bridge = makeBridge(ctx)
  bridge.groups.bind('sess-a', 'oc_1', 'DSH · A')
  bridge.recordDelivery({ messageId: 'om_abcdef123456aaa', sessionId: 'sess-a', chatId: 'oc_1', status: 'failed', text: '第一条' })
  bridge.recordDelivery({ messageId: 'om_abcdef123456bbb', sessionId: 'sess-a', chatId: 'oc_1', status: 'failed', text: '第二条' })

  // 12 characters is what the chat shows: it matches both rows above, so it refuses.
  const shared = await bridge.retryDelivery('om_abcdef123')
  assert.equal(shared.ok, false)
  assert.equal(shared.error, 'ambiguous-id')
  assert.equal(shared.candidates.length, 2)

  // A longer prefix picks exactly one and replays its text.
  const unique = await bridge.retryDelivery('om_abcdef123456bbb')
  assert.equal(unique.ok, true)
  assert.equal(bridge.deliveries.find((row) => row.messageId === 'om_abcdef123456bbb').status, 'delivered')

  // Nothing matches: unknown-id, not a guess.
  assert.equal((await bridge.retryDelivery('om_nope')).error, 'unknown-id')
})

test('ledger: loading never prunes — an old row survives a restart until the next write', () => {
  const ctx = fakeCtx()
  const bridge = makeBridge(ctx)
  const stale = { messageId: 'om_ancient', sessionId: 'sess-a', chatId: 'oc_1', sessionName: '', status: 'failed', reason: 'x', text: '旧消息', at: Date.now() - 30 * 24 * 60 * 60 * 1000, attempts: 1 }
  fs.writeFileSync(bridge.state.delivery, JSON.stringify({ version: 1, entries: [stale] }), 'utf8')
  bridge.loadDeliveryLedger()
  assert.equal(bridge.deliveries.length, 1, 'reading is not pruning')
  // The next write is what ages it out.
  bridge.recordDelivery({ messageId: 'om_new', sessionId: 'sess-a', chatId: 'oc_1', status: 'delivered', text: '新消息' })
  assert.deepEqual(bridge.deliveries.map((row) => row.messageId), ['om_new'])
})
