// The acknowledgement matrix: which mark one inbound message earns.
//
// Every case here is a pure decision — the relay does the calls — so the whole
// table is testable without Feishu, a socket, or a session.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ACK, ACK_EMOJI, isAckEmoji, receiptFor } from '../lib/receipt.js'

test('receipt: an allowed message is acknowledged at once and confirmed on delivery', () => {
  assert.deepEqual(receiptFor({}), { emoji: ACK.received })
  assert.deepEqual(receiptFor({ delivery: 'accepted' }), { emoji: ACK.delivered, replace: ACK.received })
})

test('receipt: a stranger in a group is refused with a reason', () => {
  const receipt = receiptFor({ allowed: false, direct: false })
  assert.equal(receipt.emoji, null)
  assert.match(receipt.notice, /白名单/)
})

test('receipt: a stranger in a direct chat gets silence', () => {
  // Not even a mark: a stranger must not be able to probe for the bridge.
  assert.equal(receiptFor({ allowed: false, direct: true }), null)
})

test('receipt: a platform redelivery earns no acknowledgement', () => {
  assert.equal(receiptFor({ verdict: 'duplicate' }), null)
  assert.equal(receiptFor({ stale: true }), null)
})

test('receipt: an unbound group is marked even when the hint is throttled', () => {
  const receipt = receiptFor({ route: 'unmapped' })
  assert.equal(receipt.emoji, ACK.refused)
  // The sentence is throttled per chat; the mark is not (it rides one message).
  assert.equal(receipt.throttled, true)
})

test('receipt: a lost delivery says so and clears the received mark', () => {
  const receipt = receiptFor({ delivery: 'lost' })
  assert.equal(receipt.emoji, ACK.refused)
  assert.equal(receipt.replace, ACK.received)
  assert.match(receipt.notice, /没送进去/)
})

test('receipt: an unknown outcome puts no verdict on the user message', () => {
  // The host never answered: neither a check nor a cross may be claimed.
  const receipt = receiptFor({ delivery: 'unknown' })
  assert.equal(receipt.emoji, null, 'no mark')
  assert.equal(receipt.replace, ACK.received, 'the Typing comes off')
  assert.equal(receipt.notice, undefined, 'and nothing is asserted in words')
})

test('receipt: a rejected delivery is a cross, a command is silent', () => {
  assert.deepEqual(receiptFor({ delivery: 'rejected' }), { emoji: ACK.refused, replace: ACK.received })
  assert.equal(receiptFor({ route: 'command' }), null)
})

test('receipt: every emoji comes from the documented enum', () => {
  const allowed = ['Typing', 'CheckMark', 'CrossMark']
  for (const emoji of Object.values(ACK)) assert.ok(allowed.includes(emoji), `${emoji} is a documented reaction key`)
  assert.deepEqual([...ACK_EMOJI], allowed)
  // The spelled-with-a-typo values must be refused before the request goes out
  // (Feishu answers 231001 at runtime, which reads like a permission problem).
  assert.equal(isAckEmoji('typing'), false)
  assert.equal(isAckEmoji('Checkmark'), false)
  assert.equal(isAckEmoji('OK'), false)
  assert.equal(isAckEmoji(undefined), false)
})

test('receipt: a receipt never becomes a chat message of its own', () => {
  const shapes = [
    receiptFor({}),
    receiptFor({ delivery: 'accepted' }),
    receiptFor({ delivery: 'rejected' }),
    receiptFor({ route: 'unmapped' }),
    receiptFor({ delivery: 'lost' }),
    receiptFor({ delivery: 'unknown' }),
  ]
  for (const receipt of shapes) {
    assert.ok(receipt !== null)
    assert.equal(receipt.card, undefined)
    assert.equal(receipt.text, undefined)
  }
})
