// The sidebar indicator: a GET-only authenticated route on the Host, and a badge
// on the sidebar row of every session a Feishu chat can reach.
//
// Two halves, one file: the Host half decides what the answer IS and who may read
// it, the browser half decides what to draw and how often to ask. Both are tested
// here because the interesting failures are at the seam — a payload that lights the
// wrong row, or a poll that blanks every badge on one failed request.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.FEISHU_BRIDGE_STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-indicator-'))

const { __test } = await import('../index.js')
const { Bridge, INDICATOR_PATH } = __test

// ------------------------------------------------------------------ host half

/** A Host ctx with only what the indicator touches. */
function hostCtx({ webServer, connection } = {}) {
  return {
    get(key) {
      if (key === 'webServer') return webServer
      if (key === 'connection') return connection
      return undefined
    },
  }
}

function makeBridge(ctx) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-indicator-case-'))
  process.env.FEISHU_BRIDGE_STATE = root
  const bridge = new Bridge(ctx, { app_id: 'cli_test', app_secret: 'x', allowed_open_ids: ['ou_owner'] }, path.join(root, 'config.json'))
  bridge.groups.load()
  return bridge
}

test('indicator: only live bindings are reachable from a chat', () => {
  const bridge = makeBridge(hostCtx())
  bridge.groups.bind('sess-old', 'oc_1', 'A')
  bridge.groups.bind('sess-new', 'oc_2', 'B')
  bridge.groups.bind('sess-dead', 'oc_3', 'C')
  bridge.groups.setState('sess-dead', 'dead')
  bridge.groups.setName('sess-old', 'A')

  const payload = bridge.indicatorPayload()
  assert.equal(payload.v, 1)
  assert.deepEqual(payload.boundSessionIds, ['sess-old', 'sess-new'], 'a dead chat is not reachable, and the rest keep table order')
  assert.equal(payload.activeSessionId, 'sess-new', 'the newest binding is the active one, even across a same-millisecond tie')
  assert.equal(typeof payload.at, 'number')
})

test('indicator: an empty table is an empty answer, not an error', () => {
  const bridge = makeBridge(hostCtx())
  assert.deepEqual(bridge.indicatorPayload().boundSessionIds, [])
  assert.equal(bridge.indicatorPayload().activeSessionId, '')
})

test('indicator: the route refuses an unauthenticated caller and says nothing when it refuses', async () => {
  const bridge = makeBridge(hostCtx({ connection: { requestRejection: () => 403 } }))
  bridge.groups.bind('sess-a', 'oc_1', 'A')
  const response = await bridge.indicatorResource()(new Request(`http://127.0.0.1:1${INDICATOR_PATH}`))
  assert.equal(response.status, 403)
  assert.equal(await response.text(), '', 'a refusal carries no body: the status is the whole answer')
  assert.equal(response.headers.get('cache-control'), 'no-store')
})

test('indicator: a 401 is passed through, and a throwing check fails closed', async () => {
  const unauthorised = makeBridge(hostCtx({ connection: { requestRejection: () => 401 } }))
  assert.equal((await unauthorised.indicatorResource()(new Request('http://x/y'))).status, 401)

  const broken = makeBridge(hostCtx({ connection: { requestRejection: () => { throw new Error('boom') } } }))
  assert.equal((await broken.indicatorResource()(new Request('http://x/y'))).status, 403)

  // No Connection service at all: no verdict, so no session ids either.
  const headless = makeBridge(hostCtx())
  assert.equal((await headless.indicatorResource()(new Request('http://x/y'))).status, 403)
})

test('indicator: an authenticated caller gets the binding table, uncached', async () => {
  const seen = []
  const bridge = makeBridge(hostCtx({ connection: { requestRejection: (request) => { seen.push(request); return undefined } } }))
  bridge.groups.bind('sess-a', 'oc_1', 'A')
  const response = await bridge.indicatorResource()(new Request(`http://127.0.0.1:1${INDICATOR_PATH}`, { headers: { cookie: 'x' } }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  const body = await response.json()
  assert.deepEqual(body.boundSessionIds, ['sess-a'])
  // The route asks Connection with the request's own headers, never with a guess.
  assert.deepEqual(Object.keys(seen[0]), ['headers'])
  assert.equal(seen[0].headers.get('cookie'), 'x')
})

test('indicator: the route is registered once, on the exact path, and disposed', () => {
  const registrations = []
  let disposed = 0
  const bridge = makeBridge(hostCtx({
    webServer: { register: (route) => { registrations.push(route); return () => { disposed += 1 } } },
  }))
  const dispose = bridge.registerIndicatorRoute()
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].kind, 'exact')
  assert.equal(registrations[0].path, INDICATOR_PATH)
  assert.equal(typeof registrations[0].resource, 'function')
  dispose()
  assert.equal(disposed, 1)
})

test('indicator: a deployment with no web carrier keeps its bridge, it just loses the badge', () => {
  const bridge = makeBridge(hostCtx())
  assert.equal(bridge.registerIndicatorRoute(), undefined, 'no service, no route, no throw')
})

test('indicator: a duplicate registration is reported, not thrown into the plugin', () => {
  const bridge = makeBridge(hostCtx({
    webServer: { register: () => { throw new Error('route already registered: exact /dsh-feishu/bound') } },
  }))
  assert.equal(bridge.registerIndicatorRoute(), undefined)
})

// ---------------------------------------------------------------- client half

/**
 * Load `client.js` the way the page does: through the module loader, with a stub
 * `require` standing in for the browser module table.
 *
 * Each call imports a fresh module instance (a cache-busting query), so one test's
 * published snapshot cannot leak into the next one.
 */
let clientImports = 0
async function loadClient() {
  let entry
  globalThis.window = { __ModuleLoader__: { load: (value) => { entry = value } } }
  clientImports += 1
  await import(`../client.js?case=${clientImports}`)
  assert.ok(entry !== undefined, 'client.js registers itself with the module loader')
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  const client = entry.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  return { entry, client, React }
}

/** A clock whose timers only fire when a test says so. */
function fakeClock() {
  const timers = []
  return {
    timers,
    setTimeout: (fn, ms) => {
      const entry = { fn, ms, cleared: false }
      timers.push(entry)
      return entry
    },
    clearTimeout: (entry) => { if (entry !== undefined) entry.cleared = true },
  }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

test('indicator: the payload is read defensively, so a bad answer lights nothing', async () => {
  const { client, entry } = await loadClient()
  assert.equal(entry.id, 'dsh-feishu', 'the loader id is the package name')
  const { snapshotFromPayload } = client.__test
  assert.deepEqual(snapshotFromPayload({ boundSessionIds: ['a', '', 3, 'b'], activeSessionId: 'a' }).ids, ['a', 'b'])
  for (const bad of [undefined, null, 'nope', 42, {}, { boundSessionIds: 'sess-a' }, { boundSessionIds: {} }]) {
    assert.deepEqual(snapshotFromPayload(bad).ids, [], `payload ${JSON.stringify(bad)} must not bind anything`)
  }
})

test('indicator: rows re-render only when the set of ids actually changes', async () => {
  const { client } = await loadClient()
  const { publish, subscribe, getSnapshot } = client.__test
  let woke = 0
  const stop = subscribe(() => { woke += 1 })
  const first = client.__test.snapshotFromPayload({ boundSessionIds: ['a', 'b'] })
  publish(first)
  publish(client.__test.snapshotFromPayload({ boundSessionIds: ['a', 'b'], at: 999 }))
  assert.equal(woke, 1, 'a poll with the same ids is not a state change')
  publish(client.__test.snapshotFromPayload({ boundSessionIds: ['a'] }))
  assert.equal(woke, 2)
  assert.deepEqual(getSnapshot().ids, ['a'])
  stop()
  publish(client.__test.snapshotFromPayload({ boundSessionIds: [] }))
  assert.equal(woke, 2, 'an unmounted row hears nothing')
})

test('indicator: the badge is drawn only for a bound session, and it is not clickable', async () => {
  const { client } = await loadClient()
  const { FeishuBadge, publish, snapshotFromPayload } = client.__test
  const blank = FeishuBadge({ sessionId: 'sess-a' })
  assert.equal(blank, null, 'nothing is drawn before the first answer arrives')

  publish(snapshotFromPayload({ boundSessionIds: ['sess-a'] }))
  assert.equal(FeishuBadge({ sessionId: 'sess-b' }), null, 'an unbound row stays clean')
  assert.equal(FeishuBadge({ sessionId: undefined }), null, 'a blank session has no id and no seat')

  const badge = FeishuBadge({ sessionId: 'sess-a' })
  assert.equal(badge.type, 'span')
  assert.equal(badge.children[0], 'IM')
  assert.equal(badge.props['data-dsh-feishu-bound'], 'on')
  assert.equal(badge.props.style.pointerEvents, 'none', 'the seat is for non-interactive icons')
  assert.match(badge.props.title, /飞书/)
})

test('indicator: the poll asks the host route, and a repeat answer costs no render', async () => {
  const { client } = await loadClient()
  const clock = fakeClock()
  const asked = []
  const bodies = [
    { ok: true, status: 200, json: async () => ({ v: 1, boundSessionIds: ['sess-a'], activeSessionId: 'sess-a' }) },
    { ok: true, status: 200, json: async () => ({ v: 1, boundSessionIds: ['sess-a'], activeSessionId: 'sess-a' }) },
  ]
  const env = {
    fetch: async (url, options) => { asked.push({ url, options }); return bodies.shift() },
    document: { hidden: false, addEventListener: () => {}, removeEventListener: () => {} },
    ...clock,
  }
  const stop = client.__test.startPolling(env)
  await settle()
  assert.equal(asked.length, 1)
  assert.equal(asked[0].url, client.__test.ENDPOINT)
  assert.equal(asked[0].options.cache, 'no-store')
  assert.equal(asked[0].options.credentials, 'same-origin')
  assert.deepEqual(client.__test.getSnapshot().ids, ['sess-a'])
  assert.equal(clock.timers.at(-1).ms, client.__test.POLL_MS, 'the next poll is one normal interval away')

  // Fire the scheduled poll by hand and check the second identical answer.
  clock.timers.at(-1).fn()
  await settle()
  assert.equal(asked.length, 2)
  stop()
  assert.equal(clock.timers.at(-1).cleared, true, 'disposal clears the pending timer')
})

test('indicator: a failed poll keeps the last answer and backs off', async () => {
  const { client } = await loadClient()
  const clock = fakeClock()
  let calls = 0
  const env = {
    fetch: async () => {
      calls += 1
      if (calls === 1) return { ok: true, status: 200, json: async () => ({ v: 1, boundSessionIds: ['sess-a'] }) }
      throw new Error('offline')
    },
    document: { hidden: false, addEventListener: () => {}, removeEventListener: () => {} },
    ...clock,
  }
  const stop = client.__test.startPolling(env)
  await settle()
  assert.deepEqual(client.__test.getSnapshot().ids, ['sess-a'])

  clock.timers.at(-1).fn()
  await settle()
  assert.deepEqual(client.__test.getSnapshot().ids, ['sess-a'], 'a dropped poll does not blank the badge')
  assert.equal(clock.timers.at(-1).ms, client.__test.POLL_MS * 2, 'and the next attempt waits longer')
  stop()
  assert.equal(clock.timers.at(-1).cleared, true)
})

test('indicator: a hidden tab probes once a minute instead of every five seconds', async () => {
  const { client } = await loadClient()
  const clock = fakeClock()
  let asked = 0
  const env = {
    fetch: async () => { asked += 1; return { ok: true, status: 200, json: async () => ({ v: 1, boundSessionIds: [] }) } },
    document: { hidden: true, addEventListener: () => {}, removeEventListener: () => {} },
    ...clock,
  }
  const stop = client.__test.startPolling(env)
  await settle()
  assert.equal(asked, 0, 'nothing is asked while the page is hidden')
  assert.equal(clock.timers.at(-1).ms, client.__test.HIDDEN_POLL_MS)
  stop()
})

test('indicator: apply registers one seat in the row-trailing list, and survives a page without it', async () => {
  const { client } = await loadClient()
  const effects = []
  const registered = []
  const injected = []
  const ctx = {
    effect: (fn, label) => { effects.push({ fn, label }) },
    slots: {
      inject: (name, run) => { injected.push(name); run() },
      register: (options, component) => { registered.push({ options, component }) },
    },
  }
  client.apply(ctx)
  // 0.4.1 adds a second seat: the question panel in the composer dock. The badge
  // is still exactly one registration in the row-trailing list.
  assert.deepEqual(injected, ['sidebar.session.row.trailing', 'conversation.composer.dock'])
  assert.equal(registered.length, 2)
  const badge = registered.find((item) => item.options.name === 'sidebar.session.row.trailing')
  assert.equal(badge.options.id, 'dsh-feishu-bound')
  assert.equal(typeof badge.options.order, 'number')
  assert.equal(badge.component, client.__test.FeishuBadge)
  const dock = registered.find((item) => item.options.name === 'conversation.composer.dock')
  assert.equal(dock.options.id, 'dsh-feishu-question')
  assert.equal(dock.component, client.__test.QuestionDock)
  // The polls and the panel styles live in effects, so disposal is the framework's
  // job, not a stray timer or a <style> left in <head>. Start each one, then stop
  // it: a started poll that is never disposed keeps the test process alive.
  assert.equal(effects.length, 2)
  for (const effect of effects) {
    const dispose = effect.fn()
    assert.equal(typeof dispose, 'function', `${String(effect.label)} must return a disposer`)
    dispose()
  }

  // A page without the slot registry: warn once, register nothing, throw nothing.
  const originalWarn = console.warn
  const warnings = []
  console.warn = (message) => warnings.push(String(message))
  try {
    client.apply({ effect: () => {}, slots: undefined })
  } finally {
    console.warn = originalWarn
  }
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /dsh-feishu/)
})
