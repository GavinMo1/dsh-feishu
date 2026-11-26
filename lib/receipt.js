// Which acknowledgement one inbound message earns.
//
// Pure: the relay performs the calls, this decides what they should be. Keeping
// it out of the relay is what makes the whole matrix testable without Feishu.
//
// The acknowledgement rides on the user's OWN message as an emoji reaction:
// no extra chat message, no 5 QPS send budget, and the trace survives in the
// history ("did this one actually get in?").

/**
 * The three reaction keys this bridge may ever use.
 *
 * Feishu's reaction enum mixes conventions — `Typing` and `CheckMark` are camel
 * case, `OK` and `THUMBSUP` are upper case — and a wrong spelling is not a
 * compile error, it is a runtime `231001` that reads like a permission problem.
 * So the allowed set lives here, once, and the client rejects anything else
 * before the request goes out.
 *
 * `received` is `Typing`, not `CheckMark`: a check mark means "done", and this
 * mark is put on the moment the bridge takes the message and taken off again if
 * it could not deliver. Verified against the live app on 2026-11-26 —
 * `Typing` create/delete both returned code 0 (`Eyes` returned 231001, `OK` works
 * too, kept as the documented fallback).
 */
export const ACK = Object.freeze({ received: 'Typing', delivered: 'CheckMark', refused: 'CrossMark' })

/** Every legal acknowledgement, in one place. */
export const ACK_EMOJI = Object.freeze([ACK.received, ACK.delivered, ACK.refused])

/** @param {unknown} value a candidate reaction key. */
export function isAckEmoji(value) {
  return typeof value === 'string' && ACK_EMOJI.includes(value)
}

/**
 * Decide the acknowledgement for one inbound message.
 *
 * @param {{
 *   allowed?: boolean, direct?: boolean, verdict?: 'new'|'duplicate', stale?: boolean,
 *   route?: 'ok'|'unmapped'|'closed'|'unusable'|'command', empty?: boolean,
 *   delivery?: 'none'|'accepted'|'lost'|'rejected'|'unknown',
 * }} input what the relay already knows about this message.
 * @returns {{emoji: string|null, replace?: string, notice?: string, throttled?: boolean}|null}
 *   null means "say nothing at all". `throttled` asks the relay to send the
 *   notice through its per-chat throttle instead of every time.
 */
export function receiptFor(input) {
  const {
    allowed = true, direct = false, verdict = 'new', stale = false,
    route = 'ok', empty = false, delivery = 'none',
  } = input ?? {}

  // A stranger in a group gets one sentence; a stranger in a private chat gets
  // nothing at all, so the bridge cannot be probed for its own existence.
  if (allowed === false) return direct ? null : { emoji: null, notice: '这条没处理：发送者不在白名单。' }

  // A platform redelivery of the same message: acknowledging it would double
  // every mark and turn a retry storm into a reaction storm.
  if (verdict === 'duplicate' || stale === true) return null

  // A command answers itself (/help, /list, /status ...).
  if (route === 'command') return null

  if (route === 'unmapped') return { emoji: ACK.refused, notice: '这个群还没接到 DSH 会话。', throttled: true }
  if (route === 'unusable' || route === 'closed' || empty === true) return { emoji: ACK.refused }

  if (delivery === 'accepted') return { emoji: ACK.delivered, replace: ACK.received }
  if (delivery === 'lost') return { emoji: ACK.refused, replace: ACK.received, notice: '这条没送进去，请重发一次。' }
  if (delivery === 'rejected') return { emoji: ACK.refused, replace: ACK.received }
  // Unknown outcome: take the "working on it" mark off and leave nothing behind.
  // A ✗ here would sit on the user's own message and claim a failure nobody
  // observed — worse than no mark at all. "CheckMark only when the host confirmed
  // it took the message; CrossMark only when a failure was confirmed."
  if (delivery === 'unknown') return { emoji: null, replace: ACK.received }

  return { emoji: ACK.received }
}
