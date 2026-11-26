// The Host half of the bridge: the only part that holds `ctx`.
//
// Division of labour: this file speaks DSH (`ctx.agents`, `ctx.sessions`,
// `ctx.sessionController`, `session/event`, the two waterfalls) and never speaks
// Feishu; the child process speaks Feishu and never speaks DSH. They meet on
// NDJSON over stdio, so no token is ever minted, no port is opened and no DSH
// credential leaves the Host process.
//
// Two waterfall answerers live here, and both exist to stop a session hanging
// while the user is away from the keyboard:
//  * `user-questions/request` is claimed so the question reaches the phone. If
//    the child dies mid-answer the claim is handed back to the desktop GUI rather
//    than resolved, because a cancelled question is not a refusal;
//  * `approval/request` is answered `allowed-once` because this deployment runs
//    `danger-full-access`. That is a deadlock guard, not a permission policy: the
//    group gets a trace line for every one.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { Channel, PEER_DOWN } from './lib/channel.js'
import { files, migrateState } from './lib/paths.js'
import { GroupsStore, LIVE, CLOSED, DEAD } from './lib/groups.js'
import { CardModel } from './lib/cardmodel.js'
import { QuestionDesk, CLOSED_BY, QUESTION_TIMEOUT_MS } from './lib/questiondesk.js'
import { appendEntry, describeEntry, makeEntry, retryVerdict, toList, DELIVERED, FAILED, UNCERTAIN } from './lib/deliverylog.js'
import { ABSENT, CORRUPT, OK, RECOVERED, readState, writeState } from './lib/jsonstore.js'
import { buildAllowedRoots, buildDeniedRoots, checkSendable, denialMessage } from './lib/fileguard.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const name = 'dsh-feishu'
export const inject = ['agents', 'sessions', 'sessionController']

/** Exit codes the relay uses for conditions a restart cannot fix. */
const NON_RETRYABLE_EXITS = new Set([0, 2, 3])

/** How long an approval card waits before the silence is taken as "cancelled". */
const APPROVAL_TIMEOUT_MS = 120_000

/**
 * How long after the last Feishu message a question may still be answered there.
 *
 * Whoever spoke last is the one being asked. Ten minutes is the width of "still
 * sitting at the phone": past it, a question is very likely somebody standing at
 * the keyboard with a terminal they expect to answer in.
 */
const QUESTION_ORIGIN_WINDOW_MS = 10 * 60 * 1000

/** A cap on both in-memory origin maps, so a long-lived Host cannot grow them without bound. */
const ORIGIN_MEMORY_LIMIT = 64

/**
 * How long a `feishu` origin is protected from a `desktop` verdict.
 *
 * A delivery and the session events it causes are milliseconds apart (measured:
 * 2 ms between the delivered message and the `time-context` projection); a human
 * at the keyboard takes seconds. Inside this window a `desktop` classification is
 * an echo, not a person, and it must not cost the phone the next question.
 */
const ORIGIN_ECHO_WINDOW_MS = 3000

/**
 * Where the sidebar indicator reads the binding table from.
 *
 * A GET-only route on the Host's own web carrier. `dsh-client-modules` serves the
 * page from the same origin, so no CORS rule is involved and nothing leaves the
 * machine. It answers with session ids, which is exactly why it must authenticate:
 * a named route on this carrier answers BEFORE the carrier's Host/Origin checks,
 * so an unauthenticated route here is readable from any page the browser has open.
 */
const INDICATOR_PATH = '/dsh-feishu/bound'

/** No caching, no sniffing, and no body on a refusal. */
const INDICATOR_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
}

/**
 * Present on every answer this route gives, refusals included.
 *
 * Without it a 403 from this route and a 403 from the SPA fallback are the same
 * bytes, and "is the route even registered?" becomes unanswerable from outside.
 */
const INDICATOR_MARKER = { 'x-dsh-feishu-route': 'bound' }

/**
 * The question panel's two routes (0.4.1).
 *
 * Same reasoning as the indicator: a named route answers before the carrier's host
 * and origin checks, so each one asks `connection.requestRejection` itself. The
 * marker header goes on every answer for the same reason — a bare 403 cannot say
 * whether this route or the SPA fallback produced it.
 *
 * Two exact paths rather than one with a `:rid` segment: `webServer.register` takes
 * `kind: 'exact'` here, so the rid travels in the body instead of the path.
 */
const QUESTION_PATH = '/feishu-bridge/question'
/** The bar's one action: give the question back to the host's own dialog. */
const QUESTION_HANDBACK_PATH = `${QUESTION_PATH}/handback`
const QUESTION_MARKER = { 'x-dsh-feishu-route': 'question' }

/**
 * The question was handed back, so the host owns it now.
 *
 * One sentinel for both triggers — the user pressed 「改回桌面作答」, or the wait ran
 * out. Handing back is an ACTION with two ways to reach it, not two different
 * outcomes: the caller of `onUserQuestion` must return `next()` either way, and the
 * group is told the same sentence either way.
 */
const QUESTION_HANDED_BACK = Object.freeze({ questionHandedBack: true })


/**
 * The first characters of every message this bridge delivers.
 *
 * It is added by the Host half after the user's text and before the model sees it,
 * so a group message can never pass for something typed at the keyboard. Origin
 * tracking reads the same prefix back — one string, two uses.
 */
const FEISHU_PROVENANCE_PREFIX = '[飞书群消息 '

/**
 * Read a small JSON body from a `WebRoute` handler.
 *
 * A `handler` route owns the raw `IncomingMessage` — there is no `request.json()`
 * like a `resource` route gets — so the stream is drained here with a ceiling: the
 * panel sends one answer, and nothing legitimate is anywhere near 64 KB.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limit]
 */
export async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('body-too-large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** The five `resolveAgent` failure codes, each with a sentence a human can act on. */
const AGENT_ERROR_TEXT = {
  'session/not-found': '这个会话不存在了。',
  'session/writer-held': '这个会话正被另一个 DSH 实例持有，请关掉那个实例。',
  'session/agent-busy': '这是子代理会话，不能单独接管。',
  'gateway/internal': 'DSH 内部出错，会话打不开。',
}

let logFile

/** `bridge.log` rotates at 2 MB: it records open_id and chat_id, and only ever grew. */
const LOG_ROTATE_BYTES = 2 * 1024 * 1024

/**
 * Append one chunk to the log and roll the file over at the ceiling.
 *
 * One generation is kept (`bridge.log.1`) rather than a numbered set: the previous
 * crash's tail is what a person actually reads, and an unbounded set of old logs
 * holding open_ids is the problem this exists to avoid.
 * Failures are swallowed — logging must never break the bridge — but a failed
 * rotation must not lose the line that was just written, which is why the append
 * happens first.
 * @param {string} file
 * @param {string} text
 * @param {string} [platform] injectable so the Windows rename branch can be tested.
 */
export function appendLog(file, text, platform = process.platform) {
  try {
    fs.appendFileSync(file, text, 'utf8')
  } catch {
    return false
  }
  try {
    if (fs.statSync(file).size < LOG_ROTATE_BYTES) return false
    // Windows refuses to rename onto an existing file, so the old generation goes
    // first; on POSIX the same two calls are harmless.
    fs.rmSync(`${file}.1`, { force: true })
    fs.renameSync(file, `${file}.1`)
    return true
  } catch {
    return false
  }
}

function log(event, detail = {}) {
  const line = `${JSON.stringify({ at: new Date().toISOString(), side: 'plugin', event, ...detail })}\n`
  if (logFile === undefined) return
  appendLog(logFile, line)
}

/**
 * The eight characters a human can read off a session: ids look like
 * `session-6e7ce218-...`, so slicing from the front returns "session-" for every
 * one of them.
 * @param {unknown} raw the full session id.
 * @returns {string} something short and, unlike "session-", distinguishing.
 */
function shortSessionId(raw) {
  const full = String(raw ?? '')
  const body = full.startsWith('session-') ? full.slice('session-'.length) : full
  return body.slice(0, 8)
}

/**
 * What a row shows when neither the title service nor the title projection gave
 * it one: the workspace directory's own name.
 *
 * The id is deliberately NOT appended here. The render side (`bridge/relay.mjs`
 * `choiceLine`) appends it exactly once; a fallback that carried it as well is
 * what printed every cold row as `default-workspace · 81f1d14b（81f1d14b）`.
 * @param {unknown} cwd the row's working directory, when the host supplied one.
 * @returns {string} a label that always has something readable in it.
 */
function workspaceLabel(cwd) {
  return typeof cwd === 'string' && cwd !== '' ? path.basename(cwd) : '未命名'
}

// ------------------------------------------------------------------- config

function readConfig(configPath) {
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch {
    return undefined
  }
  // The file holds `app_secret` in clear text and the plugin never writes it, so
  // "first write" is the user's text editor, not us. What we CAN do is stop it from
  // being group/world readable on the way in — logged, because silently changing
  // someone's file mode is its own surprise.
  tightenConfigMode(configPath)
  return parsed
}

/**
 * Take away group/other read from `config.json`, on platforms that have that bit.
 *
 * Windows ACLs inherit from `%LOCALAPPDATA%` and already exclude other accounts; a
 * `chmod` there would be a no-op that looks like a guarantee, so it is skipped
 * rather than pretended.
 * @param {string} configPath
 * @param {string} [platform] injectable so the branch can be tested off-platform.
 */
export function tightenConfigMode(configPath, platform = process.platform) {
  if (platform === 'win32') return false
  try {
    const mode = fs.statSync(configPath).mode & 0o777
    if ((mode & 0o077) === 0) return false
    fs.chmodSync(configPath, 0o600)
    log('config-mode-tightened', { path: configPath, from: mode.toString(8), to: '600' })
    return true
  } catch (error) {
    log('config-mode-failed', { path: configPath, detail: String(error && error.message) })
    return false
  }
}

// -------------------------------------------------------------- single instance

/**
 * Take an exclusive OS-level lock for this bridge.
 *
 * Windows: a named pipe. Elsewhere: a unix socket, which is the same trick — the
 * kernel owns it, so a dead process cannot leave a live-looking lock behind. Neither
 * is a network port; nothing is reachable from outside this machine.
 *
 * A unix socket FILE does outlive a hard kill, so on EADDRINUSE we probe it: nothing
 * answering means it is stale and ours to remove, someone answering means busy.
 */
/**
 * Where the single-instance lock lives, as an absolute endpoint.
 *
 * Split out because `listen()` accepts any string on Windows (it opens a named pipe
 * with that name), so a test cannot tell the two branches apart by calling it — the
 * only observable difference is the string. Naming it here makes the choice a value
 * a test can assert on any platform, which is what turns the unix branch from
 * "uncovered" into "covered".
 * @param {string} name
 * @param {string} root state directory
 * @param {string} [platform] injectable for tests.
 */
export function lockEndpoint(name, root, platform = process.platform) {
  if (platform === 'win32') return `\\\\.\\pipe\\${name}`
  return path.join(root, `${name}.sock`)
}

function acquireInstanceLock(name, root, { platform = process.platform } = {}) {
  return new Promise((resolve) => {
    const listen = (server) => {
      server.once('error', (error) => {
        // A unix socket left by a dead process looks identical to a live one at the
        // `listen()` call, so the socket is probed before it is unlinked: only a
        // refused connect proves nobody is behind it.
        if (error.code !== 'EADDRINUSE' || platform === 'win32') {
          resolve({ ok: false, detail: String(error && error.code) })
          return
        }
        const probe = net.connect(socketPath)
        probe.once('connect', () => { probe.destroy(); resolve({ ok: false, detail: 'EADDRINUSE' }) })
        probe.once('error', () => {
          try { fs.unlinkSync(socketPath) } catch { /* whoever wins, one of us listens */ }
          listen(net.createServer((socket) => socket.end()))
        })
      })
      server.once('listening', () => resolve({ ok: true, server }))
      server.listen(socketPath)
    }
    const socketPath = lockEndpoint(name, root, platform)
    listen(net.createServer((socket) => socket.end()))
  })
}

function lockName(root) {
  const digest = crypto.createHash('sha256').update(root).digest('hex').slice(0, 12)
  return `cc-feishu-dsh-${digest}`
}

// ------------------------------------------------------------------- the bridge

class Bridge {
  constructor(ctx, config, configPath) {
    this.ctx = ctx
    this.config = config
    this.configPath = configPath
    this.state = files()
    this.groups = new GroupsStore(this.state.groups)
    this.cards = new Map()
    // `${sessionId}:${callId}` -> a one-line preview of that call's arguments.
    this.callPreviews = new Map()
    // Delivery ledger: see lib/deliverylog.js for why "uncertain" exists.
    this.deliveries = []
    // Where each session's last user input came from. NOT persisted on purpose:
    // after a restart the origin is unknown, and unknown must mean "do not claim"
    // — a question shown on the desktop is better than one nobody can answer.
    this.origins = new Map()
    // Texts this bridge itself pushed as user messages (steer has no provenance
    // prefix, so it is recognised by text instead).
    this.injected = new Map()
    this.pending = new Map()
    this.seq = 0
    /**
     * The one authority over "is this question still open, and who answered it".
     *
     * `pending` holds the host promise, this holds the two-surface state. Both the
     * Feishu card and the desktop panel go through the desk, so an answer can only
     * be produced once; see `lib/questiondesk.js`.
     */
    this.desk = new QuestionDesk()
    this.child = undefined
    this.channel = undefined
    this.restarts = 0
    this.stopped = false
    this.hostRequire = undefined
  }

  /**
   * Read the delivery ledger from disk. READ ONLY: an old row is not pruned here.
   * Pruning happens on the next append, so a restart never rewrites the file just
   * by starting.
   */
  loadDeliveryLedger() {
    const ledger = readState(this.state.delivery, (value) => (value !== null && typeof value === 'object' ? null : 'not an object'))
    if (ledger.kind === CORRUPT) log('delivery-corrupt', { detail: ledger.detail })
    this.deliveries = ledger.kind === OK || ledger.kind === RECOVERED
      ? (Array.isArray(ledger.value?.entries) ? ledger.value.entries : [])
      : []
    if (this.deliveries.length > 0) log('delivery-loaded', { entries: this.deliveries.length })
    return this.deliveries
  }

  // ---- the sidebar indicator (read-only, authenticated, one GET)
  //
  // The page's sidebar shows a session row per session and has a seat for
  // "ambient row decorations" (`sidebar.session.row.trailing`). Those rows cannot
  // know which sessions are reachable from Feishu, and a plugin putting that on
  // screen needs the answer from the half that owns the binding table — this one.
  //
  // Nothing here is written to disk and nothing is pushed: the client polls, so a
  // stale answer costs one interval and never leaves a file that disagrees with
  // the table. The bridge is one process, so the table in memory IS the source of
  // truth — the competitor this idea came from needed a file only because its
  // indicator was a separate package.

  /** Which sessions a Feishu chat can currently reach. */
  indicatorPayload() {
    const boundSessionIds = []
    let activeSessionId = ''
    let newest = -Infinity
    for (const [sessionId, row] of this.groups.entries()) {
      if (row.state !== LIVE) continue
      boundSessionIds.push(sessionId)
      // `>=` so a tie on the millisecond goes to the row bound last: two bindings in
      // the same millisecond are not a case worth a monotonic counter, but picking
      // the earlier one would be wrong for the only field that names one session.
      const at = row.lastUsedAt ?? 0
      if (at >= newest) {
        newest = at
        activeSessionId = sessionId
      }
    }
    return { v: 1, activeSessionId, boundSessionIds, at: Date.now() }
  }

  /**
   * Connection's own Host/Origin + browser-auth verdict for one request.
   *
   * Called from OUR route because the carrier's named routes answer before those
   * checks (a plugin route that does not ask is public). Fails closed: no
   * Connection service means no verdict, and no verdict means no session ids.
   */
  connectionRejection(request) {
    const connection = this.ctx.get?.('connection')
    const check = connection?.requestRejection
    if (typeof check !== 'function') return 403
    try {
      const rejection = check.call(connection, { headers: request?.headers ?? {} })
      return rejection === 401 || rejection === 403 ? rejection : undefined
    } catch {
      return 403
    }
  }

  /** The resource handed to `webServer.register`: Fetch in, Fetch out. */
  indicatorResource() {
    return async (request) => {
      const rejection = this.connectionRejection(request)
      // Empty body on a refusal: the status is the whole answer, and the shape of
      // a session id is not something an unauthorized caller gets to learn.
      // The marker header on both answers is how an operator tells "my route said
      // 403" from "no route matched and the SPA fallback said 403" — the status
      // code alone cannot tell those two apart.
      if (rejection !== undefined) {
        return new Response(null, { status: rejection, headers: { 'cache-control': 'no-store', ...INDICATOR_MARKER } })
      }
      return new Response(JSON.stringify(this.indicatorPayload()), { headers: { ...INDICATOR_HEADERS, ...INDICATOR_MARKER } })
    }
  }

  /**
   * Register the route if this deployment has a web carrier.
   *
   * Deliberately NOT in this module's `inject` list: `inject` gates the whole
   * plugin, and a bridge that cannot serve one badge must still deliver messages.
   * A headless deployment therefore loses the badge and keeps the bridge.
   */
  registerIndicatorRoute() {
    const webServer = this.ctx.get?.('webServer')
    if (webServer === undefined || typeof webServer.register !== 'function') {
      log('indicator-route-skipped', { reason: 'no-web-server' })
      return undefined
    }
    try {
      const dispose = webServer.register({ kind: 'exact', path: INDICATOR_PATH, resource: this.indicatorResource() })
      log('indicator-route-registered', { path: INDICATOR_PATH })
      return dispose
    } catch (error) {
      // A duplicate (kind, path) throws: another copy of this plugin already owns
      // the seat. The badge is then served by whoever got there first.
      log('indicator-route-failed', { path: INDICATOR_PATH, detail: String(error && error.message) })
      return undefined
    }
  }

  /**
   * The bar's READ route.
   *
   * The desktop draws ONE line: "a question is waiting on Feishu". It does not draw
   * the question, so this route returns nothing but the rid and the question count —
   * everything else the bar would display is a second copy of state the desk owns.
   *
   * `resource` is right here because it is a read: `WebResourceRoute.resource`
   * answers HTTP GET and HEAD only, which is exactly the shape of a read.
   */
  questionResource() {
    const refuse = (status) => new Response(null, {
      status,
      headers: { 'cache-control': 'no-store', ...QUESTION_MARKER },
    })
    return async (request) => {
      const rejection = this.connectionRejection(request)
      // Fails closed: no verdict, no answer. This route says whether a question is
      // waiting, which is still something an unauthenticated page must not read.
      if (rejection !== undefined) return refuse(rejection)
      if (request.method !== 'GET' && request.method !== 'HEAD') return refuse(405)
      const url = new URL(request.url, 'http://dsh.invalid')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const open = sessionId === '' ? undefined : this.desk.findForSession(sessionId)
      if (open === undefined) return refuse(404)
      // state is the bar's whole visibility rule (see findForSession): only a question
      // still waiting for the phone is returned at all, and the field says so
      // explicitly instead of leaving the client to infer it from a rid existing.
      return new Response(JSON.stringify({
        rid: open.rid,
        count: Array.isArray(open.questions) ? open.questions.length : 0,
        deadline: open.deadline,
        state: open.state,
      }), { status: 200, headers: { ...INDICATOR_HEADERS, ...QUESTION_MARKER } })
    }
  }

  /**
   * The bar's one action: give the question back to the host.
   *
   * A `WebRoute` with its own `handler` — POST cannot reach a `resource` route, and
   * that mismatch is what made the previous panel look dead. Every outcome is logged
   * with the rid and the status, because "wrong path", "not authorised" and "already
   * closed" are otherwise indistinguishable from the outside.
   */
  questionHandbackHandler() {
    const finish = (res, status, payload) => {
      log('question-panel-handback', { rid: payload?.rid ?? '', status })
      if (payload === undefined) {
        res.writeHead(status, { 'cache-control': 'no-store', ...QUESTION_MARKER })
        res.end()
        return
      }
      res.writeHead(status, { ...INDICATOR_HEADERS, ...QUESTION_MARKER })
      res.end(JSON.stringify(payload))
    }
    return async (req, res) => {
      const rejection = this.connectionRejection({ headers: req?.headers ?? {} })
      if (rejection !== undefined) return finish(res, rejection, undefined)
      if (req?.method !== 'POST') return finish(res, 405, undefined)
      let body
      try {
        body = await readJsonBody(req)
      } catch {
        return finish(res, 400, { ok: false, code: 'bad-body' })
      }
      const rid = typeof body?.rid === 'string' ? body.rid : ''
      if (rid === '') return finish(res, 400, { ok: false, code: 'bad-body' })
      const result = this.handbackQuestion(rid, 'panel')
      if (result.ok === true) return finish(res, 200, { ok: true, rid })
      return finish(res, 409, { ok: false, rid, code: result.code })
    }
  }

  /** Register the bar's two routes; a headless carrier simply has none. */
  registerQuestionRoute() {
    const webServer = this.ctx.get?.('webServer')
    if (webServer === undefined || typeof webServer.register !== 'function') {
      log('question-route-skipped', { reason: 'no-web-server' })
      return undefined
    }
    const disposers = []
    const register = (route) => {
      try {
        disposers.push(webServer.register(route))
        // `shape` belongs in the log: a resource route that was meant to take writes
        // looks identical to a working one until someone POSTs to it.
        log('question-route-registered', { path: route.path, shape: route.handler === undefined ? 'resource' : 'handler' })
      } catch (error) {
        // A duplicate (kind, path) means another copy of this plugin owns it; the
        // question still reaches the phone, it just has no desktop bar.
        log('question-route-failed', { path: route.path, detail: String(error && error.message) })
      }
    }
    register({ kind: 'exact', path: QUESTION_PATH, resource: this.questionResource() })
    register({ kind: 'exact', path: QUESTION_HANDBACK_PATH, handler: this.questionHandbackHandler() })
    return () => {
      for (const dispose of disposers) {
        try { dispose() } catch { /* the carrier is going away anyway */ }
      }
    }
  }

  async start() {
    this.groups.load()
    this.loadDeliveryLedger()
    if (this.groups.unusable) {
      log('groups-unusable', { kind: this.groups.loadedAs, detail: this.groups.loadDetail })
      this.refuseGroupRouting = true
    }

    const lock = await acquireInstanceLock(lockName(this.state.root), this.state.root)
    if (!lock.ok) {
      log('instance-busy', { detail: lock.detail })
      // Do not spawn: a second long connection would split Feishu's event
      // delivery between two clients and make messages appear at random.
      return
    }
    this.lockServer = lock.server

    this.hostRequire = createRequire(this.ctx.get('profileContext')?.installAnchor ?? this.state.root)
    this.spawnRelay()
    this.registerAnswerers()
    await this.reconcile()
  }

  spawnRelay() {
    if (this.stopped) return
    const entry = path.join(HERE, 'bridge', 'relay.mjs')
    // `real` is the only production mode. The override exists so a test can drive
    // the whole plugin against the mock client without weakening the default.
    const feishuMode = process.env.FEISHU_BRIDGE_FEISHU_MODE ?? 'real'
    this.child = spawn(process.execPath, [entry, '--host=plugin', `--feishu=${feishuMode}`], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', FEISHU_BRIDGE_CONFIG: this.configPath, FEISHU_BRIDGE_STATE: this.state.root },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk) => {
      // Same file, same rotation: the relay's stderr is a second writer only in the
      // sense that it arrives through a pipe.
      appendLog(this.state.log, String(chunk))
    })
    this.channel = new Channel({ input: this.child.stdout, output: this.child.stdin, log })
    this.channel.onRequest({ name: 'ping', fn: () => ({ ok: true, side: 'plugin' }) })
    for (const [method, fn] of Object.entries(this.handlers())) this.channel.onRequest({ name: method, fn })
    this.channel.onEvent((eventName, data) => this.onRelayEvent(eventName, data))
    this.child.on('exit', (code, signal) => this.onChildExit(code, signal))
    log('relay-spawned', { pid: this.child.pid })
    void this.announce()
  }

  /**
   * Say hello in every bound group once per process start.
   *
   * Without it a silent bridge and a crashed bridge look identical from the
   * phone, and the user's first hint would be "my message did nothing".
   */
  async announce() {
    if (this.greeted === true) return
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        await this.channel.request('ping', {}, 2000)
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
    }
    if (this.greeted === true) return
    this.greeted = true
    const rows = this.groups.entries().filter(([, row]) => row.state !== DEAD)
    for (const [sessionId, row] of rows) {
      this.channel?.notify('notice', {
        sessionId,
        chatId: row.chatId,
        // A row exists in the table, so this chat was bound before this process
        // started: the honest word for what just happened is "restarted".
        text: greetingText({ bound: true, name: row.name ?? sessionId, version: bridgeVersion() }),
      })
    }
    log('announced', { chats: rows.length, version: bridgeVersion() })
  }

  onChildExit(code, signal) {
    log('child-exit', { code, signal, restarts: this.restarts })
    // A dead child means questions and approvals lose their channel: hand every
    // held question back to the desktop instead of leaving the turn stuck.
    this.channel?.markDown('child-exit')
    for (const [rid, entry] of this.pending) {
      entry.resolve(PEER_DOWN)
      this.pending.delete(rid)
    }
    if (this.stopped) return
    if (NON_RETRYABLE_EXITS.has(code ?? 0)) {
      log('bridge-given-up', { reason: code === 2 ? 'config' : code === 3 ? 'auth' : 'clean-exit' })
      return
    }
    this.restarts += 1
    if (this.restarts > 10) {
      log('bridge-given-up', { reason: 'restart-budget', restarts: this.restarts })
      return
    }
    const delay = Math.min(60_000, 1000 * 2 ** (this.restarts - 1))
    log('child-restart', { attempt: this.restarts, delayMs: delay })
    this.restartTimer = setTimeout(() => this.spawnRelay(), delay)
  }

  stop() {
    this.stopped = true
    if (this.restartTimer !== undefined) clearTimeout(this.restartTimer)
    try { this.child?.stdin?.end() } catch { /* ignore */ }
    try { this.child?.kill() } catch { /* ignore */ }
    try { this.lockServer?.close() } catch { /* ignore */ }
  }

  // ---- DSH -> relay

  registerAnswerers() {
    const ctx = this.ctx
    const question = this.onUserQuestion.bind(this)
    const approval = this.onApproval.bind(this)
    // prepend puts these ahead of the api-remotes forwarder, which registers a
    // plain listener; without it the desktop browser always wins the claim and a
    // phone user never sees the question at all.
    this.listen('user-questions/request', question)
    this.listen('approval/request', approval)

    ctx.on('session/event', (session, event) => this.onSessionEvent(session, event))
    // A second, independent listener: origin tracking must run even for sessions
    // this bridge cannot draw a card for, so it does not go through onSessionEvent
    // (which returns early on an unbound or dead chat).
    ctx.on('session/event', (session, event) => this.noteOriginFromEvent(session, event))
  }

  listen(event, listener) {
    try {
      this.ctx.on(event, listener, true)
      log('answerer-registered', { event, prepend: true })
    } catch (error) {
      // A host that rejects the third argument still gets a working, if later,
      // answerer — and the log says so.
      this.ctx.on(event, listener)
      log('answerer-registered', { event, prepend: false, detail: String(error && error.message) })
    }
  }

  /**
   * Remember where one session's most recent user input came from.
   *
   * `feishu` is known for certain (this file produced that message); `desktop` is
   * everything else, which in a single-machine setup means the GUI.
   * In memory only — see the comment in the constructor.
   *
   * One guard, and it is the whole reason this is a method instead of a Map write:
   * **a `desktop` verdict does not overwrite a `feishu` verdict inside
   * `ORIGIN_ECHO_WINDOW_MS`.** A Feishu delivery and the events it causes land
   * within milliseconds of each other; a human at the keyboard takes seconds to
   * type. Anything faster than the window is an echo of the delivery we just made,
   * not somebody else speaking — and letting it through costs the phone the
   * question, which is the only reason this plugin exists.
   */
  noteOrigin(sessionId, origin, at = Date.now()) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const previous = this.origins.get(sessionId)
    if (
      origin === 'desktop'
      && previous !== undefined
      && previous.origin === 'feishu'
      && at - previous.at < ORIGIN_ECHO_WINDOW_MS
    ) {
      // Kept silent on purpose: this fires on ordinary deliveries and would
      // otherwise be the noisiest line in the log.
      return
    }
    this.origins.delete(sessionId)
    this.origins.set(sessionId, { origin, at })
    while (this.origins.size > ORIGIN_MEMORY_LIMIT) {
      this.origins.delete(this.origins.keys().next().value)
    }
    if (previous === undefined || previous.origin !== origin) {
      // Only transitions are logged: every delivery would otherwise write a line.
      log('origin-changed', { sessionId, from: previous?.origin ?? 'none', to: origin })
    }
  }

  /**
   * Classify a `user/message` session event.
   *
   * Three rules, in this order — the order is the fix for a real misjudgement
   * (0.4.5: a question went to the desktop four seconds after a Feishu message):
   *
   * 1. **Only `source.kind === 'user'` counts.** The host also projects synthetic
   *    context as `user/message` — `time-context`, `runtime-context`,
   *    `agent-instructions`, peer `agent-message` — and those say nothing about
   *    where the human is. A `time-context` line landing 2 ms after a delivery
   *    used to flip the origin to `desktop`.
   * 2. **Empty text says nothing either.** A user-role message with no text (seen
   *    right beside real prompts) is not a statement about who is typing.
   * 3. Then: our own unforced prefix means Feishu; anything else human means the
   *    desktop. `/steer` has no sender to name, so its text is remembered in
   *    `injected` for the one event it will produce.
   */
  noteOriginFromEvent(session, event) {
    if (event?.type !== 'user/message') return
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || sessionId === '') return
    const data = event.data
    const kind = data?.source?.kind
    if (kind !== 'user') {
      // The head is logged because it is synthetic context (a timestamp line, a
      // peer's message), never something the user typed at the keyboard.
      log('origin-ignored', { sessionId, kind: kind ?? 'none', head: inboxText(data).replace(/\s+/g, ' ').slice(0, 20) })
      return
    }
    const text = inboxText(data)
    if (text.trim() === '') {
      log('origin-ignored', { sessionId, kind: 'user', reason: 'empty' })
      return
    }
    if (this.injected.delete(text)) {
      this.noteOrigin(sessionId, 'feishu')
      return
    }
    this.noteOrigin(sessionId, text.startsWith(FEISHU_PROVENANCE_PREFIX) ? 'feishu' : 'desktop')
  }

  /**
   * Is the phone the right place to answer right now?
   *
   * This is the whole "whoever spoke last answers" rule. Without it the bridge
   * claimed every question the moment it loaded, so a user sitting at the desktop
   * saw a spinner forever while the question sat in a Feishu card they were not
   * looking at — the reported bug was a forced DSH restart.
   */
  questionOriginVerdict(sessionId) {
    const origin = this.origins.get(sessionId)
    if (origin === undefined) return { claim: false, reason: 'no-record' }
    const ageMs = Date.now() - origin.at
    if (origin.origin !== 'feishu') return { claim: false, reason: 'desktop', ageSeconds: Math.round(ageMs / 1000) }
    if (ageMs > QUESTION_ORIGIN_WINDOW_MS) return { claim: false, reason: 'stale', ageSeconds: Math.round(ageMs / 1000) }
    return { claim: true }
  }

  /** Claim a question so it reaches the phone, and hand it back if the relay dies. */
  async onUserQuestion(request, next) {
    if (this.config.auto_answer_user_questions === false) return next()
    if (this.channel === undefined || this.channel.closed) return next()
    const agent = request.agent
    const sessionId = agent?.session?.id
    if (sessionId === undefined) return next()
    const binding = this.groups.entryForSession(sessionId)
    if (binding === undefined || binding.state === DEAD) return next()

    // Whoever spoke last answers. Anything else — a desktop turn, silence for ten
    // minutes, or an unknown origin after a restart — leaves the question to the
    // GUI. There is deliberately no "hand it over after N seconds" fallback: two
    // places able to answer the same question is worse than one that is wrong.
    const verdict = this.questionOriginVerdict(sessionId)
    if (verdict.claim !== true) {
      log('question-deferred-to-desktop', {
        sessionId,
        reason: verdict.reason,
        ...(verdict.ageSeconds === undefined ? {} : { ageSeconds: verdict.ageSeconds }),
      })
      return next()
    }

    const rid = `q${++this.seq}`
    const questions = request.questions ?? []
    let settle
    const answered = new Promise((resolve) => { settle = resolve })
    this.pending.set(rid, { resolve: settle, questions, sessionId })
    const down = new Promise((resolve) => {
      this.channel.onDown(() => resolve(PEER_DOWN))
    })
    // From here on the question has TWO surfaces: the card the relay draws, and the
    // desktop bar that reads the desk over the host route. Neither decides for itself
    // whether the question is still open — the desk is the only judge.
    this.desk.open({ rid, sessionId, questions, onTimeout: () => this.handbackQuestion(rid, 'timeout') })
    request.signal?.addEventListener('abort', () => {
      if (!this.pending.has(rid)) return
      this.desk.cancel(rid, CLOSED_BY.aborted)
      this.pending.delete(rid)
      this.channel?.notify('question/closed', { rid, reason: 'aborted' })
      this.writePending()
    }, { once: true })

    this.writePending()
    this.channel.notify('question/request', {
      rid,
      sessionId,
      chatId: binding.chatId,
      sessionName: binding.name ?? sessionId,
      questions,
    })
    log('question-claimed', { rid, sessionId, count: questions.length })

    const outcome = await Promise.race([answered, down])
    // Whatever ended it, no desk entry may outlive its question: an entry that stays
    // open is a bar nobody can close. Already-closed entries are a no-op.
    this.desk.cancel(rid, CLOSED_BY.aborted)
    this.pending.delete(rid)
    this.writePending()
    if (outcome !== null && typeof outcome === 'object' && outcome.questionHandedBack === true) {
      // The host's own dialog owns the question now. Its answer — or its own
      // cancellation — comes back through `next()`, which is also how the group
      // learns that someone answered on the desktop.
      try {
        const native = await next()
        this.channel?.notify('question/closed', { rid, reason: 'desktop' })
        return native
      } catch (error) {
        log('question-native-failed', { rid, detail: String(error && error.message) })
        throw error
      }
    }
    if (outcome === PEER_DOWN) {
      // No timeout path exists in `legacy` mode, and inventing an answer would
      // push the model down a branch the user never chose. Hand the question back.
      log('question-handed-back', { rid, reason: 'peer-down' })
      return next()
    }
    return outcome
  }

  /**
   * Ask the phone, and treat silence as CANCELLATION, never as a refusal.
   *
   * Same stance as the question answerer above ("a cancelled question is not a
   * refusal"): a timeout means the decision never happened. The agent stops
   * instead of carrying on with a permission nobody granted — and the group is
   * told the silence is why. An unbound session, a DEAD chat and a closed channel
   * all take the same road: failing closed is the reason to have an answerer.
   */
  async onApproval(request, next) {
    if (this.config.auto_allow_approval === false) return next()
    const sessionId = request.agent?.session?.id
    const binding = sessionId === undefined ? undefined : this.groups.entryForSession(sessionId)
    if (this.channel === undefined || this.channel.closed) {
      log('approval-cancelled', { sessionId, tool: request.toolName, reason: 'no-channel' })
      return 'cancelled'
    }
    if (binding === undefined || binding.state === DEAD) {
      log('approval-cancelled', { sessionId, tool: request.toolName, reason: binding === undefined ? 'unbound' : 'dead-chat' })
      return 'cancelled'
    }

    const rid = `a${++this.seq}`
    // The wait is readable from config only so a test can shorten it; the shipped
    // default is the constant above.
    const timeoutMs = Number.isFinite(this.config.approvalTimeoutMs) ? this.config.approvalTimeoutMs : APPROVAL_TIMEOUT_MS
    const callId = typeof request.callId === 'string' ? request.callId : undefined
    let settle
    const answered = new Promise((resolve) => { settle = resolve })
    this.pending.set(rid, { resolve: settle, sessionId, kind: 'approval' })
    const down = new Promise((resolve) => {
      this.channel.onDown(() => resolve(PEER_DOWN))
    })
    const timer = setTimeout(() => {
      if (!this.pending.has(rid)) return
      this.pending.delete(rid)
      // Tell the group why nothing happened: the user's silence, not the agent's
      // failure, is what ended this.
      this.channel?.notify('approval/closed', { rid, sessionId, reason: 'timeout' })
      this.writePending()
      settle({ outcome: 'cancelled', timedOut: true })
    }, timeoutMs)
    request.signal?.addEventListener('abort', () => {
      if (!this.pending.has(rid)) return
      this.pending.delete(rid)
      clearTimeout(timer)
      this.channel?.notify('approval/closed', { rid, sessionId, reason: 'aborted' })
      settle({ outcome: 'cancelled', aborted: true })
    }, { once: true })

    this.writePending()
    this.channel.notify('approval/request', {
      rid,
      sessionId,
      chatId: binding.chatId,
      sessionName: binding.name ?? sessionId,
      toolName: request.toolName,
      reason: request.reason ?? request.displayReason?.['zh-CN'] ?? '',
      callId,
      argsPreview: callId === undefined ? '' : (this.callPreviews.get(`${sessionId}:${callId}`) ?? ''),
      timeoutMs,
    })
    log('approval-asked', { rid, sessionId, tool: request.toolName })

    const outcome = await Promise.race([answered, down])
    clearTimeout(timer)
    this.pending.delete(rid)
    this.writePending()
    if (outcome === PEER_DOWN) {
      log('approval-cancelled', { rid, reason: 'peer-down' })
      return 'cancelled'
    }
    // 'allowed-once' is the only thing that may open the gate here. The host also
    // knows 'allowed-always', and this bridge deliberately never answers it: one
    // click must not become a standing permission.
    const granted = outcome?.outcome === 'allowed-once'
    log('approval-answered', { rid, outcome: granted ? 'allowed-once' : 'cancelled', timedOut: outcome?.timedOut === true })
    return granted ? 'allowed-once' : 'cancelled'
  }

  /**
   * Resolve the LLM module lazily. The real anchor is the DSH installation; the
   * env override exists only so tests can supply a stub, never for production.
   */
  async llm() {
    if (this.llmModule !== undefined) return this.llmModule
    const override = process.env.FEISHU_BRIDGE_LLM_MODULE
    if (typeof override === 'string' && override !== '') {
      this.llmModule = await import(pathToFileURL(override).href)
    } else {
      this.llmModule = this.hostRequire('@deepseek-ai/dsh-llm')
    }
    return this.llmModule
  }

  /**
   * Send the files an agent chose to present into the group.
   *
   * This is the one place a file produced *by* the agent reaches the phone, and it
   * hangs off `present` rather than a new command: the model already tells the
   * user "here are the files" through that tool, so the bridge only has to make
   * them real on the other side.
   */
  forwardPresentedFiles(sessionId, binding, data) {
    if (this.channel === undefined || this.channel.closed) return
    let args
    try {
      args = JSON.parse(String(data.arguments ?? '{}'))
    } catch {
      return
    }
    const policy = this.filePolicy(binding)
    const files = Array.isArray(args?.files) ? args.files : []
    let sent = 0
    let denials = 0
    for (const entry of files) {
      if (sent >= 5) break
      const filePath = typeof entry === 'string' ? entry : entry?.path
      if (typeof filePath !== 'string' || filePath === '') continue
      // A chat message can ask the agent to present anything this process can
      // read, and a sent file cannot be unsent: the allowlist decides, not the model.
      const verdict = checkSendable(filePath, policy)
      if (verdict.ok !== true) {
        log('file-send-denied', { sessionId, path: filePath, reason: verdict.reason })
        if (denials < 3) {
          denials += 1
          this.channel.notify('notice', { sessionId, chatId: binding.chatId, text: denialMessage(verdict.reason, filePath) })
        }
        continue
      }
      sent += 1
      this.channel.notify('file/send', { sessionId, chatId: binding.chatId, filePath: verdict.path })
    }
    if (sent > 0) log('present-forwarded', { sessionId, files: sent })
  }

  /**
   * The allowlist for outbound files, rebuilt per call: a workspace added minutes
   * ago must be sendable without restarting the plugin.
   */
  filePolicy(binding) {
    const workspacePaths = []
    const registry = this.ctx.get('workspaceRegistry')
    if (registry !== undefined && typeof registry.list === 'function') {
      for (const workspace of registry.list()) {
        if (typeof workspace?.path === 'string') workspacePaths.push(workspace.path)
      }
    }
    const cwds = []
    const live = binding?.sessionId === undefined ? undefined : this.ctx.sessions.get?.(binding.sessionId)
    const header = live?.header
    if (typeof header?.cwd === 'string') cwds.push(header.cwd)
    else if (typeof this.config.default_workspace === 'string') cwds.push(this.config.default_workspace)
    return {
      allowedRoots: buildAllowedRoots({ workspacePaths, cwds }),
      deniedRoots: buildDeniedRoots({ homeDir: os.homedir(), extra: [path.join(this.state.root, 'config.json')] }),
    }
  }

  onSessionEvent(session, event) {
    const sessionId = session?.id
    if (sessionId === undefined) return
    const binding = this.groups.entryForSession(sessionId)
    if (binding === undefined || binding.state === DEAD) return
    if (this.channel === undefined || this.channel.closed) return
    let model = this.cards.get(sessionId)
    if (model === undefined) {
      model = new CardModel({ sessionName: binding.name ?? sessionId })
      this.cards.set(sessionId, model)
    }
    // `present` is both a card line and the agent's way of handing files over, so
    // it is inspected before the model folds the event in.
    if (event.type === 'tool/call' && event.data?.name === 'present') this.forwardPresentedFiles(sessionId, binding, event.data)
    // Remember what each call is about to do: an approval arrives carrying a callId
    // and nothing else, and "允许一次" without the command on screen is a blind click.
    if (event.type === 'tool/call' && typeof event.data?.callId === 'string') {
      const preview = toolArgsPreview(event.data?.arguments)
      if (preview !== '') this.callPreviews.set(`${sessionId}:${event.data.callId}`, preview)
      while (this.callPreviews.size > 200) this.callPreviews.delete(this.callPreviews.keys().next().value)
    }
    const update = model.apply(event)
    if (update === null) return
    this.channel.notify('card/update', { sessionId, chatId: binding.chatId, card: update.card, final: update.final })
    if (event.type === 'turn/end') {
      const text = model.resultText
      if (text !== '') this.channel.notify('result', { sessionId, chatId: binding.chatId, text })
      this.groups.touch(sessionId)
      try { this.groups.persist() } catch { /* a failed touch is not worth failing the turn */ }
    }
    if (event.type === 'turn/start') this.saveCard(sessionId, binding.chatId)
  }

  // ---- relay -> DSH

  handlers() {
    return {
      listSessions: () => this.listSessions(),
      listBindings: () => ({ bindings: this.groups.entries().map(([sessionId, row]) => ({ sessionId, ...row })) }),
      resolveChat: ({ chatId }) => this.resolveChat(chatId),
      bindSession: ({ sessionId, chatId, name }) => this.bindSession(sessionId, chatId, name),
      unbindSession: ({ sessionId }) => ({ ok: this.groups.unbind(sessionId) && this.persistGroups() }),
      renameBinding: ({ sessionId, name }) => {
        const ok = this.groups.setName(sessionId, name) && this.persistGroups()
        // The card's header/footer read `sessionName` on every snapshot, so this
        // write is enough: the next event patches the card with the new name. The
        // card already in the chat does not change until then.
        if (ok) {
          const model = this.cards.get(sessionId)
          if (model !== undefined) model.sessionName = name
        }
        return { ok }
      },
      // The relay is the half that talks to Feishu, so it is the half that knows a
      // chat is gone. Until now nothing ever wrote DEAD, so the three readers in
      // this file (card updates, announce, question claims) never saw one.
      markChatDead: ({ sessionId, reason }) => {
        this.groups.setState(sessionId, DEAD)
        const ok = this.persistGroups()
        log('chat-dead', { sessionId, reason, persisted: ok })
        return { ok }
      },
      createSession: ({ title }) => this.createSession(title),
      deliver: (params) => this.deliver(params),
      // The ledger replaces the old `probeDeliver`: "we could not tell" is now a
      // recorded state, not a method that guesses.
      recordDelivery: ({ messageId, sessionId, chatId, status, reason, text }) => {
        this.recordDelivery({ messageId, sessionId, chatId, status, reason, text })
        return { ok: true }
      },
      deliveryLog: ({ limit }) => this.deliveryLog(limit),
      // /compact and friends: a command is NOT a prompt. Sending "/compact" through
      // agent.followup() would inject it as text the model reads; the host's command
      // registry is the only thing that actually runs it.
      runCommand: ({ sessionId, line }) => this.runHostCommand(sessionId, line),
      retryDelivery: ({ messageId, force }) => this.retryDelivery(messageId, { force: force === true }),
      cancel: ({ sessionId }) => this.cancelTurn(sessionId),
      steer: ({ sessionId, text }) => this.steer(sessionId, text),
      answerQuestion: ({ rid, answers }) => this.answerQuestion(rid, answers),
      answerApproval: ({ rid, outcome }) => this.answerApproval(rid, outcome),
    }
  }

  // `sessionController.list` is async on the host (`@Remote('list')`): awaiting it
  // is not optional. Without the await this returns the Promise, `rows.items` is
  // undefined, and every caller silently sees an EMPTY session list — for `/bind`
  // that reads as "no such session" with no error anywhere.
  async listSessions() {
    const rows = (await this.ctx.sessionController.list({}, undefined)) ?? { items: [] }
    const items = Array.isArray(rows.items) ? rows.items : []
    // The host returns EVERY session it knows, live and cold, archived included:
    // `dsh-api-session-controller/src/list.ts` filters only on `cwd !== undefined`
    // and sorts by `updatedAt`. Archived sessions are tracked separately by
    // `workspaceRegistry.archivedSessionIds`, and the desktop sidebar is what
    // subtracts them. Without this subtraction `/bind` offers the user a list of
    // several hundred rows, most of which he archived on purpose.
    // Read through `ctx.get` and swallow the failure: the registry's getter
    // throws while it is not started yet ("workspace registry is not started
    // yet"), and a `/bind` that dies on a boot-order detail is worse than a
    // `/bind` that shows archived sessions for one turn.
    let archived = []
    try {
      const registry = this.ctx.get?.('workspaceRegistry')
      const ids = registry?.archivedSessionIds
      if (Array.isArray(ids)) archived = ids
    } catch (error) {
      log('archived-unavailable', { detail: String(error && error.message) })
    }
    const hidden = new Set(archived.map((id) => String(id)))
    // Subagent sessions were the bigger half of the pollution: on the machine this
    // was written on the large majority of durable sessions carry
    // `origin: 'subagent'`, and `/bind` was offering every one of them. The desktop
    // sidebar folds them onto the parent row instead of listing them
    // (`dsh-client-ui-workspace/src/client/tree.ts`, `sessionVisible`:
    // `origin === 'subagent'` → not a row), and `/bind` must agree with the
    // sidebar: a session visible on the desktop and missing from `/bind` is a
    // worse bug than one stray row.
    // `origin` is therefore the authority — the host says so itself
    // (`dsh-session/src/types.ts`: "Presence alone does not classify a Session as
    // a subagent; use `origin` for that distinction"), and a forked ordinary
    // session carries `parentSession` without being a subagent.
    // `parentSessionId` is only a DEGRADED fallback, for a host version that
    // projects the parent but not `origin` on a child row: it fires only when the
    // row has no `origin` at all AND its parent is itself known to be a subagent.
    // A fork's parent is an ordinary session, so the fork stays visible. (Residual
    // limit: a host that dropped `origin` from EVERY row leaves nothing to
    // triangulate against, and then no row is filtered — but such a host predates
    // the field, and the sidebar would show the same rows.)
    const subagentIds = new Set(
      items.filter((item) => item.origin === 'subagent').map((item) => String(item.sessionId)),
    )
    const isSubagent = (item) =>
      item.origin === 'subagent' ||
      (item.origin === undefined &&
        item.parentSessionId !== undefined &&
        subagentIds.has(String(item.parentSessionId)))
    const sessions = items
      .filter((item) => hidden.has(String(item.sessionId)) === false && isSubagent(item) === false)
      .map((item) => {
        // Title chain, most authoritative first:
        //   1. a LIVE session: ask the title service (`sessionTitle.get(live)`).
        //   2. ANY session, live or cold: the `title` projection the host already
        //      ships on every list row. `dsh-api-session-controller/src/list.ts`
        //      `projectionsFor()` reads `snapshot(session, summaryKeys())` for an
        //      attached session and `cachedSnapshot(header, keys) ??
        //      cachedPredecessorTitle(header)` for a cold one; `hintsOf()` wraps
        //      either as `{ kind, asOfSeq, values }`, so the value sits at
        //      `item.projections.values.title`. The key is declared in
        //      `dsh-session-title/src/types.ts` as `title: string | null` — in its
        //      own words "the shape the client list rows consume", and its
        //      registration declares no `summary: false`, so `summaryKeys()`
        //      carries it. This is exactly how the desktop sidebar titles a cold
        //      session; reading only `sessionTitle` (which needs a live Session
        //      object) is what left every cold row on the fallback.
        //   3. the workspace name — and nothing else (see `workspaceLabel`).
        const live = this.ctx.sessions.get?.(item.sessionId)
        let title = live === undefined ? undefined : this.ctx.get('sessionTitle')?.get?.(live)?.title
        if (typeof title !== 'string' || title.trim() === '') {
          // The host types this as `string | null`, and a cold session whose
          // cache row is missing arrives as `null` — `typeof` covers both.
          const projected = item.projections?.values?.title
          if (typeof projected === 'string' && projected.trim() !== '') title = projected
        }
        // `shortId`, not `sessionId.slice(0, 8)`: every id starts with "session-",
        // so slicing from the front yields "session-" for all of them and the
        // chat list becomes indistinguishable. Slicing after the prefix gives the
        // eight characters a human can actually read off the sidebar.
        const shortId = shortSessionId(item.sessionId)
        if (typeof title !== 'string' || title.trim() === '') title = workspaceLabel(item.cwd)
        return { sessionId: item.sessionId, shortId, title, cwd: item.cwd, running: item.running === true }
      })
    return { sessions }
  }

  resolveChat(chatId) {
    if (typeof chatId !== 'string' || chatId === '') return { unmapped: true }
    // Refuse rather than guess: a damaged table would otherwise route a message
    // into whichever session happened to be recoverable.
    if (this.refuseGroupRouting === true) return { unusable: true, detail: this.groups.loadDetail }
    const sessionId = this.groups.sessionForChat(chatId)
    if (sessionId === undefined) return { unmapped: true }
    const row = this.groups.entryForSession(sessionId)
    return { sessionId, sessionName: row?.name ?? sessionId, state: row?.state ?? LIVE }
  }

  bindSession(sessionId, chatId, name) {
    // Writing over an unreadable or unknown-version table would overwrite the
    // user's entire mapping with a fresh one-entry table.
    if (this.refuseGroupRouting === true) return { ok: false, error: 'groups-unusable' }
    this.groups.bind(sessionId, chatId, name)
    if (this.persistGroups()) return { ok: true, sessionId, chatId }
    return { ok: false, error: 'persist-failed' }
  }

  async createSession(title) {
    try {
      const created = await this.ctx.sessionController.create({ cwd: this.config.default_workspace })
      const live = this.ctx.sessions.get?.(created.sessionId)
      if (live !== undefined && typeof title === 'string' && title !== '') {
        this.ctx.get('sessionTitle')?.rename?.(live, title)
      }
      return { ok: true, sessionId: created.sessionId }
    } catch (error) {
      return { ok: false, error: String(error && error.message) }
    }
  }

  /** Append one row to the delivery ledger and persist it. Bounded, newest first. */
  recordDelivery(input) {
    const entry = makeEntry(input)
    if (entry.messageId === '') return
    this.deliveries = appendEntry(this.deliveries, entry)
    try {
      writeState(this.state.delivery, { version: 1, entries: this.deliveries })
    } catch (error) {
      log('delivery-persist-failed', { detail: String(error && error.message) })
    }
    log('delivery-recorded', { messageId: entry.messageId, status: entry.status, reason: entry.reason })
  }

  /** The operator-facing view of the ledger. */
  deliveryLog(limit) {
    return { entries: toList(this.deliveries, Number.isFinite(limit) ? limit : 10).map((row) => ({ ...row, line: describeEntry(row) })) }
  }

  /**
   * Replay ONE message's text into its session.
   *
   * Only the text: the first attempt's tool calls are not re-run, and an
   * `uncertain` row needs `force` because replaying something that already
   * arrived runs the instruction twice.
   */
  async retryDelivery(messageId, { force = false } = {}) {
    // The chat only prints a 12-character prefix, so a prefix has to work. A
    // prefix that matches more than one row is refused, never guessed: replaying
    // the wrong row replays somebody else's instruction.
    const wanted = String(messageId ?? '')
    let entry = this.deliveries.find((row) => row.messageId === wanted)
    if (entry === undefined && wanted !== '') {
      const matches = this.deliveries.filter((row) => String(row.messageId).startsWith(wanted))
      if (matches.length > 1) {
        return { ok: false, error: 'ambiguous-id', candidates: matches.slice(0, 5).map((row) => row.messageId) }
      }
      entry = matches[0]
    }
    const verdict = retryVerdict(entry, { force })
    if (verdict.ok !== true) return { ok: false, error: verdict.reason }
    messageId = entry.messageId
    const result = await this.deliver({
      sessionId: entry.sessionId,
      text: entry.text,
      chatId: entry.chatId,
      messageId: entry.messageId,
      senderOpenId: 'replay',
    }).catch((error) => ({ ok: false, error: String(error && error.message) }))
    if (result.ok === true) {
      const row = this.deliveries.find((item) => item.messageId === messageId)
      if (row !== undefined) row.attempts = (row.attempts ?? 1) + 1
      this.recordDelivery({ ...row, status: DELIVERED, text: entry.text })
    }
    return result
  }

  async deliver({ sessionId, text, senderOpenId, chatId, messageId }) {
    const result = await this.ctx.sessionController.resolveAgent(sessionId)
    if (result.error !== undefined) {
      const code = codeOf(result.error)
      this.recordDelivery({ messageId, sessionId, chatId, status: FAILED, reason: code, text })
      return { ok: false, error: code, message: AGENT_ERROR_TEXT[code] ?? '会话打不开。' }
    }
    const agent = result.agent
    if (agent === undefined || agent.session?.id !== sessionId) {
      this.recordDelivery({ messageId, sessionId, chatId, status: FAILED, reason: 'route-mismatch', text })
      return { ok: false, error: 'route-mismatch' }
    }
    const { createUserMessage } = await this.llm()
    // The provenance line is added HERE, after the user's text and before it is
    // wrapped, so a group message can never be mistaken for something the user
    // typed at the keyboard — and nothing the user types can forge it.
    const body = `${FEISHU_PROVENANCE_PREFIX}${String(senderOpenId ?? 'unknown')} @ ${String(chatId ?? 'unknown')}]\n${text}`
    const message = createUserMessage({ content: [{ type: 'text', text: body }], source: { kind: 'user' } })
    this.ctx.agents.withoutInitiator(() => agent.followup(message))
    // The user is at the phone as of now: the next question belongs there.
    this.noteOrigin(sessionId, 'feishu')
    log('deliver-accepted', { sessionId })
    let flushed = false
    try {
      flushed = await this.ctx.sessions.flush(agent.session)
    } catch (error) {
      log('deliver-flush-failed', { sessionId, detail: String(error && error.message) })
    }
    log('deliver-flushed', { sessionId, flushed })
    const row = this.groups.entryForSession(sessionId)
    this.recordDelivery({ messageId, sessionId, chatId, status: DELIVERED, text, sessionName: row?.name ?? sessionId })
    return { ok: true, sessionName: row?.name ?? sessionId, flushed }
  }

  /**
   * `probeDeliver` used to live here. It is gone on purpose: it could only ever
   * answer "yes", because the host's claim() removes the inbox row at the top of
   * the step — by the time a 15 s timeout could be probed, a delivered message is
   * gone from the queue whether it arrived or not, and "no" made the bridge tell
   * the user to re-send an instruction that had already run.
   *
   * The question it was trying to answer is now a recorded state: `uncertain` in
   * the delivery ledger (lib/deliverylog.js), which is never retried on its own.
   */

  async cancelTurn(sessionId) {
    const result = await this.ctx.sessionController.resolveAgent(sessionId)
    if (result.error !== undefined) return { ok: false, error: codeOf(result.error) }
    try {
      result.agent.cancel('feishu-stop', { keepInbox: true })
      log('cancel-requested', { sessionId })
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String(error && error.message) }
    }
  }

  /**
   * Run a HOST slash command against one session's agent.
   *
   * `ctx.commands.execute(agent, line, attachments, signal)` is the only path that
   * runs a command; it takes an Agent, so the bound session is reached through the
   * same resolveAgent() the other tools use. `undefined` means the registry has no
   * such command on this deployment — the caller turns that into one sentence, not
   * into a branch matrix.
   */
  async runHostCommand(sessionId, line, { timeoutMs = 120_000 } = {}) {
    const registry = this.ctx.get?.('commands')
    if (registry === undefined || typeof registry.execute !== 'function') {
      return { ok: false, error: 'no-command-service' }
    }
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
    if (resolved.error !== undefined) return { ok: false, error: codeOf(resolved.error) }
    const agent = resolved.agent
    if (agent === undefined || agent.session?.id !== sessionId) return { ok: false, error: 'route-mismatch' }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const execution = await registry.execute(agent, line, [], controller.signal)
      if (execution === undefined) return { ok: false, error: 'unknown-command' }
      const result = execution.result ?? {}
      if (result.kind === 'success') return { ok: true, text: String(result.text ?? '') }
      return { ok: false, error: 'command-failed', text: String(result.text ?? '') }
    } catch (error) {
      return { ok: false, error: 'command-threw', text: String(error && error.message) }
    } finally {
      clearTimeout(timer)
    }
  }

  async steer(sessionId, text) {
    const result = await this.ctx.sessionController.resolveAgent(sessionId)
    if (result.error !== undefined) return { ok: false, error: codeOf(result.error) }
    if (result.agent.status === 'idle') return { ok: false, error: '当前没有在跑的回合' }
    const { createUserMessage } = await this.llm()
    const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    this.ctx.agents.withoutInitiator(() => result.agent.steer(message))
    // A steer keeps the bare text (there is no sender to name), so the origin
    // classifier recognises it by remembering it for the event it will produce.
    while (this.injected.size >= ORIGIN_MEMORY_LIMIT) this.injected.delete(this.injected.keys().next().value)
    this.injected.set(text, true)
    this.noteOrigin(sessionId, 'feishu')
    log('steer-accepted', { sessionId })
    return { ok: true }
  }

  answerApproval(rid, outcome) {
    const entry = this.pending.get(rid)
    if (entry === undefined) return { ok: false, error: 'unknown-rid' }
    this.pending.delete(rid)
    // Only an explicit allow opens the gate; anything else settles as cancelled.
    entry.resolve({ outcome: outcome === 'allowed-once' ? 'allowed-once' : 'cancelled' })
    log('approval-answered', { rid, outcome: outcome === 'allowed-once' ? 'allowed-once' : 'cancelled' })
    this.writePending()
    return { ok: true }
  }
  answerQuestion(rid, answers) {
    const entry = this.pending.get(rid)
    if (entry === undefined) return { ok: false, error: 'unknown-rid' }
    // The desk decides — for every question this plugin opened, which is all of
    // them in production. A rid that only ever lived in `pending` (an older path,
    // or a test) settles the way it always did. Reporting success for a *closed*
    // question would let two answers reach the model.
    if (this.desk.get(rid) !== undefined) {
      const verdict = this.desk.resolve(rid, answers, CLOSED_BY.feishu)
      if (verdict.ok !== true) return { ok: false, error: 'closed' }
    }
    this.pending.delete(rid)
    entry.resolve({ answers })
    log('question-answered', { rid, by: CLOSED_BY.feishu })
    this.writePending()
    return { ok: true }
  }

  /**
   * Hand the question back to the host, so its own dialog owns it.
   *
   * ONE action, two triggers: the user pressed 「改回桌面作答」 on the bar, or the wait
   * ran out. Both are the same thing — we stop holding the question — so both settle
   * the waterfall with `QUESTION_HANDED_BACK`, patch the card with the same sentence,
   * and let the host draw its native dialog.
   *
   * The card is NOT voided: it keeps saying the question can still be answered, on
   * the desktop. Saying "已失效" here would describe a state that does not exist, and
   * the question is very much alive.
   * @param {string} rid
   * @param {'panel'|'timeout'} reason which trigger, for the log only.
   * @returns {{ok: true} | {ok: false, code: string}}
   */
  handbackQuestion(rid, reason) {
    const entry = this.pending.get(rid)
    if (entry === undefined) return { ok: false, code: 'closed' }
    // Mark first, settled second: the other order lets a stale card outlive the
    // question it belongs to. The desk entry is KEPT (marked handed-back), because
    // the question is still alive on the desktop — but indForSession skips it, so
    // the bar unmounts and cannot come back.
    this.desk.handBack(rid)
    this.pending.delete(rid)
    this.channel?.notify('question/closed', { rid, reason: 'handed-back' })
    this.writePending()
    entry.resolve(QUESTION_HANDED_BACK)
    log('question-handed-back', { rid, reason })
    return { ok: true }
  }

  // ---- relay -> plugin notifications

  onRelayEvent(name, data) {
    if (name === 'card/message') {
      const entry = this.cards.get(data.sessionId)
      if (entry !== undefined) this.saveCard(data.sessionId, data.chatId, data.messageId)
      return
    }
    log('relay-event-ignored', { name })
  }

  // ---- persistence

  persistGroups() {
    if (this.refuseGroupRouting === true) {
      log('groups-persist-refused', { kind: this.groups.loadedAs })
      return false
    }
    try {
      this.groups.persist()
      return true
    } catch (error) {
      log('groups-persist-failed', { detail: String(error && error.message) })
      return false
    }
  }

  saveCard(sessionId, chatId, messageId) {
    const key = `${sessionId}`
    const previous = this.cardsFile?.[key]
    this.cardsFile = this.cardsFile ?? {}
    this.cardsFile[key] = { chatId, messageId: messageId ?? previous?.messageId, updatedAt: Date.now() }
    try {
      writeState(this.state.cards, { version: 1, cards: this.cardsFile })
    } catch (error) {
      log('cards-persist-failed', { detail: String(error && error.message) })
    }
  }

  writePending() {
    const pending = [...this.pending.entries()].map(([rid, entry]) => ({
      rid, sessionId: entry.sessionId, questions: entry.questions, at: Date.now(),
    }))
    try {
      writeState(this.state.pending, { version: 1, pending })
    } catch (error) {
      log('pending-persist-failed', { detail: String(error && error.message) })
    }
  }

  /**
   * Startup reconciliation.
   *
   * `legacy` questions have no timeout path, so an unanswered question from a
   * previous run cannot be replayed — the only honest action is to say so in the
   * group and let the session ask again.
   */
  async reconcile() {
    const cards = readState(this.state.cards, (value) => (value !== null && typeof value === 'object' ? null : 'not an object'))
    if (cards.kind === CORRUPT) log('cards-corrupt', { detail: cards.detail })
    if (cards.kind !== ABSENT && cards.kind !== CORRUPT) {
      this.cardsFile = cards.value?.cards ?? {}
      for (const [sessionId, row] of Object.entries(this.cardsFile)) {
        const binding = this.groups.entryForSession(sessionId)
        if (binding === undefined) continue
        // The old card will never update again, so it is closed rather than
        // adopted: a card still reading "运行中" is a job the user waits on forever.
        this.channel?.notify('card/expire', {
          sessionId,
          chatId: row.chatId ?? binding.chatId,
          messageId: row.messageId,
        })
      }
      log('cards-reconciled', { count: Object.keys(this.cardsFile).length })
      this.cardsFile = {}
    } else {
      this.cardsFile = {}
    }

    const pending = readState(this.state.pending, (value) => (value !== null && typeof value === 'object' ? null : 'not an object'))
    if (pending.kind === CORRUPT) log('pending-corrupt', { detail: pending.detail })
    const rows = pending.kind === ABSENT || pending.kind === CORRUPT ? [] : (pending.value?.pending ?? [])
    if (rows.length > 0) {
      const byChat = new Map()
      for (const row of rows) {
        const binding = this.groups.entryForSession(row.sessionId)
        if (binding === undefined) continue
        byChat.set(binding.chatId, (byChat.get(binding.chatId) ?? 0) + 1)
      }
      for (const [chatId, count] of byChat) {
        this.channel?.notify('notice', {
          chatId,
          text: `上次有 ${count} 个问题没答完。桥重启过，那些问题已经失效了——让会话重新问一次就行。`,
        })
      }
      log('pending-reconciled', { count: rows.length })
    }
    try {
      writeState(this.state.pending, { version: 1, pending: [] })
    } catch { /* ignore */ }
  }
}

/** A one-line look at what a tool call is about to do, for the approval card. */
function toolArgsPreview(raw) {
  if (typeof raw !== 'string' || raw === '') return ''
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    return raw.slice(0, 120)
  }
  const first = value?.command ?? value?.file_path ?? value?.path ?? value?.description ?? value?.query ?? value?.url
  if (typeof first === 'string') return first.replace(/\s+/g, ' ').slice(0, 120)
  const keys = Object.keys(value ?? {})
  return keys.length === 0 ? '' : keys.slice(0, 4).join(', ')
}

/** The visible text of one queued inbox message: a plain string, or its text blocks. */
function inboxText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue }
    if (block?.type !== undefined && block.type !== 'text') continue
    if (typeof block?.text === 'string') parts.push(block.text)
  }
  return parts.join('')
}


/**
 * The name and version this plugin is actually running, read from its own
 * package.json.
 *
 * Both are written into the greeting so "which build am I talking to?" has an
 * answer in the chat. Reading the name from the manifest is the point: a rename
 * that leaves a string literal behind is exactly the bug this avoids.
 *
 * Deliberately NOT cached: a re-apply (plugin toggle) reuses this module, and a
 * cached identity then reports the version the process started with — which is
 * how the greeting said 0.2.2 after 0.2.3 had already been installed. One small
 * file read, once per group per start, is not worth that failure mode.
 */
export function bridgeIdentity() {
  let name = 'dsh-feishu'
  let version = '未知'
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8'))
    if (typeof pkg.name === 'string' && pkg.name !== '') name = pkg.name
    if (typeof pkg.version === 'string' && pkg.version !== '') version = pkg.version
  } catch { /* keep the defaults */ }
  return { name, version }
}

/** The version alone, for log lines that already say which side they are on. */
export function bridgeVersion() {
  return bridgeIdentity().version
}

/**
 * The startup / binding greeting.
 *
 * A bound row means this process started on top of an existing binding — the
 * chat has been here before, so the honest word is "restarted", not "online".
 * @param {{bound: boolean, name: string, packageName?: string, version?: string}} input
 */
export function greetingText({ bound, name, packageName = bridgeIdentity().name, version = bridgeIdentity().version }) {
  const who = `「${name}」`
  if (bound === true) {
    return `桥已重启 · ${packageName} ${version} · 接的是会话${who}。接着发指令就行，/help 看命令。`
  }
  return `桥已上线。这个群接的是会话${who}，直接发指令即可；/help 看命令。`
}

function codeOf(error) {
  if (error === null || error === undefined) return 'gateway/internal'
  if (typeof error === 'string') return error
  return String(error.code ?? error.data?.code ?? error.name ?? 'gateway/internal')
}

// ---------------------------------------------------------------- entry point

export function apply(ctx) {
  // Before anything reads the state directory: the plugin was renamed in 0.2.0,
  // and the old directory has to travel with it.
  const migration = migrateState()
  const state = files()
  try {
    fs.mkdirSync(state.root, { recursive: true })
  } catch { /* the spawn will fail loudly instead */ }
  logFile = state.log
  if (migration.migrated === true) {
    log('state-migrated', { from: migration.from, to: migration.to })
  } else if (migration.skipped === 'both-exist' || migration.skipped === 'rename-failed') {
    // Merging two live trees is worse than leaving them alone: say so and stop.
    log('state-migration-skipped', { reason: migration.skipped, from: migration.from, to: migration.to, detail: migration.detail })
  }

  const configPath = process.env.FEISHU_BRIDGE_CONFIG ?? state.config
  const config = readConfig(configPath)
  if (config === undefined) {
    // No credentials: the bridge stays off and DSH is untouched.
    log('config-missing', { path: configPath })
    return
  }

  // Shape self-check: a renamed or removed host API must close the feature and
  // say so, not degrade into a bridge that silently stops pushing cards.
  const missing = []
  if (typeof ctx.sessionController?.resolveAgent !== 'function') missing.push('sessionController.resolveAgent')
  if (typeof ctx.agents?.withoutInitiator !== 'function') missing.push('agents.withoutInitiator')
  if (typeof ctx.sessions?.flush !== 'function') missing.push('sessions.flush')
  if (typeof ctx.sessionController?.list !== 'function') missing.push('sessionController.list')
  if (missing.length > 0) {
    log('api-shape-mismatch', { missing })
    return
  }

  const bridge = new Bridge(ctx, config, configPath)
  // Registered here rather than in start(): the badge is about the binding table,
  // which exists even while the relay is restarting or an instance lock is busy.
  const disposeIndicator = bridge.registerIndicatorRoute()
  const disposeQuestionRoute = bridge.registerQuestionRoute()
  void bridge.start().catch((error) => log('start-failed', { detail: String(error && error.stack) }))
  ctx.effect(() => () => {
    log('plugin-disposing')
    // No question may outlive the plugin: an entry that stays open is a panel
    // nobody can close, and on the next load nobody knows it was there.
    const orphans = bridge.desk.closeAll(CLOSED_BY.disposed)
    for (const orphan of orphans) log('question-orphaned', { rid: orphan.rid, reason: CLOSED_BY.disposed })
    bridge.stop()
    if (typeof disposeQuestionRoute === 'function') {
      try { disposeQuestionRoute() } catch { /* the carrier is going away anyway */ }
    }
    if (typeof disposeIndicator === 'function') {
      try { disposeIndicator() } catch { /* the carrier is going away anyway */ }
    }
  })
}

/** Internals exposed for tests only: no production path imports this. */
export const __test = { Bridge, codeOf, lockName, AGENT_ERROR_TEXT, bridgeVersion, bridgeIdentity, greetingText, migrateState, INDICATOR_PATH, QUESTION_PATH, QUESTION_HANDBACK_PATH, QUESTION_TIMEOUT_MS }
