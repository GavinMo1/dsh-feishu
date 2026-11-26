// The question's two surfaces at the seams the unit tests cannot see.
//
// The shape changed in 0.4.3 and the reasons are worth keeping:
//  * the desktop no longer draws the question. It shows ONE bar ("飞书上有个提问等你
//    答") and its single action is to give the question back to the host, whose own
//    dialog draws the real thing. So there is no answer route at all — which also
//    deletes the class of bug where a POST could not reach a GET-only resource route;
//  * the bar holds no state beyond "what the last poll returned". A 404 (or a
//    successful handback) unmounts it. Nothing is cached, so nothing can go stale.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.FEISHU_BRIDGE_STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-question-'))

const { __test } = await import('../index.js')
const { Bridge, QUESTION_PATH, QUESTION_HANDBACK_PATH, QUESTION_TIMEOUT_MS } = __test

/** A Host ctx with only what the question routes touch. */
function hostCtx({ connection } = {}) {
  const routes = new Map()
  return {
    routes,
    get(key) {
      if (key === 'connection') return connection
      if (key === 'webServer') {
        return {
          register(route) {
            if (routes.has(route.path)) throw new Error(`duplicate route "${route.path}"`)
            routes.set(route.path, route)
            return () => routes.delete(route.path)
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

const get = (query) => new Request(`http://127.0.0.1:9999${QUESTION_PATH}${query ?? ''}`)

/** A `handler` route takes the raw Node objects, so the test builds them. */
function fakeReq({ method = 'POST', headers = { host: '127.0.0.1:9999' }, body } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    method,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

function fakeRes() {
  const record = { status: 0, headers: {}, body: '' }
  return {
    record,
    writeHead(status, headers) { record.status = status; record.headers = headers },
    end(text) { record.body = text === undefined ? '' : String(text) },
  }
}

const handback = async (bridge, body) => {
  const res = fakeRes()
  await bridge.questionHandbackHandler()(fakeReq({ body }), res)
  return { status: res.record.status, headers: res.record.headers, body: res.record.body === '' ? undefined : JSON.parse(res.record.body) }
}

test('CASE question route: the bar reads, and its one action is a handler route', async () => {
  console.log('CASE question route: the bar reads, and its one action is a handler route')
  const ctx = hostCtx({ connection: ALLOW })
  const bridge = makeBridge(ctx)
  bridge.registerQuestionRoute()
  const read = ctx.routes.get(QUESTION_PATH)
  const act = ctx.routes.get(QUESTION_HANDBACK_PATH)
  assert.equal(typeof read.resource, 'function', 'the read side is a resource')
  assert.equal(read.handler, undefined)
  // `WebResourceRoute.resource` answers HTTP GET and HEAD only. The action therefore
  // cannot live there: a POST to a resource route never reaches the plugin, and that
  // is the bug that made the old panel look dead on a real machine.
  assert.equal(typeof act.handler, 'function', 'the action must be a handler route')
  assert.equal(act.resource, undefined)
  const refusal = await read.resource(new Request(`http://127.0.0.1:9999${QUESTION_PATH}`, { method: 'POST', body: '{}' }))
  assert.equal(refusal.status, 405, 'and the read route says so instead of pretending to accept a write')
  bridge.desk.closeAll('disposed')
})

test('CASE question route: the client and the host agree on the handback path', async () => {
  console.log('CASE question route: the client and the host agree on the handback path')
  // Nothing compared the URL the browser builds with the path the host registered, so
  // a mismatch could only show up on a real device. It is a string equality now.
  const entry = await loadClient('path-agreement')
  const client = entry.factory(fakeReact)
  assert.equal(`${client.__test.QUESTION_ENDPOINT}/handback`, QUESTION_HANDBACK_PATH)
})

test('CASE question route: an unauthenticated caller gets nothing, and the marker says who answered', async () => {
  console.log('CASE question route: an unauthenticated caller gets nothing, and the marker says who answered')
  const ctx = hostCtx({ connection: DENY })
  const bridge = makeBridge(ctx)
  const settled = openQuestion(bridge)
  bridge.registerQuestionRoute()
  const refusal = await ctx.routes.get(QUESTION_PATH).resource(get('?sessionId=s1'))
  assert.equal(refusal.status, 403)
  assert.equal(refusal.headers.get('x-dsh-feishu-route'), 'question')
  const act = await handback(bridge, { rid: 'q1' })
  assert.equal(act.status, 403, 'the action fails closed too')
  assert.equal(act.headers['x-dsh-feishu-route'], 'question')
  assert.equal(settled.length, 0, 'and nothing was settled')
  bridge.desk.closeAll('disposed')
})

test('CASE question route: the bar sees only what it needs, and nothing when nothing is open', async () => {
  console.log('CASE question route: the bar sees only what it needs, and nothing when nothing is open')
  const ctx = hostCtx({ connection: ALLOW })
  const bridge = makeBridge(ctx)
  openQuestion(bridge, 'q7', 's1')
  bridge.registerQuestionRoute()
  const read = ctx.routes.get(QUESTION_PATH).resource
  const response = await read(get('?sessionId=s1'))
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.rid, 'q7')
  assert.equal(payload.count, 1)
  assert.equal(typeof payload.deadline, 'number')
  // The bar draws no question text, so the route returns none: fewer fields means
  // fewer things that can disagree with the desk.
  assert.equal(payload.questions, undefined)
  assert.equal((await read(get('?sessionId=s2'))).status, 404)
  assert.equal((await read(get(''))).status, 404)
  bridge.desk.closeAll('disposed')
})

test('CASE question route: handing back settles the host once, greys the card, and unmounts the bar', async () => {
  console.log('CASE question route: handing back settles the host once, greys the card, and unmounts the bar')
  const ctx = hostCtx({ connection: ALLOW })
  const bridge = makeBridge(ctx)
  const notified = []
  bridge.channel = { notify: (name, data) => notified.push({ name, data }) }
  const settled = openQuestion(bridge, 'q1', 's1')
  bridge.registerQuestionRoute()

  const first = await handback(bridge, { rid: 'q1' })
  assert.equal(first.status, 200)
  assert.deepEqual(first.body, { ok: true, rid: 'q1' })
  assert.equal(settled.length, 1, 'the waterfall is settled once')
  assert.deepEqual(settled[0], { questionHandedBack: true }, 'and the caller knows to return next()')
  // The card is told immediately, before the host's dialog appears: a phone user must
  // not think the question was lost.
  assert.deepEqual(notified.filter((item) => item.name === 'question/closed'), [{ name: 'question/closed', data: { rid: 'q1', reason: 'handed-back' } }])
  // The bar's next poll sees nothing open, which is what unmounts it.
  assert.equal((await ctx.routes.get(QUESTION_PATH).resource(get('?sessionId=s1'))).status, 404)

  // Pressing it twice (or the timeout firing after a click) must not settle twice.
  const second = await handback(bridge, { rid: 'q1' })
  assert.equal(second.status, 409)
  assert.equal(settled.length, 1)
})

test('CASE question route: an empty handback is refused, not forwarded', async () => {
  console.log('CASE question route: an empty handback is refused, not forwarded')
  const ctx = hostCtx({ connection: ALLOW })
  const bridge = makeBridge(ctx)
  const settled = openQuestion(bridge, 'q1', 's1')
  bridge.registerQuestionRoute()
  assert.equal((await handback(bridge, {})).status, 400, 'no rid, no action')
  assert.equal((await handback(bridge, { rid: 'nope' })).status, 409, 'unknown rid')
  assert.equal((await ctx.routes.get(QUESTION_PATH).resource(get('?sessionId=s1'))).status, 200, 'still open after those two')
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
  assert.equal(bridge.desk.closeAll('disposed').length, 2)
  assert.equal(bridge.desk.size, 0)
  assert.equal(bridge.desk.armedTimers(), 0, 'a reload must not leave a timer to fire in twenty-eight minutes')
})

test('CASE question route: the wait is 28 minutes, defined once', async () => {
  console.log('CASE question route: the wait is 28 minutes, defined once')
  // Same figure cc-feishu settled on. Once the answer can always be handed back to
  // the host's dialog, a short wait only manufactures "nobody answered".
  assert.equal(QUESTION_TIMEOUT_MS, 28 * 60 * 1000)
})

// ------------------------------------------------------------ browser half

/** Load `client.js` the way the page does: through the module loader, with a stub. */
async function loadClient(caseName) {
  let entry
  globalThis.window = { __ModuleLoader__: { load: (value) => { entry = value } } }
  await import(`../client.js?case=${caseName}`)
  assert.ok(entry !== undefined, 'client.js registers itself with the module loader')
  return entry
}

const fakeReact = (name) => (name === 'react'
  ? { createElement: () => null, useState: () => [null, () => {}], useEffect: () => {}, useSyncExternalStore: () => ({ ids: [] }) }
  : undefined)

test('CASE question bar: the poller stops on 404 and never stacks a request', async () => {
  console.log('CASE question bar: the poller stops on 404 and never stacks a request')
  const entry = await loadClient('question-poller')
  const client = entry.factory(fakeReact)
  const { startQuestionPolling, QUESTION_ENDPOINT, QUESTION_IDLE_MS, QUESTION_ACTIVE_MS } = client.__test
  const calls = []
  const timers = []
  const document = { hidden: false, addEventListener: () => {}, removeEventListener: () => {} }
  const env = {
    sessionId: 's1',
    document,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    clearTimeout: () => {},
    fetch: async (url) => {
      calls.push(url)
      return { ok: false, status: 404, headers: { get: () => null } }
    },
  }
  const seen = []
  const dispose = startQuestionPolling(env, (value) => seen.push(value))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.equal(calls[0], `${QUESTION_ENDPOINT}?sessionId=s1`)
  assert.deepEqual(seen, [null], 'a 404 means "nothing to draw"')
  assert.equal(timers.at(-1).ms, QUESTION_IDLE_MS, 'and drops to the slow cadence, not a hard stop')
  assert.ok(QUESTION_ACTIVE_MS === 2000 && QUESTION_IDLE_MS === 5000)

  // A hidden tab keeps no timer at all.
  document.hidden = true
  const hiddenCalls = calls.length
  timers.at(-1).fn()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, hiddenCalls, 'no request while hidden')
  dispose()
})

test('CASE question bar: handing back reports success, already-closed and failure differently', async () => {
  console.log('CASE question bar: handing back reports success, already-closed and failure differently')
  const entry = await loadClient('handback-outcomes')
  const client = entry.factory(fakeReact)
  const { requestHandback, QUESTION_ENDPOINT } = client.__test
  const withStatus = (status) => ({
    fetch: async (url, init) => {
      assert.equal(url, `${QUESTION_ENDPOINT}/handback`)
      assert.equal(JSON.parse(init.body).rid, 'q1', 'the rid travels in the body, as the host route expects')
      return { ok: status >= 200 && status < 300, status }
    },
  })
  assert.deepEqual(await requestHandback(withStatus(200), 'q1'), { ok: true })
  // Already closed on the host: the same outcome from the bar's point of view.
  assert.deepEqual(await requestHandback(withStatus(409), 'q1'), { ok: true })
  // A real failure keeps the bar and says what happened; nothing is remembered.
  assert.match((await requestHandback(withStatus(500), 'q1')).note, /500/)
  const offline = { fetch: async () => { throw new Error('offline') } }
  assert.match((await requestHandback(offline, 'q1')).note, /再点一次/)
})

test('CASE question route: a handed-back question keeps its entry but disappears from the bar', async () => {
  console.log('CASE question route: a handed-back question keeps its entry but disappears from the bar')
  const ctx = hostCtx({ connection: ALLOW })
  const bridge = makeBridge(ctx)
  openQuestion(bridge, 'q1', 's1')
  bridge.registerQuestionRoute()
  assert.equal((await handback(bridge, { rid: 'q1' })).status, 200)
  // The entry is RETAINED: the question still exists and a late answer must be told
  // "handed back", not "unknown rid".
  const kept = bridge.desk.get('q1')
  assert.ok(kept !== undefined, 'the desk keeps a handed-back entry')
  assert.equal(kept.state, 'handed-back')
  // …but it is no longer waiting on the phone, so the bar must not be drawn. This is
  // the whole visibility rule, and the reason the bar came back after a desktop answer.
  assert.equal(bridge.desk.findForSession('s1'), undefined)
  assert.equal((await ctx.routes.get(QUESTION_PATH).resource(get('?sessionId=s1'))).status, 404)
  // A late answer from the phone is refused and named, not accepted.
  assert.deepEqual(bridge.desk.resolve('q1', [{ id: 'q1', selected: ['A'] }], 'feishu'), { ok: false, code: 'closed', by: 'handed-back' })
  // Disposing still cleans it up: nothing lingers forever.
  assert.equal(bridge.desk.closeAll('disposed').length, 1)
  assert.equal(bridge.desk.size, 0)
})

test('CASE question bar: the shipped client has no answer channel left', async () => {
  console.log('CASE question bar: the shipped client has no answer channel left')
  // A half-built channel is worse than none: it gets reconnected by the next refactor.
  // The bar only reads, and its one write is the handback action.
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /\/answer/, 'no answer route may appear anywhere in the client')
  assert.doesNotMatch(source, /submitAnswer|selected:|custom:/, 'and no answer payload either')
  assert.match(source, /QUESTION_ENDPOINT\}\/handback/, 'the only write is the handback action')
  // Every path named in a comment must exist in the host's route table.
  assert.match(source, /GET\s+\/feishu-bridge\/question\?sessionId/)
  assert.match(source, /POST\s+\/feishu-bridge\/question\/handback/)
})
