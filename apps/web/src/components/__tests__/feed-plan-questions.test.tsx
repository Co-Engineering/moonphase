import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Feed, FeedRow } from '../Feed'
import type { FeedEvent, FeedQuestion } from '../../lib/api'

Element.prototype.scrollIntoView = vi.fn()

const copied: string[] = []
vi.mock('../../lib/clipboard', () => ({
  copyText: async (text: string) => {
    copied.push(text)
    return true
  },
}))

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
  copied.length = 0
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

function ev(over: Partial<FeedEvent>): FeedEvent {
  return {
    id: 'e1', kind: 'tool', text: '', at: null, tool: null, ok: null, sidechain: false,
    diff: null, added: 0, removed: 0, truncated: false,
    image_media_type: null, image_data: null, todos: null,
    ...over,
  }
}

const LONG_PLAN = [
  '# Add a health endpoint',
  '',
  ...Array.from({ length: 14 }, (_, i) => `- step ${i + 1}`),
].join('\n')

/**
 * ExitPlanMode used to be one 160-character row, so a plan was approved on
 * the phone without being read. Its card shows the start, expands to the
 * whole plan, and copies it as markdown.
 */
describe('a plan card', () => {
  it('shows the start of a long plan until expanded', () => {
    render(<FeedRow event={ev({ tool: 'ExitPlanMode', text: 'Add a health endpoint', plan: LONG_PLAN })} />)

    expect(screen.getByText('Add a health endpoint')).toBeInTheDocument()
    expect(screen.getByText('step 9')).toBeInTheDocument()
    expect(screen.queryByText('step 14')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Expand plan' }))
    expect(screen.getByText('step 14')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Collapse plan' }))
    expect(screen.queryByText('step 14')).toBeNull()
  })

  it('has nothing to expand when the plan is short', () => {
    render(<FeedRow event={ev({ tool: 'ExitPlanMode', plan: '# Tiny\n\nJust one step.' })} />)
    expect(screen.getByText('Just one step.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Expand plan' })).toBeNull()
  })

  it('copies the whole plan, not the preview', async () => {
    render(<FeedRow event={ev({ tool: 'ExitPlanMode', plan: LONG_PLAN })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await screen.findByRole('button', { name: 'Copied' })
    expect(copied).toEqual([LONG_PLAN])
  })
})

const QUESTIONS: FeedQuestion[] = [
  {
    question: 'Which database should the tests use?',
    header: 'Test DB',
    multi_select: false,
    options: [
      { label: 'SQLite', description: 'Fast, but not what production runs.' },
      { label: 'Postgres', description: 'Matches production; needs Docker.' },
    ],
    answer: null,
  },
]

/**
 * AskUserQuestion's row used to be blank. Its card shows the questions with
 * each option's description, read-only — answering stays on the prompt's
 * buttons — and marks what was picked once the answer arrives.
 */
describe('a question card', () => {
  it('shows each question with its options and their descriptions', () => {
    render(<FeedRow event={ev({ tool: 'AskUserQuestion', questions: QUESTIONS })} />)

    expect(screen.getByText('Which database should the tests use?')).toBeInTheDocument()
    expect(screen.getByText('Test DB')).toBeInTheDocument()
    expect(screen.getByText('Postgres')).toBeInTheDocument()
    expect(screen.getByText('Matches production; needs Docker.')).toBeInTheDocument()
    // Nothing to press: this card is for reading.
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByText('Answer')).toBeNull()
  })

  it('marks the picked option and shows the answer once it arrives', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => emptyPage()))
    vi.stubGlobal('WebSocket', StubSocket)
    render(<Feed projectId="p1" session="s1" running />)

    pushPage(await nextSocket(), [
      ev({ id: 'call', tool: 'AskUserQuestion', text: QUESTIONS[0].question, questions: QUESTIONS }),
      ev({
        id: 'result',
        kind: 'result',
        ok: true,
        text: 'Your questions have been answered',
        questions: [{ ...QUESTIONS[0], answer: 'Postgres' }],
      }),
    ])

    const card = await waitFor(() => {
      const found = document.querySelector('.feed-ask')
      expect(found).not.toBeNull()
      return found as HTMLElement
    })
    const [sqlite, postgres] = within(card).getAllByRole('listitem')
    expect(postgres).toHaveClass('chosen')
    expect(postgres.textContent).toContain('Postgres')
    expect(sqlite).not.toHaveClass('chosen')
    expect(card.querySelector('.feed-ask-answer')?.textContent).toBe('AnswerPostgres')
    // The result itself adds nothing the card does not already say.
    expect(screen.queryByText('Your questions have been answered')).toBeNull()
  })

  it('is never folded into a run of tool calls', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => emptyPage()))
    vi.stubGlobal('WebSocket', StubSocket)
    render(<Feed projectId="p1" session="s1" running />)

    pushPage(await nextSocket(), [
      ev({ id: 't1', tool: 'Read', text: 'a.py' }),
      ev({ id: 't2', tool: 'Read', text: 'b.py' }),
      ev({ id: 'call', tool: 'AskUserQuestion', questions: QUESTIONS }),
      ev({ id: 'plan', tool: 'ExitPlanMode', plan: '# Plan\n\nDo it.' }),
      ev({ id: 't3', tool: 'Read', text: 'c.py' }),
    ])

    expect(await screen.findByText('Which database should the tests use?')).toBeInTheDocument()
    expect(screen.getByText('Do it.')).toBeInTheDocument()
    expect(screen.queryByText(/tool calls/)).toBeNull()
  })
})
