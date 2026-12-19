import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '../api'
import type { Transition } from '../sessionActivity'

/**
 * A stand-in for the browser's Notification: records what was shown, and lets
 * a test click or close one the way the OS would.
 */
class FakeNotification {
  static permission: NotificationPermission = 'granted'
  static requestPermission = vi.fn(async () => FakeNotification.permission)
  static shown: FakeNotification[] = []
  onclick: (() => void) | null = null
  onclose: (() => void) | null = null
  closed = false
  constructor(
    public title: string,
    public options: NotificationOptions = {},
  ) {
    FakeNotification.shown.push(this)
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.onclose?.()
  }
}

const win = window as unknown as {
  moonphase?: { desktop: boolean; platform: string; revealWindow?: () => void }
}

// The module keeps the notifications it has on screen, so each test gets a
// fresh copy rather than inheriting the last one's.
async function load() {
  vi.resetModules()
  return import('../pageNotifications')
}

const session = (over: Partial<Session> = {}): Session =>
  ({
    id: 's1',
    project_id: 'p1',
    project_name: 'hello_world',
    tmux_session: 'olol',
    display_name: null,
    harness: 'claude_code',
    activity_detail: null,
    is_mine: true,
    ...over,
  }) as unknown as Session

const waitingOn = (over: Partial<Session> = {}): Transition => ({
  session: session(over),
  kind: 'waiting',
})

beforeEach(() => {
  FakeNotification.permission = 'granted'
  FakeNotification.shown = []
  FakeNotification.requestPermission.mockClear()
  vi.stubGlobal('Notification', FakeNotification)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete win.moonphase
  delete (navigator as { serviceWorker?: unknown }).serviceWorker
  window.localStorage.clear()
})

/**
 * The form the server's per-session push tag takes, so a browser that lets a
 * page's notification and a push replace each other shows one event once.
 */
describe('sessionTag', () => {
  it('names the session by its id', async () => {
    const { sessionTag } = await load()
    expect(sessionTag('s1')).toBe('moonphase-session-s1')
  })
})

/**
 * Who gets these. The desktop app has nothing else, so it is on there; a
 * browser has push, so this is a fallback someone turns on — and even then it
 * must stay out of the way on a device push already reaches.
 */
describe('pageNotificationsAllowed', () => {
  it('is on in the desktop app without anyone asking', async () => {
    win.moonphase = { desktop: true, platform: 'darwin' }
    const { pageNotificationsAllowed } = await load()
    expect(await pageNotificationsAllowed()).toBe(true)
  })

  it('is off in a browser until switched on in Settings', async () => {
    const { pageNotificationsAllowed } = await load()
    expect(await pageNotificationsAllowed()).toBe(false)
  })

  it('is on in a browser that was switched on and has no push of its own', async () => {
    window.localStorage.setItem('moonphase.pageNotifications', 'on')
    const { pageNotificationsAllowed } = await load()
    expect(await pageNotificationsAllowed()).toBe(true)
  })

  it('stays quiet in a browser that push already reaches', async () => {
    window.localStorage.setItem('moonphase.pageNotifications', 'on')
    vi.stubGlobal('PushManager', class {})
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        getRegistration: async () => ({
          pushManager: { getSubscription: async () => ({ endpoint: 'https://push.test' }) },
        }),
      },
    })
    const { pageNotificationsAllowed } = await load()
    expect(await pageNotificationsAllowed()).toBe(false)
  })

  it('never asks a browser for permission from a poll', async () => {
    window.localStorage.setItem('moonphase.pageNotifications', 'on')
    FakeNotification.permission = 'default'
    const { pageNotificationsAllowed } = await load()
    expect(await pageNotificationsAllowed()).toBe(false)
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled()
  })

  it('respects being switched off in the desktop app', async () => {
    win.moonphase = { desktop: true, platform: 'linux' }
    window.localStorage.setItem('moonphase.pageNotifications', 'off')
    const { pageNotificationsAllowed } = await load()
    expect(await pageNotificationsAllowed()).toBe(false)
  })

  it('is off where the browser has no notifications at all', async () => {
    win.moonphase = { desktop: true, platform: 'darwin' }
    vi.stubGlobal('Notification', undefined)
    const { pageNotificationsAllowed } = await load()
    expect(await pageNotificationsAllowed()).toBe(false)
  })
})

/**
 * The session list stops polling while the page is hidden unless something
 * acts on it unseen, and these notifications are for exactly that time.
 */
describe('mayNotifyFromPage', () => {
  it('keeps the desktop app polling while minimised', async () => {
    win.moonphase = { desktop: true, platform: 'darwin' }
    FakeNotification.permission = 'default'
    const { mayNotifyFromPage } = await load()
    expect(mayNotifyFromPage()).toBe(true)
  })

  it('lets a browser stop, unless it was switched on and allowed', async () => {
    const first = await load()
    expect(first.mayNotifyFromPage()).toBe(false)

    window.localStorage.setItem('moonphase.pageNotifications', 'on')
    FakeNotification.permission = 'default'
    expect((await load()).mayNotifyFromPage()).toBe(false)

    FakeNotification.permission = 'granted'
    expect((await load()).mayNotifyFromPage()).toBe(true)
  })

  it('lets it stop once switched off or refused', async () => {
    win.moonphase = { desktop: true, platform: 'linux' }
    FakeNotification.permission = 'denied'
    expect((await load()).mayNotifyFromPage()).toBe(false)

    FakeNotification.permission = 'granted'
    window.localStorage.setItem('moonphase.pageNotifications', 'off')
    expect((await load()).mayNotifyFromPage()).toBe(false)
  })
})

describe('notifySession', () => {
  it('says which project and session, under the session’s tag', async () => {
    const { notifySession } = await load()
    notifySession(waitingOn({ activity_detail: 'Do you want to proceed?' }), {
      onOpen: () => {},
      silent: false,
    })
    const [shown] = FakeNotification.shown
    expect(shown.title).toBe('hello_world needs you')
    expect(shown.options.body).toBe('olol: Do you want to proceed?')
    expect(shown.options.tag).toBe('moonphase-session-s1')
  })

  it('says finished in the words the server uses', async () => {
    const { notifySession } = await load()
    notifySession({ session: session(), kind: 'finished' }, { onOpen: () => {}, silent: false })
    expect(FakeNotification.shown[0].title).toBe('hello_world finished')
    expect(FakeNotification.shown[0].options.body).toBe('olol: Claude stopped working.')
  })

  it('stays silent when Moonphase is playing its own sound', async () => {
    const { notifySession } = await load()
    notifySession(waitingOn(), { onOpen: () => {}, silent: true })
    expect(FakeNotification.shown[0].options.silent).toBe(true)
  })

  it('opens the session it is about when clicked', async () => {
    const reveal = vi.fn()
    win.moonphase = { desktop: true, platform: 'darwin', revealWindow: reveal }
    // jsdom has no window to raise.
    vi.spyOn(window, 'focus').mockImplementation(() => {})
    const onOpen = vi.fn()
    const { notifySession } = await load()
    notifySession(waitingOn(), { onOpen, silent: false })

    FakeNotification.shown[0].onclick?.()

    expect(onOpen).toHaveBeenCalledWith({ projectId: 'p1', session: 'olol' })
    expect(reveal).toHaveBeenCalled()
    expect(FakeNotification.shown[0].closed).toBe(true)
  })

  it('replaces the last one for the same session instead of stacking', async () => {
    const { notifySession } = await load()
    notifySession({ session: session(), kind: 'finished' }, { onOpen: () => {}, silent: false })
    notifySession(waitingOn(), { onOpen: () => {}, silent: false })
    expect(FakeNotification.shown.map((n) => n.closed)).toEqual([true, false])
  })

  it('leaves the tag off on Windows, which drops or swallows tagged toasts', async () => {
    win.moonphase = { desktop: true, platform: 'win32' }
    const { notifySession } = await load()
    notifySession(waitingOn(), { onOpen: () => {}, silent: false })
    notifySession(waitingOn(), { onOpen: () => {}, silent: false })
    expect(FakeNotification.shown[1].options.tag).toBeUndefined()
    // Without a tag to replace it, the earlier one is closed by hand.
    expect(FakeNotification.shown[0].closed).toBe(true)
  })
})

/**
 * A notification that is no longer true is worse than none: it sends you to a
 * question already answered from your phone.
 */
describe('closing notifications', () => {
  it('closes a session’s notification when it is opened in the app', async () => {
    const { closeSessionNotification, notifySession } = await load()
    notifySession(waitingOn(), { onOpen: () => {}, silent: false })
    closeSessionNotification({ projectId: 'p1', session: 'olol' })
    expect(FakeNotification.shown[0].closed).toBe(true)
  })

  it('closes a question once the session has moved on from it', async () => {
    const { closeStaleNotifications, notifySession } = await load()
    notifySession(waitingOn(), { onOpen: () => {}, silent: false })
    closeStaleNotifications(new Map([['s1', 'working']]))
    expect(FakeNotification.shown[0].closed).toBe(true)
  })

  it('keeps one whose session is still in the state it announced', async () => {
    const { closeStaleNotifications, notifySession } = await load()
    notifySession(waitingOn(), { onOpen: () => {}, silent: false })
    closeStaleNotifications(new Map([['s1', 'awaiting_input']]))
    expect(FakeNotification.shown[0].closed).toBe(false)
  })

  it('keeps one whose session cannot currently be seen', async () => {
    // Unknown means the monitor has not looked lately, not that it moved on.
    const { closeStaleNotifications, notifySession } = await load()
    notifySession(waitingOn(), { onOpen: () => {}, silent: false })
    closeStaleNotifications(new Map([['s1', 'unknown']]))
    expect(FakeNotification.shown[0].closed).toBe(false)
  })

  it('closes one whose session has been closed and left the list', async () => {
    // Clicking it would have asked for the session by name and started it
    // again on its kept branch.
    const { closeStaleNotifications, notifySession } = await load()
    notifySession(waitingOn(), { onOpen: () => {}, silent: false })
    closeStaleNotifications(new Map([['s2', 'working']]))
    expect(FakeNotification.shown[0].closed).toBe(true)
  })

  it('closes only the opened session’s notification, not its neighbours’', async () => {
    const { closeSessionNotification, notifySession } = await load()
    notifySession(waitingOn(), { onOpen: () => {}, silent: false })
    notifySession(waitingOn({ id: 's2', tmux_session: 'other' }), {
      onOpen: () => {},
      silent: false,
    })
    closeSessionNotification({ projectId: 'p1', session: 'other' })
    expect(FakeNotification.shown.map((n) => n.closed)).toEqual([false, true])
  })
})

/**
 * A notification can be clicked after its session was closed elsewhere and
 * before a poll could take it down. Opening that session by name would start
 * it again on the branch closing it kept, so the click lands on its project.
 */
describe('whereToOpen', () => {
  const ref = { projectId: 'p1', session: 'olol' }

  it('opens the session while it is still in the list', async () => {
    const { whereToOpen } = await load()
    expect(whereToOpen(ref, [session()])).toEqual(ref)
  })

  it('opens only the project once the session has gone', async () => {
    const { whereToOpen } = await load()
    expect(whereToOpen(ref, [session({ tmux_session: 'another' })])).toEqual({
      projectId: 'p1',
    })
  })

  it('opens only the project when there is no list to check against', async () => {
    const { whereToOpen } = await load()
    expect(whereToOpen(ref, null)).toEqual({ projectId: 'p1' })
  })
})

/**
 * The count in the title is what a background browser tab, and a Windows
 * taskbar with no badge, has to go on.
 */
describe('titleWithCount', () => {
  it('leads with the count while something is waiting', async () => {
    const { titleWithCount } = await load()
    expect(titleWithCount(2)).toBe('(2) Moonphase')
  })

  it('is the plain name when nothing is', async () => {
    const { titleWithCount } = await load()
    expect(titleWithCount(0)).toBe('Moonphase')
  })
})
