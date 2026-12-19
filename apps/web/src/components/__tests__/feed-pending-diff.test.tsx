import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Feed } from '../Feed'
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

function push(socket: StubSocket, events: FeedEvent[], question: string) {
  act(() => {
    socket.onmessage?.({ data: JSON.stringify({ type: 'page', events, available: true }) })
    socket.onmessage?.({
      data: JSON.stringify({
        type: 'prompt',
        activity: 'awaiting_input',
        prompt: { question, options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }] },
      }),
    })
  })
}

const edit: FeedEvent = {
  id: 'edit',
  kind: 'tool',
  text: '/workspace/src/auth.py',
  at: null,
  tool: 'Edit',
  ok: null,
  sidechain: false,
  diff: [{ sign: '+', text: 'MARKER_ADDED_LINE' }],
  added: 1,
  removed: 0,
  truncated: false,
  image_media_type: null,
  image_data: null,
  todos: null,
}

const bash: FeedEvent = { ...edit, id: 'bash', tool: 'Bash', text: 'rm -rf build', diff: null }

/**
 * The prompt area showed the newest diff in the feed under any question, so
 * approving a command looked like approving an edit applied minutes before.
 * It shows a diff only when the question is about that edit.
 */
describe('the diff shown with a pending question', () => {
  it('appears, open, when the question asks about that edit', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => emptyPage()))
    vi.stubGlobal('WebSocket', StubSocket)
    render(<Feed projectId="p1" session="s1" running />)

    push(await nextSocket(), [edit], 'Do you want to make this edit to auth.py?')

    await screen.findByText('Do you want to make this edit to auth.py?')
    const prompt = document.querySelector('.feed-prompt') as HTMLElement
    expect(prompt.textContent).toContain('MARKER_ADDED_LINE')
  })

  it('stays away from a question about a command', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => emptyPage()))
    vi.stubGlobal('WebSocket', StubSocket)
    render(<Feed projectId="p1" session="s1" running />)

    push(await nextSocket(), [edit, bash], 'Do you want to proceed?')

    await screen.findByText('Do you want to proceed?')
    const prompt = document.querySelector('.feed-prompt') as HTMLElement
    expect(prompt.querySelector('.diff')).toBeNull()
  })

  it("appears under Antigravity's question about an edit, which names no file", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => emptyPage()))
    vi.stubGlobal('WebSocket', StubSocket)
    render(<Feed projectId="p1" session="s1" running agent="Antigravity" />)

    const asked: FeedEvent = {
      ...edit,
      id: 'ask',
      kind: 'user',
      text: 'greet',
      tool: null,
      diff: null,
    }
    const editFile: FeedEvent = {
      ...edit,
      id: 'agy-edit',
      tool: 'edit_file',
      text: '/workspace/greet.txt',
    }
    push(await nextSocket(), [asked, editFile], 'Accept this file edit?')

    await screen.findByText('Accept this file edit?')
    const prompt = document.querySelector('.feed-prompt') as HTMLElement
    expect(prompt.textContent).toContain('MARKER_ADDED_LINE')
  })

  it('stays away from a question about another file', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => emptyPage()))
    vi.stubGlobal('WebSocket', StubSocket)
    render(<Feed projectId="p1" session="s1" running />)

    push(await nextSocket(), [edit], 'Do you want to create routes.py?')

    await screen.findByText('Do you want to create routes.py?')
    const prompt = document.querySelector('.feed-prompt') as HTMLElement
    expect(prompt.querySelector('.diff')).toBeNull()
  })
})
