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

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  sockets.length = 0
})

/**
 * Every request the feed makes, answered: the socket's ticket, and the Stop
 * with whatever status the test gives it. Returns the Stops it was sent.
 */
function server(stopStatus = 204, detail = '') {
  const stops: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/feed/interrupt')) {
        const { pathname, search } = new URL(url)
        stops.push(pathname + search)
        return stopStatus === 204
          ? new Response(null, { status: 204 })
          : new Response(JSON.stringify({ detail }), { status: stopStatus })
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

/** A session whose harness can be stopped, with its agent at work. */
async function working(canInterrupt = true): Promise<StubSocket> {
  const socket = await nextSocket()
  push(socket, { type: 'page', events: [], available: true, can_interrupt: canInterrupt })
  push(socket, { type: 'prompt', prompt: null, activity: 'working' })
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

  it('says it is stopping until the activity changes, then goes', async () => {
    const stops = server()
    render(<Feed projectId="p1" session="s1" running />)
    const socket = await working()

    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))

    expect(await screen.findByRole('button', { name: 'Stopping…' })).toBeDisabled()
    expect(stops).toEqual(['/api/projects/p1/feed/interrupt?session=s1'])

    push(socket, { type: 'prompt', prompt: null, activity: 'idle' })

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Stop/ })).not.toBeInTheDocument(),
    )
  })

  it('sends one Stop for a double tap, even when the first comes straight back', async () => {
    const stops = server(409, 'Claude Code is not working on anything, so there is nothing to stop.')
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
    const stops = server(409, 'Claude Code is asking something.')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    render(<Feed projectId="p1" session="s1" running />)
    await working()

    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await screen.findByText(/asking something/)
    clock.mockReturnValue(1_000_600)
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))

    await waitFor(() => expect(stops).toHaveLength(2))
  })

  it('can be pressed again if nothing has changed ten seconds later', async () => {
    // Still moving on its own, so the waits below work; jumped ahead by hand.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    server()
    render(<Feed projectId="p1" session="s1" running />)
    await working()
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await screen.findByRole('button', { name: 'Stopping…' })

    act(() => {
      vi.advanceTimersByTime(9_000)
    })
    expect(screen.getByRole('button', { name: 'Stopping…' })).toBeDisabled()
    act(() => {
      vi.advanceTimersByTime(1_000)
    })

    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
  })
})
