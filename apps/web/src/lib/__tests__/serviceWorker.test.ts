import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * public/sw.js is served as it is, outside the bundle, so it is run here the
 * way a browser runs it: as a script, against a stand-in for the worker's
 * `self`. What it shows for a push and what it does when the browser rotates
 * the subscription are both decided only in there.
 */
const source = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8')

type Handler = (event: unknown) => void

function subscription(endpoint: string, auth: string) {
  return {
    endpoint,
    options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer },
    toJSON: () => ({ endpoint, keys: { p256dh: `${auth}-p256dh`, auth } }),
  }
}

/** `location` is where the worker was loaded from, query and all. */
function worker(location = 'https://moonphase.example.com/sw.js') {
  const handlers: Record<string, Handler> = {}
  const shown: Array<{
    title: string
    options: NotificationOptions & { renotify?: boolean }
    data: unknown
  }> = []
  const badge = { set: vi.fn(async () => {}), clear: vi.fn(async () => {}) }
  const fetch = vi.fn(async () => new Response(null, { status: 204 }))
  const self = {
    addEventListener: (type: string, handler: Handler) => {
      handlers[type] = handler
    },
    skipWaiting: () => {},
    clients: { claim: async () => {}, matchAll: async () => [], openWindow: async () => {} },
    registration: {
      // Shown a moment later, as a real one is: a count taken alongside
      // rather than after would miss it.
      showNotification: async (title: string, options: NotificationOptions) => {
        await new Promise((resolve) => setTimeout(resolve, 0))
        shown.push({ title, options, data: options.data })
      },
      getNotifications: async () => shown,
      pushManager: {
        subscribe: vi.fn(async () => subscription('https://fcm.googleapis.com/fcm/send/new', 'n')),
      },
    },
    navigator: { setAppBadge: badge.set, clearAppBadge: badge.clear, userAgent: 'Firefox' },
    location: { href: location },
  }
  new Function('self', 'fetch', source)(self, fetch)

  async function dispatch(type: string, event: object) {
    const pending: Promise<unknown>[] = []
    handlers[type]({ ...event, waitUntil: (p: Promise<unknown>) => pending.push(p) })
    await Promise.all(pending)
  }

  async function push(payload: object) {
    await dispatch('push', { data: { json: () => payload, text: () => JSON.stringify(payload) } })
    return shown[shown.length - 1]
  }

  return { dispatch, push, shown, badge, fetch, self }
}

const NOW = Date.parse('2026-12-18T12:00:00Z')

afterEach(() => vi.useRealTimers())

function at(now: number) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
}

describe('showing a push', () => {
  it('keeps a question on screen and buzzes even when it replaces one', async () => {
    at(NOW)
    const shown = await worker().push({
      title: 'api · fix-login needs you',
      body: 'Run this command?',
      kind: 'awaiting_input',
      tag: 'moonphase-session-s1',
      session: 's1',
      sent_at: NOW - 1000,
      url: '/?project=p1&session=fix-login',
    })

    expect(shown.options.renotify).toBe(true)
    expect(shown.options.requireInteraction).toBe(true)
    expect(shown.options.tag).toBe('moonphase-session-s1')
    expect(shown.options.body).toBe('Run this command?')
    // What the app reads back to close it once the session has moved on.
    expect(shown.options.data).toEqual({
      url: '/?project=p1&session=fix-login',
      kind: 'awaiting_input',
      session: 's1',
      sentAt: NOW - 1000,
    })
  })

  it('lets "finished" replace the session’s question quietly', async () => {
    // Every push used to renotify, so housekeeping buzzed like news.
    at(NOW)
    const shown = await worker().push({
      title: 'api · fix-login finished',
      body: 'Claude stopped working.',
      kind: 'idle',
      tag: 'moonphase-session-s1',
      session: 's1',
      sent_at: NOW,
    })

    expect(shown.options.renotify).toBe(false)
    expect(shown.options.requireInteraction).toBe(false)
  })

  it('lets a second test push buzz like the first', async () => {
    // A silent second test would say nothing about whether the phone notices.
    const shown = await worker().push({ title: 'Moonphase', body: 'b', kind: 'test' })

    expect(shown.options.renotify).toBe(true)
    expect(shown.options.requireInteraction).toBe(false)
  })

  it('says how long ago a question was asked when it arrives late', async () => {
    // Held by the push service while the phone was off. Still worth showing,
    // since the session may well still be waiting, but not as news.
    at(NOW)
    const shown = await worker().push({
      title: 'api needs you',
      body: 'Run this command?',
      kind: 'awaiting_input',
      sent_at: NOW - 3 * 3600 * 1000,
    })

    expect(shown.options.body).toBe('Was waiting 3h ago. Run this command?')
  })

  it('says when anything else was sent when it arrives late', async () => {
    at(NOW)
    const shown = await worker().push({
      title: 'api finished',
      body: 'Claude stopped working.',
      kind: 'idle',
      sent_at: NOW - 12 * 60 * 1000,
    })

    expect(shown.options.body).toBe('Sent 12 min ago. Claude stopped working.')
  })

  it('leaves a push from a server that sends no time as it is', async () => {
    at(NOW)
    const shown = await worker().push({ title: 'Moonphase', body: 'Hello', kind: 'awaiting_input' })

    expect(shown.options.body).toBe('Hello')
  })

  it('lets a plan-limit warning buzz when it replaces last window’s', async () => {
    // Its tag is the same every window. Replaced in silence, the warning
    // for the new window would go unnoticed until the limit stopped work.
    const shown = await worker().push({
      title: '80% of your 5-hour limit used',
      body: 'It resets at 17:00.',
      kind: 'budget',
      tag: 'moonphase-budget-5-hour',
    })

    expect(shown.options.renotify).toBe(true)
    expect(shown.options.requireInteraction).toBe(false)
  })

  it('counts the new notification on the icon', async () => {
    const sw = worker()
    await sw.push({
      title: 'api needs you',
      body: 'b',
      kind: 'awaiting_input',
      tag: 'moonphase-session-s1',
      session: 's1',
    })

    expect(sw.badge.set).toHaveBeenCalledWith(1)
  })

  it('counts only notifications about a session, as the app does', async () => {
    // A plan-limit warning is nothing waiting for you, and counting it
    // kept the badge up after every session had been dealt with.
    const sw = worker()
    await sw.push({ title: 'api needs you', body: 'b', kind: 'awaiting_input', session: 's1' })
    await sw.push({ title: '80% used', body: 'b', kind: 'budget', tag: 'moonphase-budget-weekly' })

    expect(sw.badge.set).toHaveBeenLastCalledWith(1)
  })

  it('clears the icon when nothing about a session is showing', async () => {
    const sw = worker()
    await sw.push({ title: 'Moonphase', body: 'b', kind: 'test', tag: 'moonphase-test' })

    expect(sw.badge.set).not.toHaveBeenCalled()
    expect(sw.badge.clear).toHaveBeenCalled()
  })
})

/**
 * A browser may replace a subscription on its own and tell only the worker.
 * Until the server hears of it every push goes to the old address and is lost.
 */
describe('the browser replacing the subscription', () => {
  it('hands the new one to the server, vouched for by the old one', async () => {
    const sw = worker()
    await sw.dispatch('pushsubscriptionchange', {
      oldSubscription: subscription('https://fcm.googleapis.com/fcm/send/old', 'old-auth'),
      newSubscription: subscription('https://fcm.googleapis.com/fcm/send/rotated', 'new-auth'),
    })

    expect(sw.fetch).toHaveBeenCalledTimes(1)
    const [url, init] = sw.fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/notifications/renew')
    expect(JSON.parse(init.body as string)).toEqual({
      old_endpoint: 'https://fcm.googleapis.com/fcm/send/old',
      old_auth: 'old-auth',
      endpoint: 'https://fcm.googleapis.com/fcm/send/rotated',
      p256dh: 'new-auth-p256dh',
      auth: 'new-auth',
      user_agent: 'Firefox',
    })
  })

  it('subscribes again with the same key when the browser gives no new one', async () => {
    // Firefox's way: only the old subscription comes with the event.
    const sw = worker()
    await sw.dispatch('pushsubscriptionchange', {
      oldSubscription: subscription('https://fcm.googleapis.com/fcm/send/old', 'old-auth'),
      newSubscription: null,
    })

    expect(sw.self.registration.pushManager.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: expect.any(ArrayBuffer),
    })
    const [, init] = sw.fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(init.body as string).endpoint).toBe('https://fcm.googleapis.com/fcm/send/new')
  })

  it('renews through the API host the page named, not the page’s own origin', async () => {
    // The app can talk to a host other than the one that served it. Asked
    // of its own origin, the renewal was a 404 and the server kept sending
    // to the dead address.
    const sw = worker(
      'https://app.example.com/sw.js?api=' + encodeURIComponent('https://api.example.com'),
    )
    await sw.dispatch('pushsubscriptionchange', {
      oldSubscription: subscription('https://fcm.googleapis.com/fcm/send/old', 'old-auth'),
      newSubscription: subscription('https://fcm.googleapis.com/fcm/send/rotated', 'new-auth'),
    })

    const [url] = sw.fetch.mock.calls[0] as unknown as [string]
    expect(url).toBe('https://api.example.com/api/notifications/renew')
  })

  it('ignores a named host that is not a web address', async () => {
    const sw = worker('https://app.example.com/sw.js?api=javascript%3Aalert(1)')
    await sw.dispatch('pushsubscriptionchange', {
      oldSubscription: subscription('https://fcm.googleapis.com/fcm/send/old', 'old-auth'),
      newSubscription: subscription('https://fcm.googleapis.com/fcm/send/rotated', 'new-auth'),
    })

    const [url] = sw.fetch.mock.calls[0] as unknown as [string]
    expect(url).toBe('/api/notifications/renew')
  })

  it('sends nothing when there is no old subscription to vouch for the new one', async () => {
    const sw = worker()
    await sw.dispatch('pushsubscriptionchange', {
      oldSubscription: null,
      newSubscription: subscription('https://fcm.googleapis.com/fcm/send/rotated', 'new-auth'),
    })

    expect(sw.fetch).not.toHaveBeenCalled()
  })
})
