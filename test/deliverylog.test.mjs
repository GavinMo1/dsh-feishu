// The delivery ledger: three states, a bound, and the rule that `uncertain` is
// never replayed without a human saying so twice.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  DELIVERED, FAILED, UNCERTAIN, MAX_ENTRIES, MAX_AGE_MS,
  appendEntry, describeEntry, isDeliveryState, makeEntry, retryVerdict, toList,
} from '../lib/deliverylog.js'

test('ledger: the three states are the only states', () => {
  assert.deepEqual([DELIVERED, FAILED, UNCERTAIN], ['delivered', 'failed', 'uncertain'])
  assert.equal(isDeliveryState('delivered'), true)
  assert.equal(isDeliveryState('lost'), false)
  // An unknown status is recorded as uncertain, never as a success.
  assert.equal(makeEntry({ messageId: 'om_1', status: 'weird' }).status, UNCERTAIN)
})

test('ledger: a host confirmation is delivered, an explicit failure is failed', () => {
  assert.equal(makeEntry({ messageId: 'om_1', status: DELIVERED }).status, 'delivered')
  assert.equal(makeEntry({ messageId: 'om_2', status: FAILED, reason: 'session/writer-held' }).reason, 'session/writer-held')
})

test('ledger: entries are newest-first, bounded, and a repeat id replaces its row', () => {
  const now = Date.now()
  let list = []
  for (let index = 0; index < MAX_ENTRIES + 5; index += 1) {
    list = appendEntry(list, makeEntry({ messageId: `om_${index}`, status: DELIVERED, at: now }), { now })
  }
  assert.equal(list.length, MAX_ENTRIES, 'the bound holds')
  assert.equal(list[0].messageId, `om_${MAX_ENTRIES + 4}`, 'newest first')
  const replaced = appendEntry(list, makeEntry({ messageId: `om_${MAX_ENTRIES + 4}`, status: FAILED }))
  assert.equal(replaced.length, MAX_ENTRIES, 'a repeat id does not grow the list')
  assert.equal(replaced[0].status, FAILED)
})

test('ledger: a retry is allowed for failed, refused for delivered, forced for uncertain', () => {
  const text = 'did the thing'
  assert.deepEqual(retryVerdict(makeEntry({ messageId: 'a', status: FAILED, text })), { ok: true })
  assert.deepEqual(retryVerdict(makeEntry({ messageId: 'b', status: DELIVERED, text })), { ok: false, reason: 'already-delivered' })
  assert.deepEqual(retryVerdict(makeEntry({ messageId: 'c', status: UNCERTAIN, text })), { ok: false, reason: 'uncertain-needs-confirmation' })
  // The point of the third state: replaying something that already arrived runs it twice.
  assert.deepEqual(retryVerdict(makeEntry({ messageId: 'c', status: UNCERTAIN, text }), { force: true }), { ok: true })
  assert.deepEqual(retryVerdict(undefined), { ok: false, reason: 'unknown-id' })
})

test('ledger: an entry without text cannot be replayed, whatever its state', () => {
  assert.deepEqual(retryVerdict(makeEntry({ messageId: 'd', status: FAILED, text: '' })), { ok: false, reason: 'nothing-to-replay' })
})

test('ledger: what the chat shows is one line per entry', () => {
  const row = toList([makeEntry({ messageId: 'om_1234567890ab', status: DELIVERED, sessionName: '统筹', at: 0 })], 5)[0]
  assert.equal(row.messageId, 'om_1234567890ab')
  // The chat line shows the first 12 characters: enough to retry with, short enough to read.
  assert.match(describeEntry(row), /^om_123456789 · .* · delivered · 统筹$/)
})

test('ledger: entries older than the window age out on the next write', () => {
  const now = 1_800_000_000_000
  const fresh = makeEntry({ messageId: 'om_fresh', at: now - 1000 })
  const stale = makeEntry({ messageId: 'om_stale', at: now - MAX_AGE_MS - 1 })
  const list = appendEntry(appendEntry([], stale, { now }), fresh, { now })
  assert.deepEqual(list.map((row) => row.messageId), ['om_fresh'], 'the stale row is gone after an append')
})
