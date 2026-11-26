// The bridge's Feishu client: the credential probe, the three-state chat probe,
// and the SDK logger that must not write to stdout.
//
// Everything here runs without a socket: the real client takes an injected
// transport (`__base`) of the same shape as the SDK client, so the verdict
// paths are exercised exactly as production runs them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import {
  CHAT_GONE_CODES,
  assertAckEmoji,
  chatAliveVerdict,
  createFeishu,
  createStderrSdkLogger,
  credentialStopVerdict,
  feishuErrorCode,
  normalizeInbound,
  resourceBuffer,
  sniffExtension,
  attachmentName,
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
          update: async (payload) => {
            calls.push({ kind: 'chat.update', payload })
            if (overrides.chatUpdate !== undefined) return overrides.chatUpdate(payload)
            return { code: 0, data: {} }
          },
        },
        messageReaction: {
          create: async (payload) => {
            calls.push({ kind: 'messageReaction.create', payload })
            if (overrides.react !== undefined) return overrides.react(payload)
            return { data: { reaction_id: 're_1' } }
          },
          delete: async (payload) => {
            calls.push({ kind: 'messageReaction.delete', payload })
            if (overrides.unreact !== undefined) return overrides.unreact(payload)
            return { code: 0 }
          },
        },
        messageResource: {
          get: async (payload) => {
            calls.push({ kind: 'messageResource.get', payload })
            const stream = overrides.resource !== undefined ? overrides.resource(payload) : Readable.from([Buffer.from('canned')])
            // The SDK wrapper resolves `getReadableStream()` to the HTTP response.
            return { getReadableStream: async () => stream }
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

test('reactions: the real client adds and removes one acknowledgement', async () => {
  const { client, calls } = realClient()
  const added = await client.react('om_1', 'Typing')
  assert.equal(added.reactionId, 're_1')
  const create = calls.find((call) => call.kind === 'messageReaction.create')
  assert.deepEqual(create.payload.path, { message_id: 'om_1' })
  assert.deepEqual(create.payload.data, { reaction_type: { emoji_type: 'Typing' } })
  await client.unreact('om_1', 're_1')
  const removed = calls.find((call) => call.kind === 'messageReaction.delete')
  assert.deepEqual(removed.payload.path, { message_id: 'om_1', reaction_id: 're_1' })
})

test('reactions: a misspelled emoji is refused before the request goes out', async () => {
  const { client, calls } = realClient()
  for (const wrong of ['typing', 'Checkmark', 'CrossMarked', 'OK', '']) {
    await assert.rejects(() => client.react('om_1', wrong), /not an acknowledgement emoji/)
  }
  assert.equal(calls.some((call) => call.kind === 'messageReaction.create'), false)
  // The three documented keys are accepted.
  for (const right of ['Typing', 'CheckMark', 'CrossMark']) await client.react('om_1', right)
  assert.equal(calls.filter((call) => call.kind === 'messageReaction.create').length, 3)
})

test('reactions: the mock client records add and remove', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-mock-'))
  const client = createFeishu({ mode: 'mock', mockDir: dir })
  const { reactionId } = await client.react('om_9', 'CheckMark')
  assert.equal(client.dump().reactions.length, 1)
  await client.unreact('om_9', reactionId)
  assert.equal(client.dump().reactions.length, 0)
  await assert.rejects(() => client.react('om_9', 'nope'), /not an acknowledgement emoji/)
})

test('inbound: a merged-forward message says what it is, not a bare type name', () => {
  const normalized = normalizeInbound({
    message: { message_id: 'om_mf', chat_id: 'oc_1', message_type: 'merge_forward', content: 'Merged and Forwarded Message' },
  })
  // Only the prefix is asserted: the wording can change, the fact that the model
  // gets a sentence instead of "[merge_forward]" cannot.
  assert.ok(normalized.text.startsWith('[合并转发]'))
})

test('resourceBuffer: every shape the SDK can hand back becomes one Buffer', async () => {
  assert.equal((await resourceBuffer(Buffer.from('abc'))).toString(), 'abc')
  assert.equal((await resourceBuffer({ buffer: Buffer.from('xyz') })).toString(), 'xyz')
  const bytes = new Uint8Array([97, 98])
  assert.equal((await resourceBuffer({ arrayBuffer: async () => bytes.buffer })).toString(), 'ab')
  assert.equal((await resourceBuffer({ stream: Readable.from([Buffer.from('p'), Buffer.from('q')]) })).toString(), 'pq')
  await assert.rejects(() => resourceBuffer({ stream: 42 }), /无法识别/)
  await assert.rejects(() => resourceBuffer({ stream: Readable.from([]) }), /空内容/)
})

test('resourceBuffer: a content-length that disagrees with the bytes is reported', async () => {
  const logged = []
  const stream = Readable.from([Buffer.from('short')])
  stream.headers = { 'content-length': '500' }
  const buffer = await resourceBuffer({ stream }, { log: (event, detail) => logged.push({ event, detail }), messageId: 'om_1' })
  assert.equal(buffer.toString(), 'short', 'the bytes we actually got are what the caller keeps')
  assert.equal(logged[0].event, 'resource-length-mismatch')
  assert.equal(logged[0].detail.bytes, 5)
  assert.equal(logged[0].detail.declared, 500)
})

test('download: the real client returns a STREAM, never a Buffer in a stream-shaped hole', async () => {
  const { client, calls } = realClient({
    resource: () => Readable.from([Buffer.from('image-bytes')]),
  })
  const result = await client.downloadResource({ messageId: 'om_1', fileKey: 'k', type: 'image', name: 'a.png' })
  assert.equal(typeof result.stream.pipe, 'function', 'a stream, so the caller must drain it')
  assert.equal(result.buffer, undefined, 'and not something that looks like bytes')
  assert.equal((await resourceBuffer(result)).toString(), 'image-bytes')
  const get = calls.find((call) => call.kind === 'messageResource.get')
  assert.deepEqual(get.payload.path, { message_id: 'om_1', file_key: 'k' })
})

test('download: the mock client returns a stream too, so this path is testable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-mock-'))
  const client = createFeishu({ mode: 'mock', mockDir: dir })
  const result = await client.downloadResource({ messageId: 'om_9', fileKey: 'fk', type: 'image', name: 'a.png' })
  assert.equal(typeof result.stream.pipe, 'function')
  assert.equal((await resourceBuffer(result)).toString(), 'mock-resource:fk:image')
})

test('rename: the real client sends only the new name', async () => {
  const { client, calls } = realClient()
  const result = await client.updateChat('oc_1', { name: '新群名' })
  assert.deepEqual(result, { ok: true })
  const update = calls.find((call) => call.kind === 'chat.update')
  assert.deepEqual(update.payload, { path: { chat_id: 'oc_1' }, data: { name: '新群名' } })
})

test('rename: the mock client renames its own chat and refuses an unknown one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-mock-'))
  const client = createFeishu({ mode: 'mock', mockDir: dir })
  const chat = await client.createChat({ name: 'DSH · 统筹', ownerOpenId: 'ou_1' })
  assert.deepEqual(await client.updateChat(chat.chatId, { name: '改名了' }), { ok: true })
  assert.equal(client.dump().chats[0].name, '改名了')
  await assert.rejects(() => client.updateChat('oc_nope', { name: 'x' }), (error) => error.code === 232006)
})

// --- 0.1.8.x: the extension comes from the bytes --------------------------------

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const GIF_BYTES = Buffer.from('GIF89a------', 'latin1')
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([0x24, 0x00, 0x00, 0x00]), Buffer.from('WEBPVP8 ', 'latin1')])
const UNKNOWN_BYTES = Buffer.from('just some bytes that are not an image', 'utf8')

test('sniff: the four shapes a Feishu image actually arrives in', () => {
  assert.equal(sniffExtension(PNG_BYTES), '.png')
  assert.equal(sniffExtension(JPEG_BYTES), '.jpg')
  assert.equal(sniffExtension(GIF_BYTES), '.gif')
  assert.equal(sniffExtension(WEBP_BYTES), '.webp')
  assert.equal(sniffExtension(UNKNOWN_BYTES), undefined)
})

test('attachmentName: a WebP body called .png is written as .webp', () => {
  const named = attachmentName({ name: 'image.png', contentType: 'image/png', bytes: WEBP_BYTES })
  assert.equal(named.fileName, 'image.webp')
  assert.equal(named.extension, '.webp')
  assert.equal(named.source, 'magic', 'bytes beat both the header and the name')
  assert.equal(named.mismatched, true)
})

test('attachmentName: a declared extension that agrees is left alone', () => {
  const named = attachmentName({ name: 'shot.png', contentType: 'image/png', bytes: PNG_BYTES })
  assert.equal(named.fileName, 'shot.png')
  assert.equal(named.mismatched, false)
})

test('attachmentName: unrecognised bytes keep the sender’s name; only a nameless file gets .bin', () => {
  // content-type no longer names anything — it is recorded, never obeyed.
  const notes = attachmentName({ name: 'notes.txt', contentType: 'text/plain', bytes: UNKNOWN_BYTES })
  assert.equal(notes.fileName, 'notes.txt', 'a text file must not become notes.bin')
  assert.equal(notes.source, 'declared')
  assert.equal(notes.mismatched, false)
  assert.equal(notes.contentType, 'text/plain')

  const lying = attachmentName({ name: 'notes.txt', contentType: 'image/webp', bytes: UNKNOWN_BYTES })
  assert.equal(lying.fileName, 'notes.txt', 'a header that disagrees changes nothing but the log')
  assert.equal(lying.headerAgrees, false)

  const nameless = attachmentName({ name: 'blob', bytes: UNKNOWN_BYTES })
  assert.equal(nameless.fileName, 'blob.bin')
  assert.equal(nameless.extension, '.bin')
  assert.equal(nameless.source, 'fallback')
})

test('attachmentName: a .png that is really a JPEG becomes .jpg', () => {
  const named = attachmentName({ name: 'photo.png', contentType: 'image/png', bytes: JPEG_BYTES })
  assert.equal(named.fileName, 'photo.jpg')
  assert.equal(named.mismatched, true, 'and the disagreement is reported')
  assert.equal(named.headerAgrees, false, 'the header lied as well')
})

test('attachmentName: unsafe characters in the stem are replaced', () => {
  const named = attachmentName({ name: 'my photo (1).png', bytes: PNG_BYTES })
  assert.equal(named.fileName, 'my_photo__1_.png')
})
