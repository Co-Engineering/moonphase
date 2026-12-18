import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HEARTBEAT_INTERVAL_MS,
  PROBE_TIMEOUT_MS,
  RECONNECT_MAX_DELAY_MS,
  keepFeedSocket,
  reconnectDelay,
  type FeedSocketHandlers,
} from '../feedSocket'

/**
 * The Feed's socket used to give up for good after three failed reconnects,
 * had no heartbeat, and ignored the page waking up, so a phone that slept or
 * changed networks went on showing a stale feed. These pin what replaced
 * that: it never stops trying, it notices a socket that died without a close
 * event, and it tries again at once when the page or the network comes back.
 */

class FakeSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static all: FakeSocket[] = []

  readyState = FakeSocket.CONNECTING
  sent: unknown[] = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  onerror: (() => void) | null = null

  constructor(public url: string) {
    FakeSocket.all.push(this)
  }

  send(data: string) {
    this.sent.push(JSON.parse(data))
  }

  close() {
    this.closed = true
    this.readyState = FakeSocket.CLOSED
  }

  open() {
    this.readyState = FakeSocket.OPEN
    this.onopen?.()
  }

  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) })
  }

  drop(code = 1006) {
    this.readyState = FakeSocket.CLOSED
    this.onclose?.({ code })
  }

  pings() {
    return this.sent.filter((m) => (m as { type: string }).type === 'ping').length
  }
}

function latest(): FakeSocket {
  return FakeSocket.all[FakeSocket.all.length - 1]
}

function handlers(): FeedSocketHandlers & { downs: number[]; refused: number[] } {
  const downs: number[] = []
  const refused: number[] = []
  return {
    downs,
    refused,
    onOpen: vi.fn(),
    onMessage: vi.fn(),
    onDown: (failures) => downs.push(failures),
    onRefused: (code) => refused.push(code),
  }
}

let visibility: DocumentVisibilityState = 'visible'

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeSocket)
  FakeSocket.all = []
  visibility = 'visible'
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const url = async () => 'ws://moonphase.test/ws/projects/p1/feed'

describe('the wait between tries', () => {
  it('doubles from about a second', () => {
    expect(reconnectDelay(0, () => 1)).toBe(1000)
    expect(reconnectDelay(1, () => 1)).toBe(2000)
    expect(reconnectDelay(3, () => 1)).toBe(8000)
  })

  it('never exceeds the cap, however long it has been failing', () => {
    expect(reconnectDelay(50, () => 1)).toBe(RECONNECT_MAX_DELAY_MS)
  })

  it('is spread between half and all of it, so phones do not return in lockstep', () => {
    expect(reconnectDelay(2, () => 0)).toBe(2000)
    expect(reconnectDelay(2, () => 0.5)).toBe(3000)
    expect(reconnectDelay(2, () => 1)).toBe(4000)
  })
})

describe('keeping the socket', () => {
  it('never gives up trying, however many tries fail', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)

    for (let i = 0; i < 8; i++) {
      latest().drop()
      await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS)
    }

    expect(FakeSocket.all).toHaveLength(9)
    expect(h.downs).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    latest().open()
    expect(h.onOpen).toHaveBeenCalledTimes(1)
    stop()
  })

  it('starts counting again once a socket opens', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)
    latest().drop()
    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS)
    latest().open()
    latest().drop()
    expect(h.downs).toEqual([1, 1])
    stop()
  })

  it('stops on a refusal, which another try would only repeat', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)
    latest().drop(4403)
    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS * 2)
    expect(FakeSocket.all).toHaveLength(1)
    expect(h.refused).toEqual([4403])
    stop()
  })

  it('keeps trying when the server could not reach the container', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)
    latest().drop(4503)
    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS)
    expect(FakeSocket.all).toHaveLength(2)
    expect(h.refused).toEqual([])
    stop()
  })

  it('counts a ticket that could not be fetched as a failed try', async () => {
    const h = handlers()
    let calls = 0
    const flaky = async () => {
      calls += 1
      if (calls === 1) throw new Error('offline')
      return 'ws://moonphase.test/feed'
    }
    const stop = keepFeedSocket(flaky, h)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.downs).toEqual([1])
    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS)
    expect(FakeSocket.all).toHaveLength(1)
    stop()
  })

  it('passes messages on, but keeps pongs to itself', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)
    latest().open()
    latest().receive({ type: 'pong' })
    latest().receive({ type: 'prompt', prompt: null, activity: 'idle' })
    expect(h.onMessage).toHaveBeenCalledTimes(1)
    expect(h.onMessage).toHaveBeenCalledWith({ type: 'prompt', prompt: null, activity: 'idle' })
    stop()
  })

  it('closes the socket and tries nothing more once stopped', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)
    const socket = latest()
    socket.open()
    stop()
    expect(socket.closed).toBe(true)
    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS * 2)
    expect(FakeSocket.all).toHaveLength(1)
    expect(h.downs).toEqual([])
  })
})

describe('the heartbeat', () => {
  it('pings every ten seconds and keeps a socket that answers', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)
    const socket = latest()
    socket.open()

    for (let i = 1; i <= 3; i++) {
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS)
      expect(socket.pings()).toBe(i)
      socket.receive({ type: 'pong' })
    }
    expect(FakeSocket.all).toHaveLength(1)
    expect(socket.closed).toBe(false)
    stop()
  })

  it('replaces a socket that stopped answering without ever closing', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)
    const silent = latest()
    silent.open()

    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS)
    expect(silent.pings()).toBe(1)
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS)

    expect(silent.closed).toBe(true)
    expect(h.downs).toEqual([1])
    expect(FakeSocket.all).toHaveLength(2)
    stop()
  })
})

describe('waking up', () => {
  it('tries again at once when the page comes back into view', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)
    // Several failures in a row: the next try is a long way off.
    for (let i = 0; i < 4; i++) {
      latest().drop()
      await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS)
    }
    latest().drop()
    const before = FakeSocket.all.length

    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)

    expect(FakeSocket.all).toHaveLength(before + 1)
    stop()
  })

  it('tries again at once when the network comes back', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)
    latest().drop()
    const before = FakeSocket.all.length

    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)

    expect(FakeSocket.all).toHaveLength(before + 1)
    stop()
  })

  it('does nothing when the page is hidden rather than shown', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)
    latest().drop()
    const before = FakeSocket.all.length

    visibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)

    expect(FakeSocket.all).toHaveLength(before)
    stop()
  })

  it('probes an open socket, and keeps it if it answers', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)
    const socket = latest()
    socket.open()

    window.dispatchEvent(new Event('online'))
    expect(socket.pings()).toBe(1)
    socket.receive({ type: 'pong' })
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS)

    expect(FakeSocket.all).toHaveLength(1)
    expect(socket.closed).toBe(false)
    stop()
  })

  it('replaces an open socket that died while the phone slept', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)
    const asleep = latest()
    asleep.open()

    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS)

    // Well before the next ten-second heartbeat would have noticed.
    expect(asleep.closed).toBe(true)
    expect(FakeSocket.all).toHaveLength(2)
    stop()
  })

  it('does not start a second try while one is already opening', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)
    const opening = latest()

    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeSocket.all).toHaveLength(1)

    opening.open()
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS)
    expect(FakeSocket.all).toHaveLength(1)
    stop()
  })

  it('replaces a socket that has been opening since before the phone slept', async () => {
    const h = handlers()
    const stop = keepFeedSocket(url, h)
    await vi.advanceTimersByTimeAsync(0)
    const stuck = latest()

    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS)

    expect(stuck.closed).toBe(true)
    expect(FakeSocket.all).toHaveLength(2)
    stop()
  })
})
