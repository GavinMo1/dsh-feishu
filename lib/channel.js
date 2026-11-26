// The NDJSON request/response channel, shared by both halves.
//
// One implementation for "my stdio is the plugin" and "my stdio is a child
// process": the framing is identical, so a stub run exercises the same transport
// the real deployment uses.
import { createReader, encode } from './ndjson.js'

/** Resolves to this sentinel when the peer goes away mid-request. */
export const PEER_DOWN = Symbol('peer-down')

export class Channel {
  /**
   * @param {{input: NodeJS.ReadableStream, output: NodeJS.WritableStream, log: (event: string, detail?: object) => void}} options
   */
  constructor({ input, output, log }) {
    this.pending = new Map()
    this.requests = new Map()
    this.events = []
    this.output = output
    this.log = log
    this.closed = false
    this.onTest = undefined
    this.downListeners = new Set()
    this.read = createReader((frame) => this.dispatch(frame), (problem) => this.log('bad-frame', problem))
    input.setEncoding('utf8')
    input.on('data', this.read)
    input.on('end', () => this.markDown('input-ended'))
  }

  /** Register a handler for one request method. */
  onRequest({ name, fn }) {
    this.requests.set(name, fn)
  }

  /** Register a one-way event listener. */
  onEvent(handler) {
    this.events.push(handler)
  }

  /** Called once when the peer disappears. */
  onDown(listener) {
    if (this.closed) {
      listener()
      return
    }
    this.downListeners.add(listener)
  }

  markDown(reason) {
    if (this.closed) return
    this.closed = true
    this.log('channel-down', { reason, dropped: this.pending.size })
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error('ipc-closed'))
    }
    this.pending.clear()
    for (const listener of this.downListeners) {
      try {
        listener()
      } catch (error) {
        this.log('down-listener-failed', { detail: String(error && error.message) })
      }
    }
    this.downListeners.clear()
  }

  dispatch(frame) {
    if (frame.t === 'test') {
      this.onTest?.(frame)
      return
    }
    if (frame.t === 'res') {
      const entry = this.pending.get(frame.id)
      if (entry === undefined) return
      this.pending.delete(frame.id)
      clearTimeout(entry.timer)
      if (frame.ok === true) entry.resolve(frame.result)
      else entry.reject(new Error(String(frame.error ?? 'ipc-error')))
      return
    }
    if (frame.t === 'evt') {
      for (const handler of this.events) {
        try {
          handler(frame.name, frame.data ?? {})
        } catch (error) {
          this.log('event-handler-failed', { name: frame.name, detail: String(error && error.message) })
        }
      }
      return
    }
    if (frame.t === 'req') {
      const handler = this.requests.get(frame.method)
      if (handler === undefined) {
        this.write({ t: 'res', id: frame.id, ok: false, error: 'unsupported-method' })
        return
      }
      Promise.resolve()
        .then(() => handler(frame.params ?? {}))
        .then((result) => this.write({ t: 'res', id: frame.id, ok: true, result }))
        .catch((error) => this.write({ t: 'res', id: frame.id, ok: false, error: String(error && error.message) }))
    }
  }

  write(frame) {
    if (this.closed) return
    try {
      this.output.write(encode(frame))
    } catch (error) {
      this.markDown('write-failed')
      this.log('write-failed', { detail: String(error && error.message) })
    }
  }

  /**
   * Send one request and await its answer.
   * A timeout is reported as `ipc-timeout`, which callers must treat as an
   * UNKNOWN outcome rather than a failure.
   */
  request(method, params = {}, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error('ipc-closed'))
    const id = ++Channel.counter
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('ipc-timeout'))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.write({ t: 'req', id, method, params })
    })
  }

  notify(name, data = {}) {
    this.write({ t: 'evt', name, data })
  }
}

Channel.counter = 0
