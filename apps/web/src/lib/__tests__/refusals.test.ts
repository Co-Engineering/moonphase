import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, refusalCode, restoreCheckpoint } from '../api'

vi.mock('../supabase', () => ({
  accessToken: async () => 'test-token',
  client: () => ({ auth: {} }),
}))

afterEach(() => vi.unstubAllGlobals())

function answer(status: number, body: unknown) {
  const fetch = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(status === 204 ? null : JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
  )
  vi.stubGlobal('fetch', fetch)
  return fetch
}

/**
 * Some refusals are questions: "this would lose 312 MB, close anyway?", "the
 * agent is working, go back anyway?". The server sends those as an object with
 * a code, and the app needs the code and the numbers, not only the sentence.
 */
describe('a refusal the person can overrule', () => {
  it('keeps its code and what came with it', async () => {
    answer(409, {
      detail: {
        code: 'uncommitted_too_big',
        message: 'This session has 4210 uncommitted files.',
        files: 4210,
        bytes: 312_000_000,
      },
    })

    const err = await api.deleteSession('p1', 'olol').catch((e: unknown) => e)

    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).message).toBe('This session has 4210 uncommitted files.')
    expect(refusalCode(err)).toBe('uncommitted_too_big')
    expect((err as ApiError).info?.bytes).toBe(312_000_000)
  })

  it('leaves an ordinary error without a code', async () => {
    answer(409, { detail: 'This project already has a session called olol.' })

    const err = await api.deleteSession('p1', 'olol').catch((e: unknown) => e)

    expect((err as ApiError).message).toBe('This project already has a session called olol.')
    expect(refusalCode(err)).toBeUndefined()
  })

  it('asks the server to go ahead only when told to', async () => {
    const closes = answer(204, null)
    await api.deleteSession('p1', 'olol')
    await api.deleteSession('p1', 'olol', true)

    const restores = answer(200, { points: [], unsaved: 0, detail: null })
    await restoreCheckpoint('p1', 'olol', 'abcdef1')
    await restoreCheckpoint('p1', 'olol', 'abcdef1', true)

    const urls = [...closes.mock.calls, ...restores.mock.calls].map((c) => String(c[0]))
    expect(urls[0]).toMatch(/\/sessions\/olol$/)
    expect(urls[1]).toMatch(/\/sessions\/olol\?force=true$/)
    expect(urls[2]).toMatch(/\/restore$/)
    expect(urls[3]).toMatch(/\/restore\?force=true$/)
  })
})
