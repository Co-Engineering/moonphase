/**
 * Keeps the Feed's live socket open for as long as the Feed is on screen.
 *
 * It used to give up after three failed reconnects and poll for good, so a
 * phone that moved between Wi-Fi and mobile data once stayed a few seconds
 * behind for the rest of the visit. Now it never gives up: it retries with a
 * capped, jittered backoff, and tries again at once when the page comes back
 * into view or the network comes back.
 *
 * A socket can also die without saying so. One that was open when a phone
 * went to sleep, or when it changed networks, can look open afterwards and
 * never fire a close event. So the socket is pinged every ten seconds, like
 * the Terminal's, and probed straight away on waking, and one that does not
 * answer is replaced rather than waited on.
 */

// Same as the Terminal's: well inside how long a person waits before
// deciding the app is broken, and rare enough to cost nothing.
export const HEARTBEAT_INTERVAL_MS = 10_000

// How long a socket gets to show it is alive when the page wakes up. Short,
// because the person has just looked at the screen; a live socket answers in
// well under a second, even on mobile data.
export const PROBE_TIMEOUT_MS = 4_000

// The longest wait between tries. Long enough not to hammer a server that is
// down, short enough that a phone back in coverage is live again soon.
export const RECONNECT_MAX_DELAY_MS = 30_000
const RECONNECT_BASE_DELAY_MS = 1_000

/**
 * How long to wait before the next try, after `failures` failures in a row.
 *
 * Doubling up to the cap, then anywhere from half to all of that. The jitter
 * is for a restarted server: every phone watching it loses its socket at the
 * same moment, and without jitter they would all come back at the same
 * moment too.
 */
export function reconnectDelay(failures: number, random: () => number = Math.random): number {
  const ceiling = Math.min(
    RECONNECT_BASE_DELAY_MS * 2 ** Math.max(0, failures),
    RECONNECT_MAX_DELAY_MS,
  )
  return Math.round(ceiling / 2 + random() * (ceiling / 2))
}

export interface FeedSocketHandlers {
  /** The socket opened, for the first time or again after a drop. */
  onOpen: () => void
  /** A message from the server. Pongs are handled here and not passed on. */
  onMessage: (message: Record<string, unknown>) => void
  /** The connection is down and another try is coming. `failures` counts
   *  the tries that have failed in a row, the drop itself included. */
  onDown: (failures: number) => void
  /** The server refused the socket on purpose. Trying again would get the
   *  same answer, so nothing more is tried. */
  onRefused: (code: number) => void
}

/**
 * The 4xxx codes are the server's own answers, and all but one are final: no
 * access, no such session, project not running. 4503 is the server failing to
 * reach the container over SSH, which is exactly the kind of thing that comes
 * back.
 */
function isRefusal(code: number): boolean {
  return code >= 4000 && code < 5000 && code !== 4503
}

/** Stops listening to a socket and closes it. Its own close event is not
 *  waited for: on a dead connection that can take a minute, or never come. */
function retire(socket: WebSocket): void {
  socket.onopen = null
  socket.onmessage = null
  socket.onclose = null
  socket.onerror = null
  try {
    socket.close()
  } catch {
    // Already closing; nothing more to do.
  }
}

/**
 * Opens the socket and keeps it open until the returned function is called.
 * `url` is asked again for every try, because each one needs a fresh ticket.
 */
export function keepFeedSocket(
  url: () => Promise<string>,
  handlers: FeedSocketHandlers,
): () => void {
  let disposed = false
  let socket: WebSocket | null = null
  // True while the URL is being fetched, before there is a socket to show
  // that a try is under way, so waking up does not start a second one.
  let fetchingUrl = false
  let failures = 0
  let retryTimer: number | undefined
  // The next heartbeat while a socket is open, or the deadline for one that
  // is still opening when the page wakes.
  let beatTimer: number | undefined
  let awaitingPong = false

  const stopHeartbeat = () => {
    window.clearTimeout(beatTimer)
    beatTimer = undefined
    awaitingPong = false
  }

  const ping = (live: WebSocket): boolean => {
    try {
      live.send(JSON.stringify({ type: 'ping' }))
      awaitingPong = true
      return true
    } catch {
      return false
    }
  }

  const failed = () => {
    failures += 1
    handlers.onDown(failures)
    retryTimer = window.setTimeout(() => {
      retryTimer = undefined
      void connect()
    }, reconnectDelay(failures - 1))
  }

  /** The socket is presumed dead without having said so: replace it now. */
  const replace = () => {
    const dead = socket
    socket = null
    stopHeartbeat()
    if (dead) retire(dead)
    failures += 1
    handlers.onDown(failures)
    void connect()
  }

  const scheduleBeat = (live: WebSocket, delay: number) => {
    window.clearTimeout(beatTimer)
    beatTimer = window.setTimeout(() => {
      if (socket !== live) return
      // No pong since the last ping: the connection is gone even though the
      // socket still says it is open.
      if (awaitingPong || !ping(live)) {
        replace()
        return
      }
      scheduleBeat(live, HEARTBEAT_INTERVAL_MS)
    }, delay)
  }

  const connect = async () => {
    if (disposed || fetchingUrl || socket) return
    fetchingUrl = true
    let address: string
    try {
      address = await url()
    } catch {
      // Usually the network itself: minting the ticket is the first request.
      fetchingUrl = false
      if (!disposed) failed()
      return
    }
    fetchingUrl = false
    if (disposed) return
    let next: WebSocket
    try {
      next = new WebSocket(address)
    } catch {
      failed()
      return
    }
    socket = next

    next.onopen = () => {
      if (socket !== next) return
      failures = 0
      awaitingPong = false
      scheduleBeat(next, HEARTBEAT_INTERVAL_MS)
      handlers.onOpen()
    }

    next.onmessage = (event) => {
      if (socket !== next) return
      let message: unknown
      try {
        message = JSON.parse(event.data as string)
      } catch {
        // A malformed frame is not worth tearing the feed down for.
        return
      }
      if (!message || typeof message !== 'object') return
      const record = message as Record<string, unknown>
      if (record.type === 'pong') {
        awaitingPong = false
        return
      }
      handlers.onMessage(record)
    }

    next.onclose = (event) => {
      if (socket !== next) return
      socket = null
      stopHeartbeat()
      if (isRefusal(event.code)) {
        handlers.onRefused(event.code)
        return
      }
      failed()
    }
  }

  /** The page is back in view, or the network is back: find out now. */
  const wake = () => {
    if (disposed) return
    if (retryTimer !== undefined) {
      // Waiting out a backoff earned while the network was gone. It is
      // probably back, so try now and start the backoff again from the top.
      window.clearTimeout(retryTimer)
      retryTimer = undefined
      failures = 0
      void connect()
      return
    }
    const live = socket
    if (!live) return
    if (live.readyState === WebSocket.OPEN) {
      if (!awaitingPong && !ping(live)) {
        replace()
        return
      }
      // The next beat comes early: if the ping is still unanswered by then,
      // the socket is replaced.
      scheduleBeat(live, PROBE_TIMEOUT_MS)
      return
    }
    if (live.readyState !== WebSocket.CONNECTING) {
      replace()
      return
    }
    // Still opening, possibly since before the phone slept. It gets as long
    // as an open socket gets to answer.
    window.clearTimeout(beatTimer)
    beatTimer = window.setTimeout(() => {
      if (socket === live && live.readyState !== WebSocket.OPEN) replace()
    }, PROBE_TIMEOUT_MS)
  }

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') wake()
  }
  window.addEventListener('online', wake)
  document.addEventListener('visibilitychange', onVisibilityChange)

  void connect()

  return () => {
    disposed = true
    window.removeEventListener('online', wake)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.clearTimeout(retryTimer)
    stopHeartbeat()
    if (socket) retire(socket)
    socket = null
  }
}
