import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../App'
import { readDraft, writeDraft } from '../lib/feedDraft'
import { client } from '../lib/supabase'

/**
 * Unsent Feed drafts are kept on the device by project and session, not by
 * person. On a shared computer the next person to sign in, if they could
 * open the same session, would find the last person's half-written message,
 * whatever had been pasted into it. Signing out forgets them.
 *
 * Booted through the real App and the real auth client, with only the
 * network stubbed, so this follows the sign-out the way it really happens.
 */

const config = {
  supabase_url: 'https://auth.example.test',
  supabase_anon_key: 'anon-key-for-tests',
  vapid_public_key: null,
  version: '0.1.0',
}

afterEach(() => {
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

describe('signing out', () => {
  it('forgets every unsent Feed draft on the device', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const body = String(input).includes('/api/config') ? config : { session: null }
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }),
    )
    render(<App />)
    await waitFor(() => expect(screen.getByText(/sign in/i)).toBeInTheDocument())
    writeDraft('p1', 's1', 'the staging password is in .env.local')

    await act(async () => {
      await client().auth.signOut()
    })

    await waitFor(() => expect(readDraft('p1', 's1')).toBe(''))
  })
})
