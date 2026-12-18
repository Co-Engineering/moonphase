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
    const poll = vi.spyOn(api, 'feed').mockResolvedValue({
      events: [],
      cursor: 'c1',
      available: true,
      activity: 'working',
      prompt: null,
    } as unknown as FeedPage)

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
    act(() => {
      latest().readyState = 1
      latest().onopen?.()
    })
    expect(screen.getByText('Live')).toBeInTheDocument()

    const polled = poll.mock.calls.length
    await elapse(10_000)
    expect(poll.mock.calls.length).toBe(polled)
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
