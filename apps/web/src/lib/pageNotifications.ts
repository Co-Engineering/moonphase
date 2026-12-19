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
 * that has a push subscription of its own, since that device is already told.
 * Each session has at most one of these at a time, under a tag of the form the
 * server's per-session push tag takes, so where a browser lets a page's
 * notification and a push replace each other, two copies of one event do.
 */

import { useCallback, useState } from 'react'
import type { ActivityState, Session } from './api'
import { harnessCopy } from './harness'
import { isDesktop, revealDesktopWindow } from './desktop'
import { isSession, type SessionRef, type Transition } from './sessionActivity'

const KEY = 'moonphase.pageNotifications'

/**
 * One tag per session, by its id: `moonphase-session-<id>`, the form of the
 * server's per-session push tag. By id rather than by project and name,
 * because a session closed and started again under the same name is a
 * different session, and must not inherit the old one's notification.
 */
export function sessionTag(sessionId: string): string {
  return `moonphase-session-${sessionId}`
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

/**
 * Whether this page might put up a notification, answered at once: for the
 * session list, which stops polling while the page is hidden unless something
 * acts on it unseen. These notifications are for exactly that time, so the
 * desktop app minimised went quiet when the poll stopped. Errs towards yes
 * (it does not ask whether push reaches this browser), which costs a poll.
 * Browsers keep the pause, since they need switching on first.
 */
export function mayNotifyFromPage(): boolean {
  if (typeof Notification === 'undefined') return false
  if (!readPageNotificationPreference()) return false
  if (Notification.permission === 'denied') return false
  // A browser never asks from a poll, so "default" there means not yet.
  return Notification.permission === 'granted' || isDesktop()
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
  ref: SessionRef
  /** The state it announced. Once the session has moved on, it is stale. */
  announced: ActivityState
}

/** What is on screen now, by session id. */
const shown = new Map<string, Shown>()

function forget(sessionId: string, notification: Notification): void {
  if (shown.get(sessionId)?.notification === notification) shown.delete(sessionId)
}

export interface NotifyOptions {
  /** Open the session in this window. */
  onOpen: (ref: SessionRef) => void
  /** True when Moonphase's own sound alert has just played for this, so
   *  nobody hears two. See alertsFor in sessionActivity. */
  silent: boolean
}

export function notifySession({ session, kind }: Transition, options: NotifyOptions): void {
  if (typeof Notification === 'undefined') return
  const ref = { projectId: session.project_id, session: session.tmux_session }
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
  const previous = shown.get(session.id)
  if (previous) {
    shown.delete(session.id)
    previous.notification.close()
  }

  let notification: Notification
  try {
    notification = new Notification(title, {
      body: `${name}: ${what}`,
      tag: onWindows() ? undefined : sessionTag(session.id),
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
  shown.set(session.id, {
    notification,
    ref,
    announced: kind === 'waiting' ? 'awaiting_input' : 'idle',
  })
  notification.onclose = () => forget(session.id, notification)
  notification.onclick = () => {
    forget(session.id, notification)
    notification.close()
    window.focus()
    revealDesktopWindow()
    options.onOpen(ref)
  }
}

/** Opening a session is reading its notification. */
export function closeSessionNotification(ref: SessionRef): void {
  for (const [id, entry] of shown) {
    if (entry.ref.projectId !== ref.projectId || entry.ref.session !== ref.session) continue
    shown.delete(id)
    entry.notification.close()
  }
}

/**
 * Close the ones that are no longer true: a question answered from a phone, a
 * finished session that was given more to do, or a session that has been
 * closed and is no longer in the list at all. `current` is a list the server
 * has just returned, so missing from it means gone — and a notification for a
 * gone session is worse than stale, since opening it asks for the session by
 * name and starts it again. A session whose state is `unknown` keeps its
 * notification, since nothing says it moved on.
 */
export function closeStaleNotifications(current: Map<string, ActivityState>): void {
  for (const [id, entry] of shown) {
    const now = current.get(id)
    if (now === 'unknown' || now === entry.announced) continue
    shown.delete(id)
    entry.notification.close()
  }
}

/**
 * Where a click on a session's notification lands: the session if it is still
 * in the latest list, its project if not. Closing a session keeps its branch,
 * and attaching to it by name starts it again on that branch — the very thing
 * closing it was meant to stop — so a notification that outlived its session
 * (clicked before the next poll could close it) opens the project instead.
 */
export function whereToOpen(
  ref: SessionRef,
  sessions: Session[] | null,
): { projectId: string; session?: string } {
  const exists = sessions?.some((s) => isSession(s, ref)) ?? false
  return exists ? ref : { projectId: ref.projectId }
}

/** The tab's title, carrying the count so a background tab still says it. */
export function titleWithCount(count: number): string {
  return count > 0 ? `(${count}) Moonphase` : 'Moonphase'
}
