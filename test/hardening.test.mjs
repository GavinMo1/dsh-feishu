// The five hardening items a stranger installing this repo needs: a `/status` that
// admits a flapping link, a config file other accounts cannot read, an allowlist
// failure that says where to look, an instance lock whose unix branch is actually
// covered, and a log that does not grow forever.
//
// Each case is here because the thing it tests used to be either invisible or
// untested — not because a bug was reported.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.FEISHU_BRIDGE_STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-hardening-'))

const { appendLog, acquireInstanceLock, tightenConfigMode, lockEndpoint } = await import('../index.js')

/** The link verdict is the whole of A4: a boolean nobody can own, so answer with events. */
test('CASE link: connected means the last thing heard was a connect', async () => {
  console.log('CASE link: connected means the last thing heard was a connect')
  const { linkVerdict } = await import('../bridge/feishu.mjs')
  // Never connected: not "connected", and the caller can say so instead of guessing.
  assert.deepEqual(linkVerdict({}, 1000), {
    connected: false, everConnected: false, reconnects: 0, disconnectedAt: 0, downForMs: 0, lastError: '',
  })
  // Up.
  assert.equal(linkVerdict({ connectedAt: 500, disconnectedAt: 0, reconnects: 0 }, 900).connected, true)
  // Dropped at 800, never came back: down for the 200ms since.
  const down = linkVerdict({ connectedAt: 500, disconnectedAt: 800, reconnects: 2 }, 1000)
  assert.equal(down.connected, false)
  assert.equal(down.downForMs, 200)
  assert.equal(down.reconnects, 2, 'the count is the only trace of two processes kicking each other')
  // The flap: it reconnected at 900, so it is up again — and the count stayed.
  const flapped = linkVerdict({ connectedAt: 900, disconnectedAt: 800, reconnects: 3 }, 1000)
  assert.equal(flapped.connected, true)
  assert.equal(flapped.reconnects, 3)
  assert.equal(flapped.disconnectedAt, 800, 'the last drop is still reported')
})

/** A5: the file holds app_secret in clear text and nobody ever tightened it. */
test('CASE config: a world-readable config.json is tightened, and stays that way', async () => {
  console.log('CASE config: a world-readable config.json is tightened, and stays that way')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-config-'))
  const file = path.join(root, 'config.json')
  fs.writeFileSync(file, '{"app_secret":"x"}')
  if (process.platform === 'win32') {
    // Windows ACLs come from %LOCALAPPDATA% and already exclude other accounts; a
    // chmod there would be a no-op that looks like a guarantee.
    assert.equal(tightenConfigMode(file, 'win32'), false)
    return
  }
  fs.chmodSync(file, 0o644)
  assert.equal(tightenConfigMode(file, 'linux'), true, 'a group/other-readable file is tightened')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(tightenConfigMode(file, 'linux'), false, 'already tight: nothing to do, nothing logged')
})

/** A2: an empty allowlist exits 2 and must say where the open_id can be found. */
test('CASE allowlist: the refusal points at the log line that has the answer', async () => {
  console.log('CASE allowlist: the refusal points at the log line that has the answer')
  const source = fs.readFileSync(new URL('../bridge/relay.mjs', import.meta.url), 'utf8')
  const hint = source.slice(source.indexOf('allowed_open_ids is empty'), source.indexOf('allowed_open_ids is empty') + 400)
  assert.match(hint, /bridge\.log/, 'the message must name the file')
  assert.match(hint, /"event":"denied"/, 'and the exact event it should grep for')
  assert.match(hint, /openId/, 'and the field inside that line')
})

/** A6: the unix branch had zero coverage. Both halves of it are exercised here. */
test('CASE lock: a second instance on the same socket is refused', { skip: process.platform === 'win32' ? 'unix sockets are POSIX-only; the named-pipe half runs below' : false }, async () => {
  console.log('CASE lock: a second instance on the same socket is refused')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-lock-'))
  const first = await acquireInstanceLock('probe', root, { platform: 'linux' })
  assert.equal(first.ok, true, 'the first instance takes the lock')
  assert.equal(fs.existsSync(path.join(root, 'probe.sock')), true, 'and it is a socket in the state directory, not a pipe')
  // Same name, same directory, second process: the kernel owns the socket, so this
  // is the case that produces "two bridges delivering every message twice".
  const second = await acquireInstanceLock('probe', root, { platform: 'linux' })
  assert.equal(second.ok, false)
  assert.equal(second.detail, 'EADDRINUSE', 'a LIVE socket is refused, not unlinked')
  first.server.close()
})

test('CASE lock: a socket file left by a dead process is taken over', { skip: process.platform === 'win32' ? 'unix sockets are POSIX-only' : false }, async () => {
  console.log('CASE lock: a socket file left by a dead process is taken over')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-lock-stale-'))
  const socketPath = path.join(root, 'probe.sock')
  // A plain file is exactly what a crashed process leaves behind: `listen` says
  // EADDRINUSE, and only a refused connect proves nobody is behind it.
  fs.writeFileSync(socketPath, '')
  const result = await acquireInstanceLock('probe', root, { platform: 'linux' })
  assert.equal(result.ok, true, 'the stale lock is probed, unlinked, and retaken')
  result.server.close()
})

test('CASE lock: the platform decides the endpoint, and that choice is a value', () => {
  console.log('CASE lock: the platform decides the endpoint, and that choice is a value')
  // `listen()` accepts ANY string on Windows (it opens a pipe with that name), so
  // calling it cannot tell the two branches apart — the endpoint is the observable
  // difference, and naming it is what makes the unix branch testable off-POSIX.
  // The old implementation had the conditional inline, so this case could not exist.
  assert.equal(lockEndpoint('feishu-x', '/tmp/state', 'win32'), '\\\\.\\pipe\\feishu-x')
  assert.equal(lockEndpoint('feishu-x', '/tmp/state', 'linux'), path.join('/tmp/state', 'feishu-x.sock'))
  assert.equal(lockEndpoint('feishu-x', '/tmp/state', 'darwin'), path.join('/tmp/state', 'feishu-x.sock'))
})

/** Item 6: the log records open_id and chat_id, and only ever grew. */
test('CASE log: bridge.log rolls over at 2 MB and keeps one generation', async () => {
  console.log('CASE log: bridge.log rolls over at 2 MB and keeps one generation')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-log-'))
  const file = path.join(root, 'bridge.log')
  fs.writeFileSync(file, '')
  assert.equal(appendLog(file, 'small line\n'), false, 'under the ceiling: nothing rotates')
  // Just over 2 MB in one chunk: the append happens first, then the roll.
  assert.equal(appendLog(file, `${'x'.repeat(2 * 1024 * 1024)}\n`), true)
  assert.equal(fs.existsSync(file), false, 'the live file was moved aside')
  assert.equal(fs.existsSync(`${file}.1`), true)
  assert.ok(fs.statSync(`${file}.1`).size > 2 * 1024 * 1024, 'the rotated generation holds the fat chunk')
  // The next write starts a fresh file rather than reopening the old one.
  assert.equal(appendLog(file, 'after\n'), false)
  assert.equal(fs.readFileSync(file, 'utf8'), 'after\n')
  // One generation only: a second roll replaces the first instead of piling up.
  assert.equal(appendLog(file, `${'y'.repeat(2 * 1024 * 1024)}\n`), true)
  const rotated = fs.readFileSync(`${file}.1`, 'utf8')
  assert.match(rotated, /y{100}/, 'bridge.log.1 now holds the second generation')
  assert.doesNotMatch(rotated, /x{100}/, 'the first generation was replaced, not appended to')
})
