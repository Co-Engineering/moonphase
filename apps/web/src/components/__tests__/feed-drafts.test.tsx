import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Feed } from '../Feed'

Element.prototype.scrollIntoView = vi.fn()
URL.createObjectURL = vi.fn(() => 'blob:test')
URL.revokeObjectURL = vi.fn()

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

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/** Answers the ticket request, and every answer with `answerStatus`. */
function stubServer(answerStatus = 204) {
  const answered: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/feed/answer')) {
        answered.push(JSON.parse(String(init?.body)))
        return answerStatus === 204
          ? new Response(null, { status: 204 })
          : json({ detail: 'The session is not running.' }, answerStatus)
      }
      return json({ ticket: 't' })
    }),
  )
  vi.stubGlobal('WebSocket', StubSocket)
  return answered
}

const field = () => screen.getByRole('textbox') as HTMLTextAreaElement

beforeEach(() => window.localStorage.clear())

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  sockets.length = 0
})

/**
 * The draft used to be React state. Switching sessions remounts the Feed, and
 * a phone evicts a backgrounded home-screen app whenever it likes, so a
 * half-written message vanished with either. It is kept per session now, and
 * cleared only once it has actually been sent.
 */
describe('the draft in the compose box', () => {
  it('is still there when the Feed is opened again', () => {
    stubServer()
    const { unmount } = render(<Feed projectId="p1" session="s1" running />)
    fireEvent.change(field(), { target: { value: 'half a thought' } })
    unmount()

    render(<Feed projectId="p1" session="s1" running />)
    expect(field().value).toBe('half a thought')
  })

  it('belongs to its own session', () => {
    stubServer()
    const { rerender } = render(<Feed projectId="p1" session="s1" running />)
    fireEvent.change(field(), { target: { value: 'for the first session' } })

    rerender(<Feed projectId="p1" session="s2" running />)
    expect(field().value).toBe('')
    fireEvent.change(field(), { target: { value: 'for the second' } })

    rerender(<Feed projectId="p1" session="s1" running />)
    expect(field().value).toBe('for the first session')
  })

  it('is cleared once it has been sent', async () => {
    const answered = stubServer()
    const { unmount } = render(<Feed projectId="p1" session="s1" running />)
    fireEvent.change(field(), { target: { value: 'run the tests' } })
    fireEvent.keyDown(field(), { key: 'Enter' })

    await waitFor(() => expect(answered).toEqual([{ key: 'run the tests' }]))
    await waitFor(() => expect(field().value).toBe(''))
    unmount()

    render(<Feed projectId="p1" session="s1" running />)
    expect(field().value).toBe('')
  })

  it('is kept when sending fails', async () => {
    stubServer(409)
    render(<Feed projectId="p1" session="s1" running />)
    fireEvent.change(field(), { target: { value: 'run the tests' } })
    fireEvent.keyDown(field(), { key: 'Enter' })

    expect(await screen.findByText('The session is not running.')).toBeInTheDocument()
    expect(field().value).toBe('run the tests')
  })

  it('survives answering a question that appeared while it was being written', async () => {
    const answered = stubServer()
    render(<Feed projectId="p1" session="s1" running />)
    fireEvent.change(field(), { target: { value: 'and then the docs' } })

    await waitFor(() => expect(sockets.length).toBeGreaterThan(0))
    act(() => {
      sockets[0].onmessage?.({
        data: JSON.stringify({
          type: 'prompt',
          prompt: { question: 'Proceed?', options: [{ key: '1', label: 'Yes' }] },
          activity: 'awaiting_input',
        }),
      })
    })
    fireEvent.click(await screen.findByRole('button', { name: /Yes/ }))
    await waitFor(() => expect(answered).toEqual([{ key: '1', label: 'Yes' }]))

    await waitFor(() => expect(field()).not.toBeDisabled())
    expect(field().value).toBe('and then the docs')
  })

  it('does not stop typing working when storage refuses it', () => {
    stubServer()
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    render(<Feed projectId="p1" session="s1" running />)
    fireEvent.change(field(), { target: { value: 'still typed' } })
    expect(field().value).toBe('still typed')
  })
})
