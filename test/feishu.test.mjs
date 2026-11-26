// The bridge's Feishu client: the credential probe, the three-state chat probe,
// and the SDK logger that must not write to stdout.
//
// Everything here runs without a socket: the real client takes an injected
// transport (`__base`) of the same shape as the SDK client, so the verdict
// paths are exercised exactly as production runs them.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  CHAT_GONE_CODES,
  chatAliveVerdict,
  createFeishu,
  createStderrSdkLogger,
  credentialStopVerdict,
  feishuErrorCode,
  tokenVerdict,
  verifyCredentialWith,
} from '../bridge/feishu.mjs'

/** A transport shaped like the SDK client, with one canned behaviour per call. */
function realClient(overrides = {}) {
  const calls = []
  const base = {
    im: {
      v1: {
        chat: {
          get: async (params) => {
            calls.push({ kind: 'chat.get', params })
            if (overrides.chatGet !== undefined) return overrides.chatGet(params)
            return { data: { chat_status: 'active' } }
          },
        },
      },
    },
    request: async (payload) => {
      calls.push({ kind: 'request', payload })
      if (overrides.request !== undefined) return overrides.request(payload)
      return { code: 0, tenant_access_token: 't-canned' }
    },
  }
  if (overrides.request === 'absent') delete base.request
  const client = createFeishu({ mode: 'real', appId: 'cli_test', appSecret: 'secret', __base: base })
  return { client, calls }
}

const rateLimited = () => {
  const error = new Error('Request failed with status code 400')
  error.response = { data: { code: 99991400, msg: 'request trigger frequency limit' } }
  return error
}

test('chat probe: only the three "gone" codes mean gone', () => {
  assert.deepEqual([...CHAT_GONE_CODES], [232006, 232011, 99992356])
  assert.equal(chatAliveVerdict({ status: 'active' }), true)
  assert.equal(chatAliveVerdict({ status: undefined }), true)
  assert.equal(chatAliveVerdict({ status: 'dissolved' }), false)
  for (const code of CHAT_GONE_CODES) assert.equal(chatAliveVerdict({ error: { response: { data: { code } } } }), false)
  // Rate limit / permission / network: NOT a verdict.
  assert.equal(chatAliveVerdict({ error: rateLimited() }), null)
  assert.equal(chatAliveVerdict({ error: { response: { data: { code: 1663 } } } }), null)
  assert.equal(chatAliveVerdict({ error: new Error('socket hang up') }), null)
})

test('chat probe: the error code is found in every shape the SDK throws', () => {
  assert.equal(feishuErrorCode({ response: { data: { code: 232006 } } }), 232006)
  assert.equal(feishuErrorCode({ data: { code: 232011 } }), 232011)
  assert.equal(feishuErrorCode({ code: 99992356 }), 99992356)
  assert.equal(feishuErrorCode(new Error('boom')), undefined)
})

test('real client: a rate limit leaves the chat "unknown", 232006 says it is gone', async () => {
  const limited = realClient({ chatGet: () => { throw rateLimited() } })
  assert.equal(await limited.client.chatAlive('oc_1'), null)

  const gone = realClient({ chatGet: () => { throw { response: { data: { code: 232006, msg: 'chat not found' } } } } })
  assert.equal(await gone.client.chatAlive('oc_1'), false)

  const dissolved = realClient({ chatGet: () => ({ data: { chat_status: 'dissolved' } }) })
  assert.equal(await dissolved.client.chatAlive('oc_1'), false)

  const alive = realClient({ chatGet: () => ({ data: { chat_status: 'active' } }) })
  assert.equal(await alive.client.chatAlive('oc_1'), true)
})

test('credential probe: a bad secret is rejected, a network blip is only unreachable', async () => {
  const good = realClient({ request: () => ({ code: 0, tenant_access_token: 't-1' }) })
  assert.deepEqual(await good.client.verifyCredentials(), { ok: true, kind: 'verified' })
  const payload = good.calls.find((call) => call.kind === 'request').payload
  assert.match(payload.url, /tenant_access_token\/internal$/)
  assert.equal(payload.data.app_id, 'cli_test')

  const badSecret = realClient({ request: () => ({ code: 10014, msg: 'app secret invalid' }) })
  const rejected = await badSecret.client.verifyCredentials()
  assert.equal(rejected.ok, false)
  assert.equal(rejected.kind, 'rejected')
  assert.match(rejected.detail, /10014/)
  assert.match(rejected.detail, /app secret invalid/)

  const noToken = realClient({ request: () => ({ code: 0 }) })
  assert.equal((await noToken.client.verifyCredentials()).kind, 'rejected')

  const offline = realClient({ request: () => { throw new Error('getaddrinfo ENOTFOUND open.feishu.cn') } })
  const unreachable = await offline.client.verifyCredentials()
  assert.equal(unreachable.kind, 'unreachable')
  assert.match(unreachable.detail, /ENOTFOUND/)

  const noRequest = realClient({ request: 'absent' })
  assert.equal((await noRequest.client.verifyCredentials()).kind, 'unreachable')
})

test('credential verdicts: only a rejected credential is non-retryable', () => {
  assert.equal(credentialStopVerdict(undefined), undefined)
  assert.equal(credentialStopVerdict({ ok: true, kind: 'verified' }), undefined)
  assert.deepEqual(credentialStopVerdict({ ok: false, kind: 'rejected', detail: 'x' }), { auth: true, reason: 'credential-invalid' })
  assert.deepEqual(credentialStopVerdict({ ok: false, kind: 'unreachable', detail: 'x' }), { auth: false, reason: 'credential-unreachable' })
})

test('token verdict: the raw response shapes are classified the same way', () => {
  assert.equal(tokenVerdict({ code: 0, tenant_access_token: 't' }).ok, true)
  assert.equal(tokenVerdict({ data: { code: 0, tenant_access_token: 't' } }).ok, true)
  assert.equal(tokenVerdict({ data: { code: 10014, msg: 'bad' } }).kind, 'rejected')
  assert.equal(tokenVerdict({ code: 'not-a-number' }).kind, 'rejected')
})

test('verifyCredentialWith: a thrown probe is unreachable, never a credential verdict', async () => {
  assert.deepEqual(await verifyCredentialWith(async () => ({ code: 0, tenant_access_token: 't' })), { ok: true, kind: 'verified' })
  assert.equal((await verifyCredentialWith(async () => { throw new Error('timeout') })).kind, 'unreachable')
})

test('the SDK logger writes to stderr, never to stdout', () => {
  const out = []
  const err = []
  const stdoutWrite = process.stdout.write
  const stderrWrite = process.stderr.write
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true }
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true }
  try {
    const logger = createStderrSdkLogger()
    logger.info('[info]:', ['ws', 'client ready'])
    logger.error('boom')
  } finally {
    process.stdout.write = stdoutWrite
    process.stderr.write = stderrWrite
  }
  assert.equal(out.length, 0, 'stdout is the NDJSON channel and must stay clean')
  assert.equal(err.length, 2)
  const line = JSON.parse(err[0])
  assert.equal(line.side, 'sdk')
  assert.equal(line.level, 'info')
  assert.match(err[0], /client ready/)
})
