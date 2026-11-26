// The desk that both surfaces answer through.
//
// These cases are the four behaviours the two-surface design stands on: one answer
// only, the loser is told who won, nothing outlives the question, and the ten
// minute expiry is a cancellation rather than a refusal.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { QuestionDesk, QUESTION_TIMEOUT_MS, CLOSED_BY } from '../lib/questiondesk.js'

/** A clock and a timer queue in one, so ten minutes costs no wall time. */
function fakeTime() {
  let now = 1_700_000_000_000
  let sequence = 0
  const timers = new Map()
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = ++sequence
      timers.set(id, { at: now + ms, fn })
      return id
    },
    clearTimeout: (id) => { timers.delete(id) },
    advance: (ms) => {
      now += ms
      for (const [id, timer] of [...timers.entries()].sort((left, right) => left[1].at - right[1].at)) {
        if (timer.at > now) continue
        timers.delete(id)
        timer.fn()
      }
    },
    armed: () => timers.size,
  }
}

function makeDesk(options = {}) {
  const time = fakeTime()
  const desk = new QuestionDesk({ now: time.now, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout, ...options })
  return { desk, time }
}

const QUESTIONS = [{ id: 'q1', question: '走哪条路？', options: [{ label: 'A' }, { label: 'B' }] }]

test('CASE questiondesk: one answer wins and the second caller learns who won', () => {
  console.log('CASE questiondesk: one answer wins and the second caller learns who won')
  const { desk } = makeDesk()
  desk.open({ rid: 'q7', sessionId: 's1', questions: QUESTIONS })
  const first = desk.resolve('q7', [{ id: 'q1', sel: ['A'] }], CLOSED_BY.feishu)
  assert.deepEqual(first, { ok: true, rid: 'q7', by: 'feishu' })
  // The desktop panel was still showing the same question: it must be told why it
  // is disappearing, not handed a silent failure.
  const second = desk.resolve('q7', [{ id: 'q1', sel: ['B'] }], CLOSED_BY.desktop)
  assert.deepEqual(second, { ok: false, code: 'closed', by: 'feishu' })
  assert.equal(desk.size, 0, 'the entry is gone either way')
})

test('CASE questiondesk: the timeout cancels both surfaces and is not a refusal', () => {
  console.log('CASE questiondesk: the timeout cancels both surfaces and is not a refusal')
  const { desk, time } = makeDesk()
  const seen = []
  desk.open({ rid: 'q1', sessionId: 's1', questions: QUESTIONS, onTimeout: (entry) => seen.push(entry) })
  time.advance(QUESTION_TIMEOUT_MS - 1)
  assert.equal(desk.size, 1, 'still open one millisecond before the deadline')
  assert.equal(seen.length, 0)
  time.advance(1)
  assert.equal(desk.size, 0, 'closed at the deadline')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].by, CLOSED_BY.timeout)
  // Cancelled, never refused: the caller resolves with a cancellation, so the
  // model is told the question never happened.
  assert.deepEqual(seen[0].outcome, { kind: 'cancelled', reason: 'timeout' })
  // A surface that answers a second too late is told it is closed, not answered.
  assert.deepEqual(desk.resolve('q1', [{ id: 'q1', sel: ['A'] }], CLOSED_BY.desktop), { ok: false, code: 'closed', by: 'timeout' })
})

test('CASE questiondesk: answering first disarms the timer', () => {
  console.log('CASE questiondesk: answering first disarms the timer')
  const { desk, time } = makeDesk()
  let fired = 0
  desk.open({ rid: 'q1', sessionId: 's1', questions: QUESTIONS, onTimeout: () => { fired += 1 } })
  assert.equal(desk.armedTimers(), 1)
  desk.resolve('q1', [{ id: 'q1', sel: ['A'] }], CLOSED_BY.desktop)
  assert.equal(desk.armedTimers(), 0, 'no timer survives the answer')
  time.advance(QUESTION_TIMEOUT_MS * 2)
  assert.equal(fired, 0, 'a closed question is never patched again ten minutes later')
})

test('CASE questiondesk: dispose leaves nothing open and no timer behind', () => {
  console.log('CASE questiondesk: dispose leaves nothing open and no timer behind')
  const { desk, time } = makeDesk()
  desk.open({ rid: 'q1', sessionId: 's1', questions: QUESTIONS })
  desk.open({ rid: 'q2', sessionId: 's2', questions: QUESTIONS })
  assert.equal(desk.size, 2)
  assert.equal(desk.armedTimers(), 2)
  const closed = desk.closeAll(CLOSED_BY.disposed)
  assert.equal(closed.length, 2)
  assert.equal(desk.size, 0)
  assert.equal(desk.armedTimers(), 0, 'no ghost panel can survive a reload')
  assert.equal(desk.get('q1'), undefined)
  time.advance(QUESTION_TIMEOUT_MS * 2)
  assert.equal(desk.size, 0, 'and no timer wakes up later')
  // Even after disposal the surface is told what happened.
  assert.deepEqual(desk.resolve('q1', [], CLOSED_BY.desktop), { ok: false, code: 'closed', by: 'disposed' })
})

test('CASE questiondesk: an unknown rid is closed, never created', () => {
  console.log('CASE questiondesk: an unknown rid is closed, never created')
  const { desk } = makeDesk()
  assert.deepEqual(desk.resolve('nope', [{ id: 'q1', sel: ['A'] }], CLOSED_BY.desktop), { ok: false, code: 'closed', by: 'unknown' })
  assert.equal(desk.size, 0, 'a stale panel cannot resurrect a question')
  assert.equal(desk.get('nope'), undefined)
})

test('CASE questiondesk: a session reports its own open question', () => {
  console.log('CASE questiondesk: a session reports its own open question')
  const { desk } = makeDesk()
  desk.open({ rid: 'q1', sessionId: 's1', questions: QUESTIONS })
  desk.open({ rid: 'q2', sessionId: 's2', questions: QUESTIONS })
  assert.equal(desk.findForSession('s1').rid, 'q1')
  assert.equal(desk.findForSession('s2').rid, 'q2')
  assert.equal(desk.findForSession('s3'), undefined)
  assert.deepEqual(desk.list().map((entry) => entry.rid), ['q1', 'q2'])
  desk.cancel('q1', CLOSED_BY.aborted)
  assert.equal(desk.findForSession('s1'), undefined, 'a cancelled question stops being drawn')
})

test('CASE questiondesk: the wait is one constant, twenty-eight minutes', () => {
  console.log('CASE questiondesk: the wait is one constant, twenty-eight minutes')
  assert.equal(QUESTION_TIMEOUT_MS, 1_680_000)
  assert.equal(QUESTION_TIMEOUT_MS, 28 * 60 * 1000)
  const { desk } = makeDesk()
  const entry = desk.open({ rid: 'q1', sessionId: 's1', questions: QUESTIONS })
  // The panel counts down to this deadline; it never computes its own.
  assert.equal(entry.deadline - entry.openedAt, QUESTION_TIMEOUT_MS)
})

