// Mode-default tests: the one thing a missing flag must never do is silently
// turn the bridge into a mock, because then "the bot does not answer" looks
// exactly like a Feishu outage.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RELAY = path.join(HERE, '..', 'bridge', 'relay.mjs')

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-default-'))
  fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify({
    app_id: 'cli_test', app_secret: 'secret-test', allowed_open_ids: ['ou_owner'], owner_open_id: 'ou_owner',
  })}\n`, 'utf8')
  return dir
}

/** Run the relay until it exits or the deadline passes, collecting stderr. */
function run(args, dir, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RELAY, ...args], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', FEISHU_BRIDGE_STATE: dir, FEISHU_BRIDGE_CONFIG: path.join(dir, 'config.json') },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const timer = setTimeout(() => {
      child.kill()
      resolve({ code: 'timeout', stderr })
    }, timeoutMs)
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolve({ code, stderr })
    })
    child.stdin.end()
  })
}

test('the relay defaults to the real Feishu client, never the mock', async () => {
  const dir = scratch()
  const result = await run([], dir)
  assert.doesNotMatch(result.stderr, /MOCK-MODE/, 'a missing flag must not fall back to the mock client')
  assert.doesNotMatch(result.stderr, /mock-start/)
  // Two things learned the hard way, so do not re-assert either:
  //  * the exit code is environmental (SDK present → connect error, absent →
  //    module-not-found, stdin closed early → clean exit), and
  //  * `ws-connected` / `ready` are NOT proof of a valid credential: Feishu
  //    completes the long-connection handshake for a bogus app_id, which is why
  //    the live bridge can look "ready" and still fail on the first real send.
  // What must hold regardless: if it reports ready at all, it is the REAL client.
  const ready = result.stderr.match(/"event":"ready"[^\n]*/)
  if (ready !== null) assert.match(ready[0], /"feishu":"real"/, 'ready must name the real client, never a mock')
})

test('the mock client announces itself loudly when it is selected', async () => {
  const dir = scratch()
  const result = await run(['--host=mock', '--feishu=mock', '--fast=true'], dir, 4000)
  assert.match(result.stderr, /MOCK-MODE/, 'a mock run must be unmistakable in the log')
  assert.match(result.stderr, /ready/)
})

test('a missing config is fatal and does not retry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-nocfg-'))
  const result = await run(['--feishu=mock'], dir)
  assert.equal(result.code, 2, 'exit code 2 means "config problem", which the plugin must not restart')
  assert.match(result.stderr, /config-missing/)
})
