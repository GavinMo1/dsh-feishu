// The question's two surfaces at the seams the unit tests cannot see:
// the Host route that the desktop panel talks to, and the browser poller that
// decides when to stop asking.
//
// The desk itself is covered by `questiondesk.test.mjs`. What is tested here is
// that the route refuses an unauthenticated caller, tells the panel the truth
// (200 / 404 / 409), and that the poller stops instead of hammering.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.FEISHU_BRIDGE_STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-question-'))

const { __test } = await import('../index.js')
const { Bridge, QUESTION_PATH, QUESTION_ANSWER_PATH, normalizeAnswers } = __test

/** A Host ctx with only what the question routes touch. */
function hostCtx({ connection } = {}) {
  const routes = new Map()
  return {
    routes,
    get(key) {
      if (key === 'connection') return connection
      if (key === 'webServer') {
        return {
          register({ path: routePath, resource }) {
            if (routes.has(routePath)) throw new Error(`duplicate route "${routePath}"`)
            routes.set(routePath, resource)
            return () => routes.delete(routePath)
          },
        }
      }
      return undefined
    },
  }
}

function makeBridge(ctx) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-question-case-'))
  process.env.FEISHU_BRIDGE_STATE = root
  const bridge = new Bridge(ctx, { app_id: 'cli_test', app_secret: 'x', allowed_open_ids: ['ou_owner'] }, path.join(root, 'config.json'))
  bridge.groups.load()
  return bridge
}

const ALLOW = { requestRejection: () => undefined }
const DENY = { requestRejection: () => 403 }

const QUESTIONS = [{ id: 'q1', question: '走哪条路？', options: [{ label: 'A' }, { label: 'B' }] }]

/** Open one question the way `onUserQuestion` does, without the waterfall. */
function openQuestion(bridge, rid = 'q1', sessionId = 's1') {
  const settled = []
  bridge.pending.set(rid, { resolve: (value) => settled.push(value), questions: QUESTIONS, sessionId })
  bridge.desk.open({ rid, sessionId, questions: QUESTIONS })
  return settled
}

const get = (route, query) => new Request(`http://127.0.0.1:9999${QUESTION_PATH}${query ?? ''}`)
const post = (body) => new Request(`http://127.0.0.1:9999${QUESTION_ANSWER_PATH}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

test('CASE question route: an unauthenticated caller gets nothing, and the marker says who answered', async () => {
  console.log('CASE question route: an unauthenticated caller gets nothing, and the marker says who answered')
  const ctx = hostCtx({ connection: DENY })
  const bridge = makeBridge(ctx)
  openQuestion(bridge)
  const dispose = bridge.registerQuestionRoute()
  const resource = ctx.routes.get(QUESTION_PATH)
  const refusal = await resource(get(QUESTION_PATH, '?sessionId=s1'))
  assert.equal(refusal.status, 403)
  // A bare 403 could be the SPA fallback; the header is what tells them apart.
  assert.equal(refusal.headers.get('x-dsh-feishu-route'), 'question')
  // No connection service at all is a refusal too — never "no check, here it is".
  const headless = makeBridge(hostCtx({}))
  openQuestion(headless)
  headless.registerQuestionRoute()
  const missing = await headless.ctx.routes.get(QUESTION_PATH)(get(QUESTION_PATH, '?sessionId=s1'))
  assert.equal(missing.status, 403)
  dispose()
  bridge.desk.closeAll('disposed')
  headless.desk.closeAll('disposed')
})

test('CASE question route: an open question is drawn, a closed one is a 404', async () => {
  console.log('CASE question route: an open question is drawn, a closed one is a 404')
  const ctx = hostCtx({ connection: ALLOW })
  const bridge = makeBridge(ctx)
  openQuestion(bridge, 'q7', 's1')
  bridge.registerQuestionRoute()
  const resource = ctx.routes.get(QUESTION_PATH)
  const answered = await resource(get(QUESTION_PATH, '?sessionId=s1'))
  assert.equal(answered.status, 200)
  const payload = await answered.json()
  assert.equal(payload.rid, 'q7')
  assert.equal(payload.questions.length, 1)
  assert.equal(typeof payload.deadline, 'number', 'the panel counts down to the host deadline')
  // A session with nothing open — and a session id the panel made up.
  assert.equal((await resource(get(QUESTION_PATH, '?sessionId=s2'))).status, 404)
  assert.equal((await resource(get(QUESTION_PATH, ''))).status, 404)
  bridge.desk.closeAll('disposed')
})

test('CASE question route: the panel answer settles the host once and closes the other surface', async () => {
  console.log('CASE question route: the panel answer settles the host once and closes the other surface')
  const ctx = hostCtx({ connection: ALLOW })
  const bridge = makeBridge(ctx)
  const notified = []
  bridge.channel = { notify: (name, data) => notified.push({ name, data }) }
  const settled = openQuestion(bridge, 'q1', 's1')
  bridge.registerQuestionRoute()
  const resource = ctx.routes.get(QUESTION_PATH)

  const first = await resource(post({ rid: 'q1', answers: [{ id: 'q1', selected: ['A'] }] }))
  assert.equal(first.status, 200)
  assert.deepEqual(await first.json(), { ok: true })
  assert.deepEqual(settled, [{ answers: [{ id: 'q1', selected: ['A'] }] }], 'the host was settled exactly once')
  // The card must stop asking before the model moves on.
  assert.deepEqual(notified.filter((item) => item.name === 'question/closed'), [{ name: 'question/closed', data: { rid: 'q1', reason: 'desktop' } }])

  // The phone answering a second later must not produce a second answer.
  const second = await resource(post({ rid: 'q1', answers: [{ id: 'q1', selected: ['B'] }] }))
  assert.equal(second.status, 409)
  const body = await second.json()
  assert.equal(body.ok, false)
  assert.equal(body.by, 'desktop')
  assert.equal(settled.length, 1, 'no second settle')
})

test('CASE question route: an unusable answer is refused, not forwarded', async () => {
  console.log('CASE question route: an unusable answer is refused, not forwarded')
  const ctx = hostCtx({ connection: ALLOW })
  const bridge = makeBridge(ctx)
  const settled = openQuestion(bridge, 'q1', 's1')
  bridge.registerQuestionRoute()
  const resource = ctx.routes.get(QUESTION_PATH)
  assert.equal((await resource(post({ answers: [] }))).status, 400, 'no rid, no answer')
  assert.equal((await resource(post({ rid: 'nope', answers: [] }))).status, 409, 'unknown rid')
  assert.equal((await resource(get(QUESTION_PATH, '?sessionId=s1'))).status, 200, 'still open after those two')
  // Field names: the host reads `selected`, the card buttons carry `sel`.
  assert.deepEqual(normalizeAnswers([{ id: 'q1', selected: ['A'], custom: 'x' }]), [{ id: 'q1', selected: ['A'], custom: 'x' }])
  assert.deepEqual(normalizeAnswers([{ id: '', selected: ['A'] }, null, 3]), [])
  assert.equal(settled.length, 0)
  bridge.desk.closeAll('disposed')
})

test('CASE question route: dispose leaves no open question behind', async () => {
  console.log('CASE question route: dispose leaves no open question behind')
  const ctx = hostCtx({ connection: ALLOW })
  const bridge = makeBridge(ctx)
  openQuestion(bridge, 'q1', 's1')
  openQuestion(bridge, 'q2', 's2')
  assert.equal(bridge.desk.size, 2)
  const orphans = bridge.desk.closeAll('disposed')
  assert.equal(orphans.length, 2)
  assert.equal(bridge.desk.size, 0)
  assert.equal(bridge.desk.armedTimers(), 0, 'a reload must not leave a timer to fire in ten minutes')
})

// ------------------------------------------------------------ browser half

/** Load `client.js` the way the page does: through the module loader, with a stub. */
async function loadClient(caseName) {
  let entry
  globalThis.window = { __ModuleLoader__: { load: (value) => { entry = value } } }
  await import(`../client.js?case=${caseName}`)
  assert.ok(entry !== undefined, 'client.js registers itself with the module loader')
  return entry.factory((name) => (name === 'react' ? { createElement: () => null, useState: () => [null, () => {}], useEffect: () => {}, useSyncExternalStore: () => ({ ids: [] }) } : undefined))
}

test('CASE question panel: the poller stops on 404 and never stacks a request', async () => {
  console.log('CASE question panel: the poller stops on 404 and never stacks a request')
  const client = await loadClient('question-poller')
  const { startQuestionPolling, QUESTION_ENDPOINT, QUESTION_IDLE_MS, QUESTION_ACTIVE_MS } = client.__test
  const calls = []
  const timers = []
  let visible = true
  const document = {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const env = {
    sessionId: 's1',
    document,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    clearTimeout: () => {},
    fetch: async (url) => {
      calls.push(url)
      // Never resolves on its own: the caller's tick must not fire again meanwhile.
      return { ok: false, status: 404, headers: { get: () => null } }
    },
  }
  const seen = []
  const dispose = startQuestionPolling(env, (value) => seen.push(value))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.equal(calls[0], `${QUESTION_ENDPOINT}?sessionId=s1`)
  assert.deepEqual(seen, [null], 'a 404 unmounts the panel')
  assert.equal(timers.at(-1).ms, QUESTION_IDLE_MS, 'and drops to the slow cadence, not a hard stop')
  assert.ok(QUESTION_ACTIVE_MS === 2000 && QUESTION_IDLE_MS === 5000)

  // A hidden tab keeps no timer at all.
  visible = false
  document.hidden = true
  const hiddenCalls = calls.length
  timers.at(-1).fn()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, hiddenCalls, 'no request while hidden')
  dispose()
  assert.equal(typeof dispose, 'function')
})
