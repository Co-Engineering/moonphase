import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Feed } from '../Feed'
import { api, type FeedPage } from '../../lib/api'
import { RECONNECT_MAX_DELAY_MS } from '../../lib/feedSocket'

Element.prototype.scrollIntoView = vi.fn()

vi.mock('../../lib/supabase', () => ({
  accessToken: async () => 'test-token',
  client: () => ({ auth: { signOut: async () => {} } }),
}))

vi.mock('../../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api')>()),
  feedUrl: async () => 'ws://moonphase.test/ws/projects/p1/feed',
}))

class StubSocket {
  static OPEN = 1
  static all: StubSocket[] = []
  readyState = 0
  onopen: (() => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  constructor() {
    StubSocket.all.push(this)
  }
  send() {}
  close() {}
}

const latest = () => StubSocket.all[StubSocket.all.length - 1]

/** What the server sends a socket, in order, before closing it or not. */
function serve(...messages: Record<string, unknown>[]) {
  act(() => {
    const socket = latest()
    socket.readyState = 1
    socket.onopen?.()
    for (const message of messages) socket.onmessage?.({ data: JSON.stringify(message) })
  })
}

const PAGE = { type: 'page', events: [], available: true, cursor: 'c1' }

const polled = {
  events: [],
  cursor: 'c1',
  available: true,
  activity: 'working',
  prompt: null,
} as unknown as FeedPage

async function elapse(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', StubSocket)
  StubSocket.all = []
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/**
 * After three failed reconnects the Feed used to poll for the rest of the
 * visit, so one bad moment on a train left it seconds behind until the app
 * was reopened. Polling now only stands in while the socket is down, and the
 * Feed is live again as soon as the socket comes back.
 */
describe('the live connection', () => {
  it('polls while the socket is down, and goes back to live when it returns', async () => {
    const poll = vi.spyOn(api, 'feed').mockResolvedValue(polled)

    render(<Feed projectId="p1" session="s1" running />)
    await elapse(0)
    // A drop or two is a blip the next try fixes: no polling yet.
    for (let i = 0; i < 2; i++) {
      act(() => latest().onclose?.({ code: 1006 }))
      await elapse(RECONNECT_MAX_DELAY_MS)
    }
    expect(poll).not.toHaveBeenCalled()

    act(() => latest().onclose?.({ code: 1006 }))
    await elapse(0)
    expect(poll).toHaveBeenCalled()
    expect(screen.getByText('Live updates unavailable')).toBeInTheDocument()

    // The socket is still being tried, and this time it opens.
    const sockets = StubSocket.all.length
    await elapse(RECONNECT_MAX_DELAY_MS)
    expect(StubSocket.all.length).toBe(sockets + 1)
    serve(PAGE)
    expect(screen.getByText('Live')).toBeInTheDocument()

    const calls = poll.mock.calls.length
    await elapse(10_000)
    expect(poll.mock.calls.length).toBe(calls)
  })

  it('falls back to polling when the server keeps accepting the socket and then closing it', async () => {
    // What a server does when it cannot reach the container over SSH: it
    // accepts, says why, and closes. Each open used to count as a fresh
    // start, so the socket was retried every second and polling never began.
    const poll = vi.spyOn(api, 'feed').mockResolvedValue(polled)
    render(<Feed projectId="p1" session="s1" running />)
    await elapse(0)

    for (let i = 0; i < 3; i++) {
      serve({ type: 'error', message: 'Connection refused' })
      act(() => latest().onclose?.({ code: 4503 }))
      await elapse(i < 2 ? RECONNECT_MAX_DELAY_MS : 0)
    }

    expect(StubSocket.all).toHaveLength(3)
    expect(poll).toHaveBeenCalled()
    expect(screen.queryByText('Live')).not.toBeInTheDocument()
  })

  it('polls once at a time when a slow poll outlives the socket coming back and going again', async () => {
    // The poll still in flight when the socket returned used to carry on
    // once polling restarted, and two loops then polled side by side.
    let answerFirst: (page: FeedPage) => void = () => {}
    const poll = vi
      .spyOn(api, 'feed')
      .mockImplementationOnce(
        () =>
          new Promise<FeedPage>((resolve) => {
            answerFirst = resolve
          }),
      )
      .mockResolvedValue(polled)
    render(<Feed projectId="p1" session="s1" running />)
    await elapse(0)
    for (let i = 0; i < 2; i++) {
      act(() => latest().onclose?.({ code: 1006 }))
      await elapse(RECONNECT_MAX_DELAY_MS)
    }
    act(() => latest().onclose?.({ code: 1006 }))
    await elapse(0)
    expect(poll).toHaveBeenCalledTimes(1)

    // Back, which stops the polling, and gone again at once, which starts it.
    await elapse(RECONNECT_MAX_DELAY_MS)
    serve(PAGE)
    act(() => latest().onclose?.({ code: 1006 }))
    await elapse(0)
    expect(poll).toHaveBeenCalledTimes(2)

    await act(async () => answerFirst(polled))
    await elapse(3000)
    expect(poll).toHaveBeenCalledTimes(3)
  })

  it('shows a finished session as finished, not as working', async () => {
    render(<Feed projectId="p1" session="s1" running />)
    await elapse(0)
    const say = (activity: string) =>
      act(() => {
        latest().onmessage?.({
          data: JSON.stringify({ type: 'prompt', prompt: null, activity }),
        })
      })

    say('working')
    expect(screen.getByPlaceholderText('Claude is working…')).toBeInTheDocument()
    say('idle')
    expect(screen.getByPlaceholderText('Send a message')).toBeInTheDocument()
  })
})
