/**
 * The desktop shell's one extra capability.
 *
 * A previewed app asks for the addresses it was written with —
 * `http://localhost:8000` and the like — and those only mean the right thing if
 * the browser resolves them inside the container. Only a client whose proxy we
 * can set does that, which in practice means the Electron window.
 *
 * Everywhere else this is absent and the caller falls back to a forwarded port,
 * which works for a single-service app and cannot work for one that calls its
 * own API by name. Better to say so than to open something half-broken.
 */
import { currentHost } from './host'
import { accessToken } from './supabase'

export interface PreviewRequest {
  projectId: string
  projectName: string
  /**
   * Where the API is, and who is asking.
   *
   * The proxy runs on the API's machine and listens on its loopback, which for
   * an installed app is not this machine at all — so the shell opens a local
   * port of its own and carries each connection to the API over an
   * authenticated WebSocket. It needs the address and a token to do that.
   */
  apiUrl: string
  token: string
  url: string
}

export interface SessionWindowRequest {
  projectId: string
  session: string
  title: string
  url: string
}

interface DesktopBridge {
  desktop: true
  platform: NodeJS.Platform
  openPreview: (request: PreviewRequest) => Promise<{ ok: boolean; error?: string }>
  openSessionWindow: (
    request: SessionWindowRequest,
  ) => Promise<{ ok: boolean; error?: string }>
  setApiHost: (host: string) => void
  // Optional because a session window loads the server's copy of this page
  // under whatever preload the installed app shipped with, and an app older
  // than the page has none of these.
  setBadgeCount?: (count: number) => void
  revealWindow?: () => void
  anyWindowFocused?: () => Promise<boolean>
}

declare global {
  interface Window {
    moonphase?: DesktopBridge
  }
}

export const isDesktop = (): boolean => Boolean(window.moonphase?.desktop)

/**
 * Only macOS hides the window's native title bar (see main.ts) and lets its
 * own traffic-light buttons float over the page — Windows and Linux keep a
 * normal frame, and a plain browser tab has no such overlay at all. Callers
 * use this to reserve room in that corner instead of letting content render
 * underneath those buttons.
 */
export const isMacDesktop = (): boolean => window.moonphase?.platform === 'darwin'

/**
 * Tell the shell which server this window is actually talking to.
 *
 * The main process has no fixed idea of "the" API host — this app connects
 * to whatever self-hosted server was typed in — so it relies on this to know
 * what a later openPreview's apiUrl should be checked against instead of
 * trusted outright. Call once on load; changing host already reloads the
 * page (see HostDialog), which calls this again on the way back up.
 */
export function announceApiHost(host: string): void {
  window.moonphase?.setApiHost(host)
}

/**
 * The count on the app's icon (the Dock on macOS, a launcher that shows
 * counts on Linux): how many of your sessions are waiting on you. The shell shows it only while none of its windows has
 * focus — with the app in front of you the sidebar already says it — so this
 * is sent whenever the number changes, focused or not, and the shell decides.
 */
export function setDockBadge(count: number): void {
  window.moonphase?.setBadgeCount?.(count)
}

/**
 * Bring this window to the front. A notification click has to land somewhere
 * visible, and `window.focus()` alone does not restore a minimised Electron
 * window or raise it over others on every platform.
 */
export function revealDesktopWindow(): void {
  window.moonphase?.revealWindow?.()
}

/**
 * Whether Moonphase is the thing in front of you. In the desktop app that is
 * any of its windows, not just this one: someone working in a session's own
 * window has the main one in the background, and a notification about the
 * session they are looking at would be noise.
 */
export async function appHasFocus(): Promise<boolean> {
  const ask = window.moonphase?.anyWindowFocused
  if (ask) {
    try {
      return await ask()
    } catch {
      // An answer the shell could not give; this window's own is the next best.
    }
  }
  return document.hasFocus()
}

/**
 * Put one session in its own OS window.
 *
 * People run several agents at once, and the answer to laying those out is not
 * an in-app tiling scheme — it is real windows, which a tiling window manager
 * already arranges better than we could, across as many monitors as there are.
 * In a browser this is a plain popup, which works the same way.
 */
export async function openSessionWindow(request: SessionWindowRequest): Promise<void> {
  const bridge = window.moonphase
  if (bridge) {
    const result = await bridge.openSessionWindow(request)
    if (!result.ok) throw new Error(result.error ?? 'Could not open the window.')
    return
  }
  const opened = window.open(
    request.url,
    `moonphase:${request.projectId}:${request.session}`,
    'width=1000,height=760',
  )
  if (!opened) throw new Error('The browser blocked the popup.')
}

export function sessionWindowUrl(projectId: string, session: string): string {
  const params = new URLSearchParams({
    window: 'session',
    project: projectId,
    session,
  })
  // `window.location` is the packaged app's own bundle, not the server —
  // in the installed desktop app this page is loaded via `loadFile()`
  // (see main.ts), a `file://` URL with nothing to do with the Moonphase
  // instance the user typed in. Opening a session window with that origin
  // built a `file://…` URL every time, which the main process's own
  // scheme check then (correctly) refused to open at all. `currentHost()`
  // already resolves to that instance's real address for exactly this
  // reason, and falls back to `window.location.origin` itself in the one
  // case that origin is actually right — a plain browser tab the API is
  // serving. The path is always root: this app has no server-rendered
  // routes, only the `?window=session` query string below.
  return `${currentHost()}/?${params}`
}

export async function openPreviewWindow(
  request: Omit<PreviewRequest, 'apiUrl' | 'token'>,
): Promise<void> {
  const bridge = window.moonphase
  if (!bridge) throw new Error('Preview windows are only available in the desktop app.')

  const token = await accessToken()
  if (!token) throw new Error('You are signed out. Sign in and try again.')

  const result = await bridge.openPreview({
    ...request,
    apiUrl: currentHost(),
    token,
  })
  if (!result.ok) throw new Error(result.error ?? 'Could not open the preview.')
}
