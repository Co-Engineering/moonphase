import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PushStatus, Session } from '../api'

const api = vi.hoisted(() => ({
  pushStatus: vi.fn(),
  subscribePush: vi.fn(),
  unsubscribePush: vi.fn(),
}))
const auth = vi.hoisted(() => ({ currentUserId: vi.fn() }))

vi.mock('../api', () => ({ api }))
vi.mock('../supabase', () => auth)

import {
  deviceStatus,
  disable,
  enable,
  forgetDevice,
  isOutdated,
  keepSubscribed,
  tidyNotifications,
} from '../notifications'

/** A server key, as the API hands it out: base64url, no padding. */
const KEY = 'AQID'
const OTHER_KEY = 'BAUG'

function bytes(base64url: string): ArrayBuffer {
  const raw = atob(base64url.replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(raw, (c) => c.charCodeAt(0)).buffer
}

/**
 * Just enough of a browser to subscribe in: a service worker registration
 * whose push manager hands out fake subscriptions, and a notification shade.
 */
function browser(options: {
  subscription?: string | null
  key?: string
  permission?: NotificationPermission
  shown?: Array<{ data: unknown; close: () => void }>
}) {
  const state: { current: ReturnType<typeof fakeSubscription> | null } = { current: null }

  function fakeSubscription(endpoint: string, key: ArrayBuffer | null) {
    const subscription = {
      endpoint,
      options: { applicationServerKey: key },
      toJSON: () => ({ endpoint, keys: { p256dh: 'p256dh-key', auth: 'auth-secret' } }),
      unsubscribe: vi.fn(async () => {
        if (state.current === subscription) state.current = null
        return true
      }),
    }
    return subscription
  }

  if (options.subscription) {
    state.current = fakeSubscription(options.subscription, bytes(options.key ?? KEY))
  }
  let made = 0
  const pushManager = {
    getSubscription: vi.fn(async () => state.current),
    subscribe: vi.fn(async ({ applicationServerKey }: { applicationServerKey: ArrayBuffer }) => {
      made += 1
      state.current = fakeSubscription(
        `https://fcm.googleapis.com/fcm/send/fresh-${made}`,
        applicationServerKey,
      )
      return state.current
    }),
  }
  const registration = {
    pushManager,
    getNotifications: vi.fn(async () => options.shown ?? []),
  }
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      register: vi.fn(async () => registration),
      getRegistration: vi.fn(async () => registration),
      ready: Promise.resolve(registration),
    },
  })
  vi.stubGlobal('PushManager', function PushManager() {})
  vi.stubGlobal('Notification', {
    permission: options.permission ?? 'granted',
    requestPermission: vi.fn(async () => options.permission ?? 'granted'),
  })
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true })
  const badge = { set: vi.fn(async () => {}), clear: vi.fn(async () => {}) }
  Object.defineProperty(navigator, 'setAppBadge', { configurable: true, value: badge.set })
  Object.defineProperty(navigator, 'clearAppBadge', { configurable: true, value: badge.clear })
  return { state, pushManager, registration, badge }
}

const status = (over: Partial<PushStatus> = {}): PushStatus => ({
  configured: true,
  public_key: KEY,
  subscribed: false,
  ...over,
})

beforeEach(() => {
  localStorage.clear()
  auth.currentUserId.mockResolvedValue('me')
  api.subscribePush.mockResolvedValue(status({ subscribed: true }))
  api.unsubscribePush.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  // @ts-expect-error -- removing the stand-in again
  delete navigator.serviceWorker
})

/**
 * Push status used to be "is this person subscribed anywhere". A second phone
 * was told yes because the first one was, offered only "Turn off", and could
 * never turn itself on.
 */
describe('status for this device', () => {
  it('asks about this browser’s own endpoint', async () => {
    browser({ subscription: 'https://fcm.googleapis.com/fcm/send/this-phone' })
    api.pushStatus.mockResolvedValue(status({ subscribed: true }))

    await deviceStatus()

    expect(api.pushStatus).toHaveBeenCalledWith('https://fcm.googleapis.com/fcm/send/this-phone')
  })

  it('asks about no endpoint at all when this browser has none', async () => {
    browser({ subscription: null })
    api.pushStatus.mockResolvedValue(status())

    await deviceStatus()

    expect(api.pushStatus).toHaveBeenCalledWith(null)
  })
})

/**
 * A signed-out device kept receiving its last user's questions. The
 * subscription goes before the sign-in does, since removing it needs one.
 */
describe('signing out', () => {
  it('removes this device’s subscription from the server and the browser', async () => {
    const { state } = browser({ subscription: 'https://fcm.googleapis.com/fcm/send/this-phone' })
    const subscription = state.current!

    await forgetDevice()

    expect(api.unsubscribePush).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: 'https://fcm.googleapis.com/fcm/send/this-phone' }),
    )
    expect(subscription.unsubscribe).toHaveBeenCalled()
  })

  it('still stops delivery in the browser when the server cannot be reached', async () => {
    const { state } = browser({ subscription: 'https://fcm.googleapis.com/fcm/send/this-phone' })
    const subscription = state.current!
    api.unsubscribePush.mockRejectedValue(new Error('Failed to fetch'))

    await expect(forgetDevice()).resolves.toBeUndefined()
    expect(subscription.unsubscribe).toHaveBeenCalled()
  })

  it('does not hold sign-out up behind a server that never answers', async () => {
    vi.useFakeTimers()
    try {
      const { state } = browser({ subscription: 'https://fcm.googleapis.com/fcm/send/this-phone' })
      const subscription = state.current!
      api.unsubscribePush.mockReturnValue(new Promise(() => {}))

      const done = forgetDevice(3000)
      await vi.advanceTimersByTimeAsync(3000)
      await done

      expect(subscription.unsubscribe).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

/**
 * A browser can replace a subscription on its own, a server prunes one the
 * push service called gone, and a new VAPID key invalidates every old one.
 * Notifications then just stopped until someone opened Settings.
 */
describe('keeping this device subscribed on start', () => {
  it('subscribes again for the person who turned push on here', async () => {
    const { pushManager } = browser({ subscription: null })
    api.pushStatus.mockResolvedValue(status())
    await enable(KEY)
    vi.clearAllMocks()
    // The browser dropped it since.
    await pushManager.getSubscription().then((s) => s?.unsubscribe())
    api.pushStatus.mockResolvedValue(status({ subscribed: false }))

    expect(await keepSubscribed()).toBe(true)
    expect(api.subscribePush).toHaveBeenCalledTimes(1)
  })

  it('comes back on its own after signing out and in again', async () => {
    browser({ subscription: null })
    await enable(KEY)
    await forgetDevice()
    api.subscribePush.mockClear()
    api.pushStatus.mockResolvedValue(status({ subscribed: false }))

    expect(await keepSubscribed()).toBe(true)
    expect(api.subscribePush).toHaveBeenCalledTimes(1)
  })

  it('never subscribes someone else who signs in on the same device', async () => {
    browser({ subscription: null })
    await enable(KEY)
    await forgetDevice()
    api.subscribePush.mockClear()
    auth.currentUserId.mockResolvedValue('someone-else')
    api.pushStatus.mockResolvedValue(status({ subscribed: false }))

    expect(await keepSubscribed()).toBe(false)
    expect(api.subscribePush).not.toHaveBeenCalled()
  })

  it('stays off after being turned off, even with permission still granted', async () => {
    browser({ subscription: null })
    await enable(KEY)
    await disable()
    api.subscribePush.mockClear()
    api.pushStatus.mockResolvedValue(status({ subscribed: false }))

    expect(await keepSubscribed()).toBe(false)
    expect(api.subscribePush).not.toHaveBeenCalled()
  })

  it('never asks for permission it does not already have', async () => {
    browser({ subscription: null, permission: 'default' })
    localStorage.setItem('moonphase.pushOwner', 'me')

    expect(await keepSubscribed()).toBe(false)
    expect(api.pushStatus).not.toHaveBeenCalled()
  })

  it('leaves a subscription the server knows, made with today’s key, alone', async () => {
    browser({ subscription: 'https://fcm.googleapis.com/fcm/send/this-phone' })
    api.pushStatus.mockResolvedValue(status({ subscribed: true }))

    expect(await keepSubscribed()).toBe(false)
    expect(api.subscribePush).not.toHaveBeenCalled()
    // Turned on before the owner was remembered: remembered from now on.
    expect(localStorage.getItem('moonphase.pushOwner')).toBe('me')
  })

  it('replaces a subscription made with a key the server no longer signs with', async () => {
    const { state } = browser({
      subscription: 'https://fcm.googleapis.com/fcm/send/old-key',
      key: OTHER_KEY,
    })
    const old = state.current!
    api.pushStatus.mockResolvedValue(status({ subscribed: true }))

    expect(await keepSubscribed()).toBe(true)
    expect(old.unsubscribe).toHaveBeenCalled()
    expect(api.subscribePush).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: 'https://fcm.googleapis.com/fcm/send/fresh-1' }),
    )
    // And the dead one is not left on the server to keep failing.
    expect(api.unsubscribePush).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: 'https://fcm.googleapis.com/fcm/send/old-key' }),
    )
  })
})

const session = (over: Partial<Session> = {}): Session =>
  ({
    id: 's1',
    activity: 'awaiting_input',
    activity_at: '2026-12-18T10:00:00Z',
    ...over,
  }) as unknown as Session

const SENT = Date.parse('2026-12-18T10:00:05Z')

/**
 * Opening the app used to clear the icon's count while every notification
 * stayed in the shade, so the next push counted an answered question again.
 */
describe('which notifications are outdated', () => {
  it('keeps a question whose session is still waiting', () => {
    expect(isOutdated({ kind: 'awaiting_input', session: 's1', sentAt: SENT }, [session()])).toBe(
      false,
    )
  })

  it('closes a question whose session has moved on since it was sent', () => {
    const answered = session({ activity: 'working', activity_at: '2026-12-18T10:03:00Z' })
    expect(isOutdated({ kind: 'awaiting_input', session: 's1', sentAt: SENT }, [answered])).toBe(
      true,
    )
  })

  it('keeps a question when the list is older than the notification', () => {
    // The list predates the push: it cannot know the session started waiting.
    const before = session({ activity: 'working', activity_at: '2026-12-18T09:59:00Z' })
    expect(isOutdated({ kind: 'awaiting_input', session: 's1', sentAt: SENT }, [before])).toBe(
      false,
    )
  })

  it('closes anything about a session that no longer exists', () => {
    expect(isOutdated({ kind: 'awaiting_input', session: 'gone', sentAt: SENT }, [session()])).toBe(
      true,
    )
  })

  it('closes a "finished" once the app is open, since the app says the same', () => {
    const idle = session({ activity: 'idle' })
    expect(isOutdated({ kind: 'idle', session: 's1', sentAt: SENT }, [idle])).toBe(true)
  })

  it('leaves notifications that are not about a session alone', () => {
    expect(isOutdated({ kind: 'budget', session: null }, [])).toBe(false)
    expect(isOutdated(undefined, [])).toBe(false)
  })
})

describe('tidying the shade when the app opens', () => {
  it('closes outdated notifications and sets the count to what is left', async () => {
    const stale = { data: { kind: 'idle', session: 's1', sentAt: SENT }, close: vi.fn() }
    const waiting = { data: { kind: 'awaiting_input', session: 's2', sentAt: SENT }, close: vi.fn() }
    const budget = { data: { kind: 'budget', session: null }, close: vi.fn() }
    const { badge } = browser({ shown: [stale, waiting, budget] })

    await tidyNotifications([session({ activity: 'idle' }), session({ id: 's2' })])

    expect(stale.close).toHaveBeenCalled()
    expect(waiting.close).not.toHaveBeenCalled()
    expect(budget.close).not.toHaveBeenCalled()
    expect(badge.set).toHaveBeenCalledWith(2)
  })

  it('clears the count when nothing is left', async () => {
    const stale = { data: { kind: 'idle', session: 's1', sentAt: SENT }, close: vi.fn() }
    const { badge } = browser({ shown: [stale] })

    await tidyNotifications([session({ activity: 'idle' })])

    expect(badge.clear).toHaveBeenCalled()
  })
})
