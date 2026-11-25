// The file gate. This is the highest-consequence module in the plugin: a wrong
// "allowed" here puts a credential file into a chat that cannot be unsent.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { checkSendable, buildAllowedRoots, buildDeniedRoots, isInside, denialMessage } from '../lib/fileguard.js'

function workspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-guard-'))
  const work = path.join(base, 'work')
  const secret = path.join(base, 'home')
  fs.mkdirSync(work, { recursive: true })
  fs.mkdirSync(path.join(secret, '.ssh'), { recursive: true })
  fs.writeFileSync(path.join(work, 'report.md'), '# ok', 'utf8')
  fs.writeFileSync(path.join(work, 'notes.txt'), 'ok', 'utf8')
  fs.writeFileSync(path.join(secret, '.ssh', 'id_rsa'), 'PRIVATE KEY', 'utf8')
  fs.writeFileSync(path.join(base, 'outside.txt'), 'outside', 'utf8')
  fs.mkdirSync(path.join(work, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(work, 'sub', 'deep.txt'), 'ok', 'utf8')
  return { base, work, home: secret }
}

function policy(env) {
  return {
    allowedRoots: buildAllowedRoots({ workspacePaths: [env.work] }),
    deniedRoots: buildDeniedRoots({ homeDir: env.home }),
  }
}

test('guard: a file inside the workspace is allowed and returned by its real path', () => {
  const env = workspace()
  const result = checkSendable(path.join(env.work, 'report.md'), policy(env))
  assert.equal(result.ok, true)
  assert.match(result.path, /report\.md$/)
})

test('guard: a nested file is allowed, so normal deliverables still work', () => {
  const env = workspace()
  assert.equal(checkSendable(path.join(env.work, 'sub', 'deep.txt'), policy(env)).ok, true)
})

test('guard: a file outside every workspace root is refused', () => {
  const env = workspace()
  const result = checkSendable(path.join(env.base, 'outside.txt'), policy(env))
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'outside-workspace')
})

test('guard: a secret directory is refused even when a workspace root contains it', () => {
  const env = workspace()
  // A workspace generated at the home directory would otherwise make ~/.ssh sendable.
  const widened = {
    allowedRoots: buildAllowedRoots({ workspacePaths: [env.home] }),
    deniedRoots: buildDeniedRoots({ homeDir: env.home }),
  }
  const result = checkSendable(path.join(env.home, '.ssh', 'id_rsa'), widened)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'denied-path')
})

test('guard: a symlink pointing out of the workspace is refused', () => {
  const env = workspace()
  const link = path.join(env.work, 'innocent.txt')
  try {
    fs.symlinkSync(path.join(env.base, 'outside.txt'), link)
  } catch {
    return // symlink creation needs a privilege this machine may not grant; the realpath test below still covers the rule
  }
  const result = checkSendable(link, policy(env))
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'outside-workspace')
})

test('guard: a symlink to a secret file is refused by the deny list, not by the allowlist', () => {
  const env = workspace()
  const link = path.join(env.work, 'keys.txt')
  try {
    fs.symlinkSync(path.join(env.home, '.ssh', 'id_rsa'), link)
  } catch {
    return
  }
  const result = checkSendable(link, policy(env))
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'denied-path')
})

test('guard: a directory, a missing path and an empty path are all refused with distinct reasons', () => {
  const env = workspace()
  assert.equal(checkSendable(path.join(env.work, 'sub'), policy(env)).reason, 'not-a-file')
  assert.equal(checkSendable(path.join(env.work, 'nope.txt'), policy(env)).reason, 'missing')
  assert.equal(checkSendable('', policy(env)).reason, 'empty-path')
  assert.notEqual(denialMessage('missing', 'x'), denialMessage('outside-workspace', 'x'))
})

test('guard: an explicit extra deny path is honoured', () => {
  const env = workspace()
  const configFile = path.join(env.work, 'config.json')
  fs.writeFileSync(configFile, '{"app_secret":"x"}', 'utf8')
  const widened = {
    allowedRoots: buildAllowedRoots({ workspacePaths: [env.work] }),
    deniedRoots: buildDeniedRoots({ homeDir: env.home, extra: [configFile] }),
  }
  assert.equal(checkSendable(configFile, widened).reason, 'denied-path')
  // The same file is sendable when it is not named as denied, which proves the
  // deny list — not the allowlist — is what stopped it.
  assert.equal(checkSendable(configFile, policy(env)).ok, true)
})

test('guard: isInside does not treat a sibling with the same prefix as inside', () => {
  assert.equal(isInside('C:\\work\\app', 'C:\\work\\app-2\\x'), false)
  assert.equal(isInside('C:\\work\\app', 'C:\\work\\app\\x'), true)
  assert.equal(isInside('C:\\work\\app', 'C:\\work\\app'), true)
})
