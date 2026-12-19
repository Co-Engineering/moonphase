import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Feed, FeedRow } from '../Feed'
import type { FeedEvent } from '../../lib/api'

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

const emptyPage = () =>
  new Response(
    JSON.stringify({ events: [], cursor: '', available: true, activity: 'idle', prompt: null }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )

afterEach(() => {
  vi.unstubAllGlobals()
  sockets.length = 0
})

async function nextSocket(): Promise<StubSocket> {
  await waitFor(() => expect(sockets.length).toBeGreaterThan(0))
  return sockets[0]
}

function pushPage(socket: StubSocket, events: FeedEvent[]) {
  act(() => {
    socket.onmessage?.({ data: JSON.stringify({ type: 'page', events, available: true }) })
  })
}

function ev(id: string, kind: FeedEvent['kind'], text: string, over: Partial<FeedEvent> = {}): FeedEvent {
  return {
    id, kind, text, at: null, tool: null, ok: null, sidechain: false,
    diff: null, added: 0, removed: 0, truncated: false,
    image_media_type: null, image_data: null, todos: null,
    ...over,
  }
}

/**
 * Claude Code writes slash commands, its own notes and compactions into the
 * transcript as if the person had typed them. The server now gives them
 * kinds of their own; each renders as what it is, and none as "You".
 */
describe("the harness's own records", () => {
  it('shows a slash command as a chip, not as a message from you', () => {
    render(<FeedRow event={ev('c', 'command', '/compact focus on tests')} />)
    const chip = screen.getByText('/compact focus on tests')
    expect(chip).toHaveClass('feed-command-chip')
    expect(screen.queryByText('You')).toBeNull()
  })

  it('shows a compaction as a divider', () => {
    render(<FeedRow event={ev('k', 'compaction', 'Conversation compacted')} />)
    expect(screen.getByText('Conversation compacted')).toHaveClass('feed-compaction')
  })

  it('shows a note from the harness quietly, without a speaker', () => {
    render(<FeedRow event={ev('n', 'system', 'Interrupted')} />)
    expect(screen.getByText('Interrupted')).toHaveClass('feed-note')
    expect(screen.queryByText('You')).toBeNull()
    expect(screen.queryByText('Claude')).toBeNull()
  })
})

/**
 * "Last asked" is the request you are waiting on. A command, a note or a
 * compaction arriving after it used to replace it there, and so did the
 * prompt a sub-agent was started with.
 */
describe('the "last asked" bar', () => {
  it('stays on what you asked when commands, notes and compactions follow it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => emptyPage()))
    vi.stubGlobal('WebSocket', StubSocket)
    render(<Feed projectId="p1" session="s1" running />)

    pushPage(await nextSocket(), [
      ev('u1', 'user', 'add a health endpoint'),
      ev('t1', 'tool', 'Explore the routers', { tool: 'Task' }),
      ev('s1', 'user', 'Find every router in the project', { sidechain: true }),
      ev('c1', 'command', '/compact'),
      ev('k1', 'compaction', 'Conversation compacted'),
      ev('n1', 'system', 'Background command "npm test" completed (exit code 0)'),
    ])

    await screen.findByText('/compact')
    const pinned = document.querySelector('.feed-pinned-ask')
    expect(pinned?.textContent).toContain('add a health endpoint')
  })

  it('moves to a command that carries a request once the agent works on it', async () => {
    // `/goal …` is asked like a command but is a request all the same, and
    // the agent can work on it for hours.
    vi.stubGlobal('fetch', vi.fn(async () => emptyPage()))
    vi.stubGlobal('WebSocket', StubSocket)
    render(<Feed projectId="p1" session="s1" running />)

    pushPage(await nextSocket(), [
      ev('u1', 'user', 'add a health endpoint'),
      ev('c1', 'command', '/goal close every fixed issue'),
      ev('t1', 'tool', 'gh issue list', { tool: 'Bash' }),
    ])

    await screen.findByText('gh issue list')
    const pinned = document.querySelector('.feed-pinned-ask')
    expect(pinned?.textContent).toContain('/goal close every fixed issue')
  })

  it('does not appear when the only things in the feed are commands', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => emptyPage()))
    vi.stubGlobal('WebSocket', StubSocket)
    render(<Feed projectId="p1" session="s1" running />)

    pushPage(await nextSocket(), [ev('c1', 'command', '/model')])

    await screen.findByText('/model')
    expect(document.querySelector('.feed-pinned-ask')).toBeNull()
  })
})
