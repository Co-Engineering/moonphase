import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Changes } from '../Changes'

vi.mock('../../lib/supabase', () => ({
  accessToken: async () => 'test-token',
  client: () => ({ auth: { signOut: async () => {} } }),
}))

/**
 * New files, renames and polls that find nothing new.
 *
 * Most of what an agent writes is new files, and a file it moves with `mv` is
 * a rename. The view has to show both as what they are, with their lines, and
 * a poll that finds nothing new must leave the diff on screen rather than
 * blank it.
 */

const patch = [
  'diff --git a/old/name.py b/new/name.py',
  'similarity index 90%',
  'rename from old/name.py',
  'rename to new/name.py',
  '@@ -1 +1 @@',
  '-before',
  '+after',
  'diff --git a/fresh.py b/fresh.py',
  'new file mode 100644',
  '@@ -0,0 +1,2 @@',
  '+first line',
  '+second line',
].join('\n')

const body = {
  branch: 'moonphase/oliver-test',
  base: 'main',
  added: 3,
  removed: 1,
  truncated: false,
  untracked_capped: false,
  detail: null,
  patch,
  files: [
    { path: 'new/name.py', added: 1, removed: 1, status: 'renamed', previous_path: 'old/name.py' },
    { path: 'fresh.py', added: 2, removed: 0, status: 'untracked', previous_path: null },
  ],
  version: 'v1',
  unchanged: false,
}

function serve(handler: (url: string) => unknown) {
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      urls.push(url)
      return new Response(JSON.stringify(handler(url)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }),
  )
  return urls
}

let hidden = false

afterEach(() => {
  vi.unstubAllGlobals()
  hidden = false
  delete (document as { hidden?: boolean }).hidden
})

function setHidden(value: boolean) {
  hidden = value
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('Changes with new files and renames', () => {
  it('shows a rename as the old name and the new one', async () => {
    serve(() => body)
    render(<Changes projectId="p1" session="oliver-test" />)

    await waitFor(() => expect(screen.getByText('old/name.py → new/name.py')).toBeTruthy())
  })

  it('opens a renamed file to its own patch, found under its new name', async () => {
    serve(() => body)
    render(<Changes projectId="p1" session="oliver-test" />)

    await waitFor(() => expect(screen.getByText('old/name.py → new/name.py')).toBeTruthy())
    fireEvent.click(screen.getByText('old/name.py → new/name.py'))

    expect(screen.getByText('+after')).toBeTruthy()
    expect(screen.queryByText('No textual diff for this file.')).toBeNull()
  })

  it('opens a new file to its lines', async () => {
    serve(() => body)
    render(<Changes projectId="p1" session="oliver-test" />)

    await waitFor(() => expect(screen.getByText('fresh.py')).toBeTruthy())
    fireEvent.click(screen.getByText('fresh.py'))

    expect(screen.getByText('+second line')).toBeTruthy()
  })

  it('says why new files have no lines when there were too many to read', async () => {
    serve(() => ({
      ...body,
      untracked_capped: true,
      patch: '',
      files: [{ path: 'dist/a.js', added: 0, removed: 0, status: 'untracked', previous_path: null }],
    }))
    render(<Changes projectId="p1" session="oliver-test" />)

    await waitFor(() => expect(screen.getByText(/too many new files/)).toBeTruthy())
    expect(screen.getByText(/\.gitignore/)).toBeTruthy()
  })

  it('says the patch was cut short for an edit it never reached', async () => {
    // "No textual diff" for a file the patch ran out of room before claimed
    // there was nothing to read in an edit that was the point of the review.
    serve(() => ({
      ...body,
      truncated: true,
      patch: 'diff --git a/a.py b/a.py\n@@ -1 +1 @@\n-x\n+y',
      files: [
        { path: 'a.py', added: 1, removed: 1, status: 'modified', previous_path: null },
        { path: 'src/app.py', added: 1, removed: 1, status: 'modified', previous_path: null },
      ],
    }))
    render(<Changes projectId="p1" session="oliver-test" />)

    await waitFor(() => expect(screen.getByText('src/app.py')).toBeTruthy())
    fireEvent.click(screen.getByText('src/app.py'))

    expect(screen.getByText(/cut short before it reached this file/)).toBeTruthy()
    expect(screen.queryByText('No textual diff for this file.')).toBeNull()
  })

  it('still says there is no textual diff when nothing was cut', async () => {
    serve(() => ({
      ...body,
      patch: '',
      files: [{ path: 'a.py', added: 0, removed: 0, status: 'modified', previous_path: null }],
    }))
    render(<Changes projectId="p1" session="oliver-test" />)

    await waitFor(() => expect(screen.getByText('a.py')).toBeTruthy())
    fireEvent.click(screen.getByText('a.py'))

    expect(screen.getByText('No textual diff for this file.')).toBeTruthy()
  })

  it('keeps showing the diff when a poll says nothing has changed', async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    const urls = serve((url) =>
      url.includes('since=') ? { ...body, files: [], patch: '', unchanged: true } : body,
    )
    render(<Changes projectId="p1" session="oliver-test" />)
    await waitFor(() => expect(screen.getByText('fresh.py')).toBeTruthy())

    // Coming back to the page asks again straight away.
    act(() => setHidden(true))
    act(() => setHidden(false))

    await waitFor(() => expect(urls).toHaveLength(2))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    // It said which version it already had.
    expect(urls[1]).toContain('/changes?since=v1')
    expect(screen.getByText('fresh.py')).toBeTruthy()
    expect(screen.queryByText('Nothing has changed yet')).toBeNull()
  })
})
