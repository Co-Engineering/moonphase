import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SavePoints } from '../SavePoints'

vi.mock('../../lib/supabase', () => ({
  accessToken: async () => 'test-token',
  client: () => ({ auth: { signOut: async () => {} } }),
}))

afterEach(() => vi.unstubAllGlobals())

const board = {
  points: [
    { id: 'aaaaaaa1', at: '2026-12-18T10:00:00Z', label: 'Now', current: true, automatic: false },
    {
      id: 'bbbbbbb2',
      at: '2026-12-18T09:00:00Z',
      label: 'login works',
      current: false,
      automatic: false,
    },
  ],
  unsaved: 0,
  detail: null,
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Going back while the agent is writing puts files back underneath it, so the
 * server refuses. That refusal is a question, not a dead end: the dialog says
 * why and offers to go back anyway.
 */
describe('going back while the agent is working', () => {
  it('says why it did not, and goes back anyway only when told', async () => {
    const restores: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (init?.method !== 'POST') return json(200, board)
        restores.push(url)
        return url.endsWith('?force=true')
          ? json(200, board)
          : json(409, {
              detail: {
                code: 'agent_working',
                message: 'The agent is working in this session right now.',
              },
            })
      }),
    )
    render(<SavePoints projectId="p1" session="olol" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Go back to this' }))
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }))

    expect(
      await screen.findByText('The agent is working in this session right now.'),
    ).toBeInTheDocument()
    expect(restores).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Go back anyway' }))

    await waitFor(() => expect(screen.getByText(/Back at “login works”/)).toBeInTheDocument())
    expect(restores[1]).toMatch(/\/checkpoints\/bbbbbbb2\/restore\?force=true$/)
  })

  it('forgets the refusal when the dialog is closed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
        init?.method === 'POST'
          ? json(409, { detail: { code: 'agent_working', message: 'Working.' } })
          : json(200, board),
      ),
    )
    render(<SavePoints projectId="p1" session="olol" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Go back to this' }))
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
    await screen.findByText('Working.')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Go back to this' }))

    expect(screen.queryByText('Working.')).toBeNull()
    expect(screen.getByRole('button', { name: 'Go back' })).toBeInTheDocument()
  })
})
