// Per-chat send budget.
//
// Feishu's real ceiling for a conversation is 5 QPS counted across NEW messages
// and PATCHES together — not the 50/s interface limit. A progress card that
// refreshes briskly can therefore crowd out the answer the user is waiting for,
// which is exactly the failure this bucket prevents.
export class ChatRateLimiter {
  /**
   * @param {{qps?: number, burst?: number, now?: () => number, sleep?: (ms: number) => Promise<void>}} [options]
   */
  constructor(options = {}) {
    this.qps = options.qps ?? 4
    this.capacity = options.burst ?? 4
    this.now = options.now ?? (() => Date.now())
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    /** @type {Map<string, {tokens: number, at: number}>} */
    this.buckets = new Map()
  }

  /** Tokens currently available for one chat (test hook). */
  tokens(chatId) {
    const bucket = this.buckets.get(chatId)
    return bucket === undefined ? this.capacity : bucket.tokens
  }

  /**
   * Wait until one send is allowed for this chat.
   * @param {string} chatId conversation id.
   * @param {{priority?: boolean}} [options] a priority send is allowed even when the bucket is empty, once.
   */
  async take(chatId, options = {}) {
    const refillPerMs = this.qps / 1000
    while (true) {
      const now = this.now()
      const bucket = this.buckets.get(chatId) ?? { tokens: this.capacity, at: now }
      const tokens = Math.min(this.capacity, bucket.tokens + (now - bucket.at) * refillPerMs)
      if (tokens >= 1) {
        this.buckets.set(chatId, { tokens: tokens - 1, at: now })
        return
      }
      if (options.priority === true) {
        // A final answer must not starve behind card refreshes: spend the next
        // token as soon as it exists, but still respect the ceiling.
        this.buckets.set(chatId, { tokens: 0, at: now })
        const waitMs = Math.ceil((1 - tokens) / refillPerMs)
        await this.sleep(waitMs)
        this.buckets.set(chatId, { tokens: 0, at: this.now() })
        return
      }
      const waitMs = Math.ceil((1 - tokens) / refillPerMs)
      await this.sleep(waitMs)
    }
  }

  /** Drop a chat's bucket once it is quiet, so the map does not grow forever. */
  prune(olderThanMs = 10 * 60 * 1000) {
    const now = this.now()
    for (const [chatId, bucket] of this.buckets) {
      if (now - bucket.at > olderThanMs && bucket.tokens >= this.capacity) this.buckets.delete(chatId)
    }
  }
}
