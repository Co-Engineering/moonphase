import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Shell } from '../App'
import { clearToasts } from '../lib/toast'

vi.mock('../lib/supabase', () => ({
  accessToken: async () => 'test-token',
  client: () => ({ auth: { signOut: async () => {} } }),
}))


const server = {
  id: 'srv1',
  org_id: 'o1',
  name: 'worker',
  host: 'worker.example.test',
  port: 22,
  ssh_user: 'deploy',
  ssh_auth_mode: 'managed_key',
  status: 'online',
  status_detail: null,
  host_key_fingerprint: null,
  docker_version: null,
  sysbox_version: null,
  sysbox_status_detail: null,
  managed_public_key: null,
  last_seen_at: null,
  created_at: '2026-12-01T00:00:00Z',
  project_count: 1,
  access: 'admin',
  shared: false,
  share_count: 0,
}

const project = {
  id: 'p1',
  name: 'hello_world',
  server_id: 'srv1',
  server_name: 'worker',
  status: 'running',
  access: 'admin',
  harness: 'claude_code',
  environment: 'debian',
  share_count: 0,
  status_detail: null,
  created_at: '2026-12-01T00:00:00Z',
}

const session = {
  id: 's1',
  project_id: 'p1',
  tmux_session: 'olol',
  display_name: null,
  harness: 'claude_code',
  state: 'running',
  is_mine: true,
  owner: 'olol@example.test',
  branch: 'moonphase/olol',
  activity: 'idle',
  activity_detail: null,
  activity_at: null,
  checked_at: null,
  started_at: null,
  last_attached_at: null,
  transcript_path: null,
  user_id: 'u1',
}

const json = (status: number, body: unknown) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/** The network, answering lists with one of each and `failing` with its own reply. */
function stub(failing: (url: string, method: string) => Response | undefined) {
  const calls: { url: string; method: string }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method })
      const special = failing(url, method)
      if (special) return special
      if (method !== 'GET') return json(204, null)
      const path = new URL(url, 'http://x').pathname
      if (path === '/api/servers') return json(200, [server])
      if (path === '/api/projects') return json(200, [project])
      if (path === '/api/sessions') return json(200, [session])
      if (path === '/api/profile') return json(200, {})
      return json(200, [])
    }),
  )
  return calls
}

async function openMenu(label: string, item: string) {
  fireEvent.click(await screen.findByRole('button', { name: `Actions for ${label}` }))
  fireEvent.click(screen.getByRole('menuitem', { name: item }))
}

beforeEach(() => {
  // jsdom has no media queries, and the layout asks for them.
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  }))
})

afterEach(() => {
  act(() => clearToasts())
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

/**
 * The sidebar's actions run from a menu that has closed by the time they
 * finish. Removing a server caught its error and just reloaded; removing a
 * project, closing a session and duplicating one did not catch at all. Either
 * way a failure over a flaky SSH link looked exactly like nothing happened.
 */
describe('sidebar actions that fail', () => {
  it('say so when a server could not be removed', async () => {
    stub((url, method) =>
      method === 'DELETE' && url.includes('/api/servers/srv1')
        ? json(502, { detail: 'SSH connection lost.' })
        : undefined,
    )
    render(<Shell email="olol@example.test" />)

    await openMenu('worker', 'Remove server')
    fireEvent.click(screen.getByRole('button', { name: 'Remove server' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not remove worker: SSH connection lost.',
    )
  })

  it('say so when a project could not be removed', async () => {
    stub((url, method) =>
      method === 'DELETE' && url.includes('/api/projects/p1')
        ? json(500, { detail: 'The container would not stop.' })
        : undefined,
    )
    render(<Shell email="olol@example.test" />)

    await openMenu('hello_world', 'Remove project')
    fireEvent.click(screen.getByRole('button', { name: 'Remove project' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not remove hello_world: The container would not stop.',
    )
  })

  it('say so when a session could not be duplicated', async () => {
    stub((url, method) =>
      method === 'POST' && url.includes('/duplicate')
        ? json(409, { detail: 'Claude Code is not connected to your account.' })
        : undefined,
    )
    render(<Shell email="olol@example.test" />)

    await openMenu('olol', 'Duplicate')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not duplicate olol: Claude Code is not connected to your account.',
    )
  })

  it('ask whether to close anyway when the work could not be kept, and only then force it', async () => {
    const calls = stub((url, method) => {
      if (url.includes('/uncommitted')) {
        return json(200, { files: 4210, bytes: 312_000_000, limit_bytes: 50_000_000, too_big: true })
      }
      if (method === 'DELETE' && url.includes('/sessions/olol') && !url.includes('force')) {
        return json(409, {
          detail: { code: 'uncommitted_too_big', message: 'Too much.', bytes: 312_000_000 },
        })
      }
      return undefined
    })
    render(<Shell email="olol@example.test" />)

    await openMenu('olol', 'Close session')
    expect(
      await screen.findByText(/more than a hidden snapshot keeps \(50\.0 MB\)/),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close session' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't save 312.0 MB of uncommitted changes in olol. Close anyway?",
    )
    fireEvent.click(screen.getByRole('button', { name: 'Close anyway' }))

    await waitFor(() =>
      expect(
        calls.filter((c) => c.method === 'DELETE').map((c) => new URL(c.url, 'http://x').search),
      ).toEqual(['', '?force=true']),
    )
  })
})
