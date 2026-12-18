/**
 * Moonphase service worker.
 *
 * Exists for one reason: receive a push when no page is open. That is the
 * whole point of the notification — if the app were on screen the user would
 * already know.
 */

self.addEventListener('install', () => {
  // Take over immediately; waiting for a reload would mean the first
  // subscription of a session silently receives nothing.
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', (event) => {
  let payload = {}
  try {
    payload = event.data ? event.data.json() : {}
  } catch {
    payload = { title: 'Moonphase', body: event.data ? event.data.text() : '' }
  }

  const asking = payload.kind === 'awaiting_input'
  const late = lateNote(payload, Date.now())
  const body = payload.body || ''

  event.waitUntil(
    self.registration
      .showNotification(payload.title || 'Moonphase', {
        body: late ? (body ? `${late} ${body}` : late) : body,
        // One tag per session: its newer state replaces its older one, and
        // never another session's.
        tag: payload.tag || 'moonphase',
        // Only a question buzzes again when it replaces something. A session
        // that finished after its question was answered elsewhere replaces
        // that question quietly; that is housekeeping, not news. The test
        // push too, since a second test that stays silent proves nothing.
        renotify: asking || payload.kind === 'test',
        badge: '/icon-192.png',
        icon: '/icon-192.png',
        // A question needs answering, so it should survive the screen being
        // ignored rather than disappearing on its own.
        requireInteraction: asking,
        vibrate: [80, 40, 80],
        // Read back by the app (tidyNotifications in lib/notifications.ts) to
        // close what is no longer true when it is opened.
        data: {
          url: payload.url || '/',
          kind: payload.kind || null,
          session: payload.session || null,
          sentAt: typeof payload.sent_at === 'number' ? payload.sent_at : null,
        },
      })
      // The count on the home screen icon. Reads as a real app, and survives
      // the notification being swiped away — which is exactly when you are
      // most likely to forget something was waiting. Counted after showing,
      // not alongside: run together, the count could miss the new one.
      .then(countWaiting),
  )
})

/** A push this much older than its delivery is said to be late. */
const LATE_AFTER_MS = 5 * 60 * 1000

/**
 * "Was waiting 3h ago." for a push the push service held while the phone
 * was offline, or null when it is fresh.
 *
 * Softened rather than dropped: a question from three hours ago may well
 * still be waiting, and Safari penalises a push that shows nothing. Five
 * minutes of grace covers a phone whose clock is a little off.
 */
function lateNote(payload, now) {
  if (typeof payload.sent_at !== 'number') return null
  const late = now - payload.sent_at
  if (late < LATE_AFTER_MS) return null
  const minutes = Math.round(late / 60000)
  const ago = minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)}h`
  return payload.kind === 'awaiting_input' ? `Was waiting ${ago} ago.` : `Sent ${ago} ago.`
}

/**
 * How many notifications are still on screen, as the icon badge.
 *
 * Derived from the shade rather than counted in the worker, because a service
 * worker is stopped and restarted at the browser's discretion and any total it
 * kept would be wrong by morning.
 */
async function countWaiting() {
  if (!self.navigator || !self.navigator.setAppBadge) return
  try {
    const shown = await self.registration.getNotifications()
    if (shown.length > 0) await self.navigator.setAppBadge(shown.length)
    else await self.navigator.clearAppBadge()
  } catch {
    // Unsupported or denied. The notification itself still arrived.
  }
}

/**
 * The browser replaced this device's subscription on its own.
 *
 * Until the server hears the new endpoint every push goes to the old one and
 * is lost, and the person may not open the app for days. The worker has no
 * sign-in to send (it lives in the page's storage), so the old subscription's
 * endpoint and auth secret, which only this browser and the server know,
 * vouch for the new one instead. Where the browser gives no old subscription
 * there is nothing to vouch with; the app re-subscribes on its next start.
 */
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(renewSubscription(event.oldSubscription, event.newSubscription))
})

async function renewSubscription(previous, next) {
  if (!previous) return
  const old = previous.toJSON()
  if (!old.keys || !old.keys.auth) return
  let renewed = next
  if (!renewed) {
    // Firefox hands over only the old one. Its key is the server's key, so
    // subscribing again with it is what the app itself would have done.
    const key = previous.options && previous.options.applicationServerKey
    if (!key) return
    try {
      renewed = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key,
      })
    } catch {
      return
    }
  }
  const fresh = renewed.toJSON()
  if (!fresh.keys || !fresh.keys.p256dh || !fresh.keys.auth) return
  try {
    await fetch('/api/notifications/renew', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        old_endpoint: old.endpoint,
        old_auth: old.keys.auth,
        endpoint: renewed.endpoint,
        p256dh: fresh.keys.p256dh,
        auth: fresh.keys.auth,
        user_agent: (self.navigator && self.navigator.userAgent || '').slice(0, 200),
      }),
    })
  } catch {
    // Offline right now. The app re-subscribes on its next start.
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = (event.notification.data && event.notification.data.url) || '/'

  // Focus an existing window rather than opening a second copy of the app.
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then(async (clients) => {
        await countWaiting()
        for (const client of clients) {
          if ('focus' in client) {
            client.postMessage({ type: 'navigate', url: target })
            return client.focus()
          }
        }
        return self.clients.openWindow(target)
      }),
  )
})
