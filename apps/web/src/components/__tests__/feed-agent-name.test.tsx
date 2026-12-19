import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Feed, FeedRow } from '../Feed'
import type { FeedEvent } from '../../lib/api'

// jsdom implements neither; the feed scrolls to the bottom on every batch.
Element.prototype.scrollIntoView = vi.fn()

vi.mock('../../lib/supabase', () => ({
  accessToken: async () => 'test-token',
  client: () => ({ auth: {} }),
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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  sockets.length = 0
})

const event = (over: Partial<FeedEvent> = {}): FeedEvent => ({
  id: 'e1',
  kind: 'assistant',
  text: 'Done.',
  at: null,
  tool: null,
  ok: true,
  sidechain: false,
  diff: null,
  added: 0,
  removed: 0,
  truncated: false,
  image_media_type: null,
  image_data: null,
  todos: null,
  ...over,
})

/** The feed as the socket delivers it: one page, then the agent at work. */
async function renderWorking(agent?: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ ticket: 't' }), { status: 200 })),
  )
  vi.stubGlobal('WebSocket', StubSocket)
  render(<Feed projectId="p1" session="s1" running agent={agent} />)
  await waitFor(() => expect(sockets.length).toBeGreaterThan(0))
  act(() => {
    sockets[0].onmessage?.({
      data: JSON.stringify({ type: 'page', events: [event()], available: true, cursor: '' }),
    })
    sockets[0].onmessage?.({
      data: JSON.stringify({ type: 'prompt', prompt: null, activity: 'working' }),
    })
  })
}

/**
 * Every feed called the agent "Claude" — on each of its rows, and in the
 * compose box while it worked — because Claude Code was the only harness with
 * a feed. An Antigravity session's replies are not Claude's, so the feed
 * takes the agent's name from the project's harness. Claude's own feed must
 * not change by a character.
 */
describe('what the feed calls the agent', () => {
  it('is Claude unless told otherwise', () => {
    render(<FeedRow event={event()} />)
    expect(screen.getByText('Claude')).toBeTruthy()
  })

  it('is the harness’s agent when it is given one', () => {
    render(<FeedRow event={event()} agent="Antigravity" />)
    expect(screen.getByText('Antigravity')).toBeTruthy()
    expect(screen.queryByText('Claude')).toBeNull()
  })

  it('names it on its rows and while it works', async () => {
    await renderWorking('Antigravity')

    expect(await screen.findByText('Antigravity')).toBeTruthy()
    expect(await screen.findByPlaceholderText('Antigravity is working…')).toBeTruthy()
  })

  it('still says Claude is working in a Claude session', async () => {
    await renderWorking()

    expect(await screen.findByPlaceholderText('Claude is working…')).toBeTruthy()
  })
})
