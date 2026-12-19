import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Feed } from '../Feed'

Element.prototype.scrollIntoView = vi.fn()

vi.mock('../../lib/supabase', () => ({
  accessToken: async () => 'test-token',
  client: () => ({ auth: { signOut: async () => {} } }),
}))

const sockets: StubSocket[] = []

class StubSocket {
  onopen: (() => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  constructor() {
    sockets.push(this)
  }
  close() {}
}

/** Somewhere sockets cannot be opened at all, so the feed polls instead. */
class NoSockets {
  constructor() {
    throw new Error('WebSocket is not available here')
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  sockets.length = 0
})

interface StopAnswer {
  status: number
  /** For a Stop that went: whether the server saw the terminal go still. */
  stopped?: boolean
  /** For a refused one: why. */
  detail?: string
  /** Held back until this settles, as a Stop the server is still watching. */
  after?: Promise<void>
}

/**
 * Every request the feed makes, answered: the socket's ticket, a polled page
 * with whatever `activity()` says, and the Stop as the test says. Returns the
 * Stops it was sent.
 */
function server(
  answer: StopAnswer = { status: 200, stopped: true },
  activity: () => string = () => 'working',
) {
  const stops: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const { pathname, search } = new URL(url)
      if (pathname.endsWith('/feed/interrupt')) {
        stops.push(pathname + search)
        await answer.after
        return answer.status === 200
          ? new Response(JSON.stringify({ stopped: answer.stopped ?? true }), { status: 200 })
          : new Response(JSON.stringify({ detail: answer.detail ?? '' }), {
              status: answer.status,
            })
      }
      if (pathname.endsWith('/feed')) {
        return new Response(
          JSON.stringify({
            events: [],
            cursor: '',
            available: true,
            activity: activity(),
            prompt: null,
            can_interrupt: true,
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ ticket: 't' }), { status: 200 })
    }),
  )
  vi.stubGlobal('WebSocket', StubSocket)
  return stops
}

async function nextSocket(): Promise<StubSocket> {
  await waitFor(() => expect(sockets.length).toBeGreaterThan(0))
  return sockets[0]
}

function push(socket: StubSocket, message: object) {
  act(() => {
    socket.onmessage?.({ data: JSON.stringify(message) })
  })
}

/**
 * What the socket sends when it reads the terminal and finds it changed —
 * and, first thing on a connection, the terminal as it found it. The
 * activity is "working" for anything without a question on it: what the
 * server says today for a pane it has only just looked at.
 */
function pane(socket: StubSocket, activity = 'working') {
  push(socket, { type: 'prompt', prompt: null, activity })
}

/** A live feed on a session whose harness can be stopped. */
async function opened(canInterrupt = true): Promise<StubSocket> {
  const socket = await nextSocket()
  act(() => socket.onopen?.())
  push(socket, { type: 'page', events: [], available: true, can_interrupt: canInterrupt })
  pane(socket)
  return socket
}

/** ...with its agent at work: the terminal changing read after read. */
async function working(canInterrupt = true): Promise<StubSocket> {
  const socket = await opened(canInterrupt)
  pane(socket)
  return socket
}

/**
 * Esc stops Claude Code or agy mid-turn, and the feed's Stop presses it. The
 * server is what decides whether that is safe; the feed's part is to offer it
 * only where it could work, to keep a double tap from becoming two requests,
 * and to go once the work it was for is over.
 */
describe('the Stop button', () => {
  it('shows next to Send while the agent works, for a harness that can be stopped', async () => {
    server()
    render(<Feed projectId="p1" session="s1" running />)
    await working()

    expect(await screen.findByRole('button', { name: 'Stop' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
  })

  it('is not offered for a harness whose stop key Moonphase does not know', async () => {
    server()
    render(<Feed projectId="p1" session="s1" running />)
    await working(false)

    await screen.findByPlaceholderText('Claude is working…')
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  })

  it('is not offered on someone else’s session', async () => {
    server()
    render(<Feed projectId="p1" session="s1" running readOnly />)
    await working()

    await screen.findByPlaceholderText(/Read-only/)
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  })

  it('is not offered on a session whose terminal is not changing, whatever the activity says', async () => {
    // The live feed calls a terminal "working" until it has been still for a
    // while, so an agent that finished a minute ago reads as working when the
    // feed opens. Its terminal sits still, though, and Stop would be refused.
    server()
    render(<Feed projectId="p1" session="s1" running />)
    await opened()

    await screen.findByPlaceholderText('Claude is working…')
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  })

  it('is not offered when the server only judged the same terminal afresh', async () => {
    // The server also sends a frame when its judgement of an unchanged screen
    // changes, and says so. Counted as movement, those would offer Stop on a
    // terminal that has not moved since the feed opened.
    server()
    render(<Feed projectId="p1" session="s1" running />)
    const socket = await opened()
    push(socket, { type: 'prompt', prompt: null, activity: 'idle', pane_changed: false })
    push(socket, { type: 'prompt', prompt: null, activity: 'working', pane_changed: false })

    await screen.findByPlaceholderText('Claude is working…')
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  })

  it('goes a few seconds after the terminal stops changing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    server()
    render(<Feed projectId="p1" session="s1" running />)
    await working()
    await screen.findByRole('button', { name: 'Stop' })

    act(() => {
      vi.advanceTimersByTime(5_000)
    })

    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  })

  it('goes while a question is showing, where Esc would answer it', async () => {
    server()
    render(<Feed projectId="p1" session="s1" running />)
    const socket = await working()
    await screen.findByRole('button', { name: 'Stop' })

    push(socket, {
      type: 'prompt',
      prompt: { question: 'Proceed?', options: [{ key: '1', label: 'Yes' }] },
      activity: 'awaiting_input',
    })

    await screen.findByPlaceholderText('Tap a choice above to answer')
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  })

  it('says it is stopping, then goes once the server has seen the agent stop', async () => {
    let seen = () => {}
    const after = new Promise<void>((resolve) => (seen = resolve))
    const stops = server({ status: 200, stopped: true, after })
    render(<Feed projectId="p1" session="s1" running />)
    await working()

    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))

    expect(await screen.findByRole('button', { name: 'Stopping…' })).toBeDisabled()
    expect(stops).toEqual(['/api/projects/p1/feed/interrupt?session=s1'])

    seen()

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Stop/ })).not.toBeInTheDocument(),
    )
  })

  it('stays gone after a Stop that landed, while the activity still says working', async () => {
    // The activity calls a still terminal "working" for 45 s, so it cannot
    // be what says the work is over. The stopped agent redraws its screen
    // once, too, and that is not it starting again.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    server({ status: 200, stopped: true })
    render(<Feed projectId="p1" session="s1" running />)
    const socket = await working()

    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Stop/ })).not.toBeInTheDocument(),
    )
    pane(socket)
    act(() => {
      vi.advanceTimersByTime(30_000)
    })

    expect(screen.queryByRole('button', { name: /Stop/ })).not.toBeInTheDocument()
  })

  it('comes back when the agent starts working again', async () => {
    server({ status: 200, stopped: true })
    render(<Feed projectId="p1" session="s1" running />)
    const socket = await working()
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Stop/ })).not.toBeInTheDocument(),
    )

    pane(socket)
    pane(socket)

    expect(await screen.findByRole('button', { name: 'Stop' })).toBeEnabled()
  })

  it('sends one Stop for a double tap, even when the first comes straight back', async () => {
    const stops = server({
      status: 409,
      detail: 'Claude Code is not working on anything, so there is nothing to stop.',
    })
    render(<Feed projectId="p1" session="s1" running />)
    await working()
    const button = await screen.findByRole('button', { name: 'Stop' })

    fireEvent.click(button)
    // Refused, so the button is back — and the second half of the tap lands on it.
    await screen.findByText(/nothing to stop/)
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))

    expect(stops).toHaveLength(1)
  })

  it('takes a deliberate second tap, once the first has had its half second', async () => {
    const stops = server({ status: 409, detail: 'Claude Code is asking something.' })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    render(<Feed projectId="p1" session="s1" running />)
    await working()

    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await screen.findByText(/asking something/)
    clock.mockReturnValue(1_000_600)
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))

    await waitFor(() => expect(stops).toHaveLength(2))
  })

  it('can be pressed again if the agent was not seen to stop and is still at it ten seconds later', async () => {
    // Still moving on its own, so the waits below work; jumped ahead by hand.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    server({ status: 200, stopped: false })
    render(<Feed projectId="p1" session="s1" running />)
    const socket = await working()
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await screen.findByRole('button', { name: 'Stopping…' })

    // The terminal keeps changing all the while.
    for (let waited = 0; waited < 9_000; waited += 1_500) {
      act(() => {
        vi.advanceTimersByTime(1_500)
      })
      pane(socket)
    }
    expect(screen.getByRole('button', { name: 'Stopping…' })).toBeDisabled()
    act(() => {
      vi.advanceTimersByTime(1_000)
    })

    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
  })
})

/**
 * Where no socket can be held open, the feed polls, and its activity is the
 * server's monitor's: no word on whether the terminal is changing now.
 */
describe('the Stop button on a polled feed', () => {
  it('stays gone after a Stop that landed until the activity moves on', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let activity = 'working'
    server({ status: 200, stopped: true }, () => activity)
    vi.stubGlobal('WebSocket', NoSockets)
    render(<Feed projectId="p1" session="s1" running />)

    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Stop/ })).not.toBeInTheDocument(),
    )
    // The monitor goes on saying "working" for a while yet.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(screen.queryByRole('button', { name: /Stop/ })).not.toBeInTheDocument()

    activity = 'idle'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000)
    })
    activity = 'working'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000)
    })

    expect(await screen.findByRole('button', { name: 'Stop' })).toBeEnabled()
  })
})
