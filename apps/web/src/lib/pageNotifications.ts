/**
 * Notifications raised by the open page itself, for where push cannot reach.
 *
 * Push is how Moonphase tells you something with the app closed, and it needs
 * a service worker and a push service behind the browser. The desktop app has
 * neither — Electron ships no push service, and its page is a file on disk —
 * so until this existed a desktop user heard a chime at best. A browser on a
 * computer that was never enrolled is in the same place.
 *
 * What makes this safe to run alongside push: it stays quiet on any device
 * that has a push subscription of its own (that device is already told), and
 * it tags each notification the way the server tags a push for the same
 * session, so two copies of one event replace each other instead of stacking.
 */

import { useCallback, useState } from 'react'
import type { ActivityState } from './api'
import { harnessCopy } from './harness'
import { isDesktop, revealDesktopWindow } from './desktop'
import type { SessionRef, Transition } from './sessionActivity'

const KEY = 'moonphase.pageNotifications'

/** One tag per session, the same one the server's push uses for it. */
export function sessionTag(ref: SessionRef): string {
  return `moonphase-${ref.projectId}-${ref.session}`
}

/**
 * On unless switched off in the desktop app, which has no other way to tell
 * you anything. Off unless switched on in a browser: there push is the way,
 * and a tab that starts asking for notification permission on its own is one
 * people learn to block.
 */
export function readPageNotificationPreference(): boolean {
  try {
    const raw = window.localStorage.getItem(KEY)
    if (raw === 'on') return true
    if (raw === 'off') return false
  } catch {
    // Private browsing: fall through to the default.
  }
  return isDesktop()
}

export function usePageNotificationPreference() {
  const [enabled, setEnabled] = useState(() => readPageNotificationPreference())
  const update = useCallback((next: boolean) => {
    try {
      window.localStorage.setItem(KEY, next ? 'on' : 'off')
    } catch {
      // The choice just won't survive a reload.
    }
    setEnabled(next)
  }, [])
  return [enabled, update] as const
}

/**
 * Whether this browser — not the account — is enrolled for push. The server's
 * `subscribed` means any of your devices, and a phone being enrolled says
 * nothing about whether this computer will hear about anything.
 */
export async function hasOwnPushSubscription(): Promise<boolean> {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return false
    const registration = await navigator.serviceWorker.getRegistration('/')
    return Boolean(await registration?.pushManager.getSubscription())
  } catch {
    // Unable to ask is unable to receive, so this device is not covered.
    return false
  }
}

/** Asked at the moment there is something to say, so a change in Settings or
 *  in the browser's permission applies straight away. */
export async function pageNotificationsAllowed(): Promise<boolean> {
  if (typeof Notification === 'undefined') return false
  if (!readPageNotificationPreference()) return false
  if (Notification.permission === 'denied') return false
  if (Notification.permission === 'default') {
    // Electron answers this itself without showing anything, so asking is a
    // formality there. A browser must only ever ask because someone pressed
    // something in Settings, never out of the blue from a poll.
    if (!isDesktop()) return false
    if ((await Notification.requestPermission()) !== 'granted') return false
  }
  if (isDesktop()) return true
  return !(await hasOwnPushSubscription())
}

/**
 * Windows drops a toast whose tag is long, and closes one that reuses a tag
 * the moment it appears, which also swallows its click. There the previous
 * notification for a session is closed by hand instead of replaced by tag.
 */
function onWindows(): boolean {
  return window.moonphase?.platform === 'win32' || /^win/i.test(navigator.platform)
}

interface Shown {
  notification: Notification
  sessionId: string
  /** The state it announced. Once the session has moved on, it is stale. */
  announced: ActivityState
}

const shown = new Map<string, Shown>()

function forget(tag: string, notification: Notification): void {
  if (shown.get(tag)?.notification === notification) shown.delete(tag)
}

export interface NotifyOptions {
  /** Open the session in this window. */
  onOpen: (ref: SessionRef) => void
  /** True when Moonphase plays its own sound, so nobody hears two. */
  silent: boolean
}

export function notifySession({ session, kind }: Transition, options: NotifyOptions): void {
  if (typeof Notification === 'undefined') return
  const ref = { projectId: session.project_id, session: session.tmux_session }
  const tag = sessionTag(ref)
  const project = session.project_name ?? 'Moonphase'
  const name = session.display_name ?? session.tmux_session
  const agent = harnessCopy(session.harness).agent
  // The project leads, as in a push, and the session follows, because the
  // project alone cannot tell two of your sessions in it apart.
  const title = kind === 'waiting' ? `${project} needs you` : `${project} finished`
  const what =
    kind === 'waiting'
      ? (session.activity_detail || `${agent} is waiting for an answer.`)
      : `${agent} stopped working.`

  // Closed first rather than left to the tag: a replacement under the same
  // tag arrives without a sound or a banner, and a session that finished an
  // hour ago and is now asking something is news.
  const previous = shown.get(tag)
  if (previous) {
    shown.delete(tag)
    previous.notification.close()
  }

  let notification: Notification
  try {
    notification = new Notification(title, {
      body: `${name}: ${what}`,
      tag: onWindows() ? undefined : tag,
      silent: options.silent,
      // The desktop app's notifications carry the app's own icon already; a
      // browser's would otherwise carry the browser's.
      icon: isDesktop() ? undefined : new URL('icon-192.png', document.baseURI).href,
      // A question waits for an answer; it should not slide away on its own.
      requireInteraction: kind === 'waiting',
    })
  } catch {
    // Some browsers have the constructor and refuse to use it from a page.
    return
  }
  shown.set(tag, {
    notification,
    sessionId: session.id,
    announced: kind === 'waiting' ? 'awaiting_input' : 'idle',
  })
  notification.onclose = () => forget(tag, notification)
  notification.onclick = () => {
    forget(tag, notification)
    notification.close()
    window.focus()
    revealDesktopWindow()
    options.onOpen(ref)
  }
}

/** Opening a session is reading its notification. */
export function closeSessionNotification(ref: SessionRef): void {
  const tag = sessionTag(ref)
  const entry = shown.get(tag)
  if (!entry) return
  shown.delete(tag)
  entry.notification.close()
}

/**
 * Close the ones that are no longer true: a question answered from a phone, or
 * a finished session that was given more to do. A session whose state is not
 * currently known keeps its notification, since nothing says it moved on.
 */
export function closeStaleNotifications(current: Map<string, ActivityState>): void {
  for (const [tag, entry] of shown) {
    const now = current.get(entry.sessionId)
    if (!now || now === 'unknown' || now === entry.announced) continue
    shown.delete(tag)
    entry.notification.close()
  }
}

/** The tab's title, carrying the count so a background tab still says it. */
export function titleWithCount(count: number): string {
  return count > 0 ? `(${count}) Moonphase` : 'Moonphase'
}
