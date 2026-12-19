import { api, type PushStatus, type Session } from './api'
import { isDesktop } from './desktop'
import { currentHost } from './host'
import { currentUserId } from './supabase'

/**
 * Web push enrolment.
 *
 * Three things must line up before a notification can arrive — a registered
 * service worker, browser permission, and a subscription the backend knows
 * about — and any one of them failing is silent. So each step reports what
 * went wrong rather than returning a bare false.
 *
 * All of it is per device. A person with a phone and a tablet has two
 * subscriptions, and what one of them is doing says nothing about the other.
 */

export type PushSupport =
  | { supported: true }
  | { supported: false; reason: string; fix?: string }

/** Running from the home screen rather than in a browser tab. */
export function isInstalled(): boolean {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    // Safari's own, predating the standard and still the only one it sets.
    (navigator as { standalone?: boolean }).standalone === true
  )
}

/** iPhone, iPad — including iPadOS, which claims to be a Mac with a touchscreen. */
export function isApplePhone(): boolean {
  const ua = navigator.userAgent
  if (/iphone|ipod|ipad/i.test(ua)) return true
  return /macintosh/i.test(ua) && navigator.maxTouchPoints > 1
}

/**
 * Whether a notification can arrive on this device, and if not, what to do.
 *
 * The reason matters more than the verdict. On an iPhone, Safari exposes no
 * PushManager at all until the site has been added to the Home Screen, so the
 * honest report — "this browser has no push support" — is both true and
 * useless: the browser does support it, once installed. Anyone reading that
 * would conclude Moonphase does not work on their phone and stop.
 */
export function pushSupport(): PushSupport {
  // First, because every check below passes in Electron and the failure only
  // comes later, from a service worker that cannot register on a page loaded
  // from disk and a push service Electron does not ship.
  if (isDesktop()) {
    return {
      supported: false,
      reason: 'The desktop app cannot receive push.',
      fix:
        'It shows its own notifications while it is running (below). To hear ' +
        'about a session with the app closed, enable push on your phone.',
    }
  }
  if (!window.isSecureContext) {
    // Almost always a phone pointed at a plain-http address on a home network.
    return {
      supported: false,
      reason: 'Notifications need a secure connection.',
      fix:
        'Serve Moonphase over HTTPS — a reverse proxy, or a Tailscale or ' +
        'Cloudflare tunnel. Browsers allow this on localhost only.',
    }
  }
  if (!('serviceWorker' in navigator)) {
    return { supported: false, reason: 'This browser has no service worker support.' }
  }
  if (!('PushManager' in window)) {
    if (isApplePhone() && !isInstalled()) {
      return {
        supported: false,
        reason: 'Add Moonphase to your Home Screen first.',
        fix:
          'On iPhone and iPad, notifications only work from an installed app. ' +
          'Tap Share, then "Add to Home Screen", open it from there, and come ' +
          'back to this screen. Needs iOS 16.4 or later.',
      }
    }
    if (isApplePhone()) {
      return {
        supported: false,
        reason: 'This version of iOS cannot receive web notifications.',
        fix: 'Web push arrived in iOS 16.4.',
      }
    }
    return { supported: false, reason: 'This browser has no push support.' }
  }
  return { supported: true }
}

/**
 * The count on the app icon, which is the part that makes it feel like an app
 * rather than a bookmark. Supported on installed apps on Android and on iOS
 * 16.4+; a no-op everywhere else, which is why nothing checks first.
 */
export async function setBadge(count: number): Promise<void> {
  const nav = navigator as {
    setAppBadge?: (n?: number) => Promise<void>
    clearAppBadge?: () => Promise<void>
  }
  try {
    if (count > 0) await nav.setAppBadge?.(count)
    else await nav.clearAppBadge?.()
  } catch {
    // Unsupported, or denied. The notification itself still arrives.
  }
}

/**
 * The applicationServerKey must be raw bytes, not the base64url string.
 *
 * Returned as an ArrayBuffer rather than a Uint8Array: the DOM types require a
 * view backed by a plain ArrayBuffer, and a bare Uint8Array is typed as
 * possibly backed by a SharedArrayBuffer.
 */
function decodeKey(base64url: string): ArrayBuffer {
  const padding = '='.repeat((4 - (base64url.length % 4)) % 4)
  const base64 = (base64url + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = window.atob(base64)
  const bytes = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i)
  return bytes.buffer
}

export async function registerWorker(): Promise<ServiceWorkerRegistration> {
  return navigator.serviceWorker.register(workerUrl(currentHost()), { scope: '/' })
}

/**
 * The worker's own address, naming the API host when it is not this page's.
 *
 * The worker renews a subscription the browser replaced by calling the API
 * itself (see sw.js), and it cannot read the host the page chose: that lives
 * in the page's storage. Without this it called the page's own origin, which
 * is a 404, or some other instance, wherever the app talks to a host it was
 * not served from. Left off when they are the same, so the common case keeps
 * the one address every existing install was registered with.
 */
export function workerUrl(host: string): string {
  if (!host || host === window.location.origin) return '/sw.js'
  return `/sw.js?api=${encodeURIComponent(host)}`
}

function serialise(subscription: PushSubscription) {
  const json = subscription.toJSON()
  const keys = json.keys ?? {}
  if (!keys.p256dh || !keys.auth) {
    throw new Error('The browser returned a subscription without encryption keys.')
  }
  return {
    endpoint: subscription.endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    user_agent: navigator.userAgent.slice(0, 200),
  }
}

/** This browser's own push subscription, or null if it holds none. */
export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!('serviceWorker' in navigator)) return null
  const registration = await navigator.serviceWorker.getRegistration('/')
  return (await registration?.pushManager?.getSubscription()) ?? null
}

/**
 * Whether this device is subscribed, asked by its own endpoint.
 *
 * Asking "is this person subscribed" was the bug: a second phone was told
 * yes because the first one was, offered only "Turn off", and could never
 * turn itself on.
 */
export async function deviceStatus(): Promise<PushStatus> {
  const subscription = await currentSubscription().catch(() => null)
  return api.pushStatus(subscription?.endpoint ?? null)
}

/**
 * Who turned push on in this browser, so it can be turned back on for them.
 *
 * Kept when they sign out, which removes the subscription itself: signing
 * back in then restores what they had rather than quietly losing it. Removed
 * only by turning push off, which is the one way to say "not on this device".
 * Someone else signing in here is never subscribed on the first person's say.
 */
const OWNER_KEY = 'moonphase.pushOwner'

function readOwner(): string | null {
  try {
    return localStorage.getItem(OWNER_KEY)
  } catch {
    return null
  }
}

function writeOwner(userId: string | null): void {
  try {
    if (userId) localStorage.setItem(OWNER_KEY, userId)
    else localStorage.removeItem(OWNER_KEY)
  } catch {
    // Without storage this device simply is not re-subscribed on its own.
  }
}

/** Whether `subscription` was made with `publicKey`. True when it cannot tell. */
function madeWith(subscription: PushSubscription, publicKey: string): boolean {
  const key = subscription.options?.applicationServerKey
  if (!key) return true
  const have = new Uint8Array(key)
  const want = new Uint8Array(decodeKey(publicKey))
  return have.length === want.length && have.every((byte, i) => byte === want[i])
}

/**
 * Subscribe this browser afresh and tell the server.
 *
 * Never reuses an existing subscription: subscribing twice with a different
 * key throws, which happens whenever the VAPID keypair has been regenerated.
 * The one it replaces is removed from the server too, or every push would
 * go on being sent to an address nothing listens on.
 */
async function subscribe(
  registration: ServiceWorkerRegistration,
  publicKey: string,
): Promise<void> {
  const previous = await registration.pushManager.getSubscription()
  const stale = previous ? safeSerialise(previous) : null
  if (previous) await previous.unsubscribe().catch(() => undefined)

  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: decodeKey(publicKey),
  })
  await api.subscribePush(serialise(subscription))
  if (stale && stale.endpoint !== subscription.endpoint) {
    await api.unsubscribePush(stale).catch(() => undefined)
  }
}

function safeSerialise(subscription: PushSubscription) {
  try {
    return serialise(subscription)
  } catch {
    return null
  }
}

export async function enable(publicKey: string): Promise<void> {
  const support = pushSupport()
  if (!support.supported) throw new Error(support.reason)

  const registration = await registerWorker()
  await navigator.serviceWorker.ready

  const permission = await Notification.requestPermission()
  if (permission !== 'granted') {
    throw new Error(
      permission === 'denied'
        ? 'Notifications are blocked for this site. Allow them in your browser settings.'
        : 'Notification permission was dismissed.',
    )
  }

  await subscribe(registration, publicKey)
  writeOwner(await currentUserId())
}

/**
 * Stop this device's notifications: on the server, and in the browser.
 *
 * The browser half runs even when the server cannot be reached, because it
 * is the half that actually stops delivery. The push service then answers
 * the server's next attempt with "gone", and the server forgets the device.
 */
async function drop(serverWithinMs?: number): Promise<void> {
  const subscription = await currentSubscription()
  if (!subscription) return
  const input = safeSerialise(subscription)
  const server = input ? api.unsubscribePush(input) : Promise.resolve()
  try {
    if (serverWithinMs === undefined) await server
    else await Promise.race([server.catch(() => undefined), delay(serverWithinMs)])
  } finally {
    await subscription.unsubscribe().catch(() => undefined)
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

export async function disable(): Promise<void> {
  writeOwner(null)
  await drop()
}

/**
 * Before signing out: a signed-out device must not keep receiving someone's
 * questions. Runs before the session ends, since removing the subscription
 * is an API call and needs the sign-in to make it.
 *
 * Never throws and never holds sign-out up for long. A server that does not
 * answer within `withinMs` is left to learn from the push service instead.
 */
export async function forgetDevice(withinMs = 3000): Promise<void> {
  try {
    await drop(withinMs)
  } catch {
    // Signing out matters more than tidying up after it.
  }
}

/**
 * On start: keep this device subscribed for whoever turned push on here.
 *
 * A browser can drop or replace a subscription on its own, a server can
 * prune one after a failed delivery, and a regenerated VAPID key quietly
 * invalidates every old one. Each of these used to mean notifications
 * stopped until someone thought to open Settings. Only runs where permission
 * is already granted: it never asks, so it never interrupts.
 *
 * Returns whether it (re)subscribed, for tests.
 */
export async function keepSubscribed(): Promise<boolean> {
  if (!pushSupport().supported) return false
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false
  const userId = await currentUserId()
  if (!userId) return false

  const existing = await currentSubscription()
  const status = await api.pushStatus(existing?.endpoint ?? null)
  if (!status.configured || !status.public_key) return false

  if (status.subscribed) {
    // Turned on before the owner was remembered; it is theirs now.
    writeOwner(userId)
    if (existing && madeWith(existing, status.public_key)) {
      // Registered again only so the worker learns the API host, should it
      // have changed since (see workerUrl). The subscription is untouched.
      await registerWorker().catch(() => undefined)
      return false
    }
  } else if (readOwner() !== userId) {
    // Not this person's to keep. A subscription the browser still holds is
    // then someone else's: whoever was signed in here before and did not
    // use Sign out (their sign-in expired, or was ended elsewhere), so
    // forgetDevice never ran. Left alone, their questions would go on
    // arriving on the phone this person now uses. Ended in the browser
    // only, since their server row is not ours to remove: the push service
    // answers the next push to it with "gone", and the server forgets it.
    if (existing) await existing.unsubscribe().catch(() => undefined)
    return false
  }

  // Always a fresh subscription rather than re-sending the one the browser
  // still holds: the server most often forgets one because the push service
  // said it was gone, and sending it back would only repeat that next time.
  const registration = await registerWorker()
  await navigator.serviceWorker.ready
  await subscribe(registration, status.public_key)
  return true
}

/** What public/sw.js puts on every notification it shows. */
export interface NotificationData {
  url?: string
  kind?: string | null
  session?: string | null
  sentAt?: number | null
}

/**
 * Whether a notification no longer says anything true.
 *
 * Of those not about a session, only a budget warning is left alone: it is
 * true until its window resets. The test push has done its job once the app
 * is open again. One with no kind at all was shown by the worker from before
 * notifications were per session; nothing would ever replace it, so it would
 * otherwise sit in the shade for good.
 *
 * About a session: one that is gone or no longer running, or an
 * announcement such as "finished" (the app now on screen shows the same
 * thing), is done with. A stopped session keeps the activity it last had,
 * since nothing watches it any more, so "still awaiting input" there is a
 * question nobody can answer. A question stays until the session has moved
 * on, and only a change recorded after the push was sent counts as moving
 * on: the session list can be older than the notification, and closing a
 * question that has only just arrived because of a stale list would hide the
 * one thing that matters.
 */
export function isOutdated(data: NotificationData | null | undefined, sessions: Session[]): boolean {
  if (!data) return false
  if (!data.session) return data.kind !== 'budget'
  const session = sessions.find((s) => s.id === data.session)
  if (!session || session.state !== 'running') return true
  if (data.kind !== 'awaiting_input') return true
  if (session.activity === 'awaiting_input') return false
  if (typeof data.sentAt !== 'number' || !session.activity_at) return false
  return Date.parse(session.activity_at) > data.sentAt
}

/**
 * Whether a notification counts towards the icon's badge: only those about
 * a session. sw.js counts the same way (countWaiting); the two must agree or
 * the badge changes meaning between a push and opening the app.
 *
 * A budget warning is not something waiting for you, and counting it kept
 * the badge up after everything else was dealt with, with nothing that would
 * ever close it.
 */
export function countsOnBadge(data: NotificationData | null | undefined): boolean {
  return Boolean(data?.session)
}

/**
 * Close notifications that are no longer true, then set the icon's count to
 * what is left.
 *
 * Opening the app used to clear the count outright, while every notification
 * stayed in the shade; the service worker then counted those again on the
 * next push, so a question answered hours ago went on adding to the badge.
 * The count is still what is in the shade (see countsOnBadge), but now only
 * what is still true is left there, so what it counts after this is the
 * questions still waiting.
 */
export async function tidyNotifications(sessions: Session[]): Promise<void> {
  try {
    const registration =
      'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration('/') : undefined
    if (!registration?.getNotifications) {
      await setBadge(0)
      return
    }
    const shown = await registration.getNotifications()
    let left = 0
    for (const notification of shown) {
      const data = notification.data as NotificationData | undefined
      if (isOutdated(data, sessions)) {
        notification.close()
      } else if (countsOnBadge(data)) {
        left += 1
      }
    }
    await setBadge(left)
  } catch {
    // Unsupported here. The notifications themselves are unaffected.
  }
}
