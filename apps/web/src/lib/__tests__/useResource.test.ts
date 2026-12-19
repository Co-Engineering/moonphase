import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useResource } from '../useResource'

/**
 * Polling and a page nobody is looking at.
 *
 * A phone with the app in the background kept asking every few seconds for
 * lists, diffs and usage nobody would see, which is battery and data spent on
 * nothing. What matters is that the asking stops while hidden and that coming
 * back does not show something as old as the time spent away.
 */

let hidden = false

function setHidden(value: boolean) {
  hidden = value
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  hidden = false
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  // Back to jsdom's own, which reads as visible.
  delete (document as { hidden?: boolean }).hidden
})

async function settle(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

describe('useResource polling', () => {
  it('asks again on every interval while the page is showing', async () => {
    const fetcher = vi.fn(async () => 'data')
    renderHook(() => useResource(fetcher, [], { pollMs: 1000 }))
    await settle()

    await settle(3000)

    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it('stops asking while the page is hidden', async () => {
    const fetcher = vi.fn(async () => 'data')
    renderHook(() => useResource(fetcher, [], { pollMs: 1000 }))
    await settle()

    act(() => setHidden(true))
    await settle(10_000)

    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('asks once straight away on coming back, then keeps polling', async () => {
    const fetcher = vi.fn(async () => 'data')
    renderHook(() => useResource(fetcher, [], { pollMs: 1000 }))
    await settle()
    act(() => setHidden(true))
    await settle(10_000)

    act(() => setHidden(false))
    await settle()

    expect(fetcher).toHaveBeenCalledTimes(2)

    await settle(1000)

    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('does not ask twice when told it is visible while it already was', async () => {
    // Some browsers fire visibilitychange on focus changes that never hid
    // the page; each one must not become an extra request.
    const fetcher = vi.fn(async () => 'data')
    renderHook(() => useResource(fetcher, [], { pollMs: 1000 }))
    await settle()

    act(() => setHidden(false))
    await settle()

    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('loads once when opened hidden, and starts polling only once shown', async () => {
    hidden = true
    const fetcher = vi.fn(async () => 'data')
    renderHook(() => useResource(fetcher, [], { pollMs: 1000 }))
    await settle(5000)

    expect(fetcher).toHaveBeenCalledTimes(1)

    act(() => setHidden(false))
    await settle(1000)

    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('stops listening once unmounted', async () => {
    const fetcher = vi.fn(async () => 'data')
    const { unmount } = renderHook(() => useResource(fetcher, [], { pollMs: 1000 }))
    await settle()
    unmount()

    setHidden(true)
    setHidden(false)
    await settle(5000)

    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('keeps polling while hidden when the caller still needs the answer', async () => {
    // The sound alert acts on the session list with nobody looking, and the
    // desktop app has no push to cover for it while its window is minimised.
    const fetcher = vi.fn(async () => 'data')
    renderHook(() => useResource(fetcher, [], { pollMs: 1000, pollWhileHidden: () => true }))
    await settle()

    act(() => setHidden(true))
    await settle(3000)

    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it('asks whether to keep polling at the moment the page hides', async () => {
    // So turning the sound alert off, or on, applies the next time the window
    // goes out of sight, without the poll having to be set up again.
    let keep = false
    const fetcher = vi.fn(async () => 'data')
    renderHook(() => useResource(fetcher, [], { pollMs: 1000, pollWhileHidden: () => keep }))
    await settle()

    act(() => setHidden(true))
    await settle(3000)
    expect(fetcher).toHaveBeenCalledTimes(1)

    act(() => setHidden(false))
    await settle()
    keep = true
    act(() => setHidden(true))
    await settle(2000)

    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it('polls from the start when opened hidden and told to keep going', async () => {
    hidden = true
    const fetcher = vi.fn(async () => 'data')
    renderHook(() => useResource(fetcher, [], { pollMs: 1000, pollWhileHidden: () => true }))
    await settle(2000)

    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('leaves a resource that does not poll alone', async () => {
    const fetcher = vi.fn(async () => 'data')
    renderHook(() => useResource(fetcher, []))
    await settle()

    act(() => setHidden(true))
    act(() => setHidden(false))
    await settle(5000)

    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
