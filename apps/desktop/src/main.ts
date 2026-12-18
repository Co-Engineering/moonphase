/**
 * Moonphase desktop shell.
 *
 * Intentionally thin: it renders the same frontend the browser and phone use,
 * so there is exactly one UI to maintain. The window is a convenience, not a
 * privileged client — no sessions live here, and closing it detaches rather
 * than stopping anything.
 */
import { app, BrowserWindow, dialog, Menu, ipcMain, session, shell } from 'electron'
import { existsSync } from 'node:fs'
import * as path from 'node:path'
import { closeAllRelays, closeRelay, ensureRelay } from './socksrelay'
import { checkForUpdates } from './updates'

// Set by `pnpm dev`; in a packaged build we load the built assets from disk.
const DEV_SERVER_URL = process.env.MOONPHASE_DEV_SERVER_URL ?? 'http://127.0.0.1:8472'
const isDev = process.env.NODE_ENV !== 'production' && !app.isPackaged

/**
 * Where the built frontend ended up.
 *
 * Two layouts, because there are two ways to arrive here. Packaging copies the
 * web build in beside this one, so it travels inside the app; a checkout builds
 * it in its own workspace and leaves it there. Guessing wrong shows an empty
 * window with nothing in the log, so both are tried and the failure names the
 * places it looked.
 */
function frontendEntry(): string {
  const candidates = [
    path.join(__dirname, '..', 'web', 'index.html'),
    path.join(__dirname, '..', '..', 'web', 'dist', 'index.html'),
  ]
  const found = candidates.find((candidate) => existsSync(candidate))
  if (found) return found
  throw new Error(
    `Could not find the built frontend. Looked in:\n  ${candidates.join('\n  ')}\n` +
      'Run `pnpm build` at the repository root.',
  )
}

let window: BrowserWindow | null = null

function createWindow(): void {
  window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 480,
    backgroundColor: '#0b0c12',
    title: 'Moonphase',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    // Left unset, this is macOS's own default — which is also whatever a
    // given macOS/Electron version happens to consider default, not
    // something the renderer can reserve matching space for without
    // guessing at it. Pinning it here is what makes the sidebar's own
    // .mac-inset spacing (apps/web/src/styles.css) something that actually
    // lines up rather than a number tuned against one machine's defaults.
    ...(process.platform === 'darwin'
      ? { trafficLightPosition: { x: 20, y: 20 } }
      : {}),
    webPreferences: {
      // The renderer is a plain web app talking to the API over HTTP and
      // WebSocket. It has no need for Node, and granting it any would widen
      // the blast radius of anything the agent renders into the terminal.
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  })

  if (isDev) {
    void window.loadURL(DEV_SERVER_URL)
  } else {
    void window.loadFile(frontendEntry())
  }

  // Anything the app tries to open in a new window is an external link —
  // hand it to the real browser instead of spawning a chromeless window.
  // Checked the same way the preview window's own handler already is:
  // shell.openExternal on an unvalidated string is a sink other code in this
  // file is careful never to reach.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (validate({ url }) === null) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  window.on('closed', () => {
    window = null
    // The page that kept the count is gone with the window, and its own
    // cleanup never runs on a close. On macOS the app stays in the Dock
    // (and elsewhere a session window can keep it running), so a count left
    // here would sit on the icon unchanged however many questions were
    // answered meanwhile. Reopening the window sends the real one again.
    waitingCount = 0
    showBadge()
  })
}

/**
 * A preview window whose network sits inside the project container.
 *
 * This is the whole point. A page served from the container runs in a browser
 * *here*, so when its code asks for `http://localhost:8000` it gets this
 * machine's port 8000 — not the API it means. Forwarding cannot fix that,
 * because the address is the application's choice and it asks for the one it
 * was written with.
 *
 * Routing the window through the project's SOCKS proxy changes what those
 * names mean instead: every address resolves in the container, so hardcoded
 * ports, absolute URLs, websockets and CORS all behave exactly as they would
 * if the code were running on this machine.
 */
/**
 * The renderer is our own app, but it renders whatever an agent writes into a
 * terminal, and this is the one call that can point a window at an arbitrary
 * address. Both arguments are therefore checked rather than trusted.
 */
function validate(request: { url: string }): string | null {
  let parsed: URL
  try {
    parsed = new URL(request.url)
  } catch {
    return 'Invalid preview URL.'
  }
  // http(s) only. `file:` would read the local disk into a window the proxy
  // does not even apply to, and the other schemes have no business here.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `Refusing to preview a ${parsed.protocol} URL.`
  }
  return null
}

/**
 * Where the frame that actually sent an IPC message is loaded from — not
 * just "some window this app made", but the specific frame, since a
 * compromised renderer (an agent's output rendered somewhere unsafely, say)
 * is still a page loaded from this app's own location, not a different one.
 *
 * `senderFrame` rather than `event.sender.getURL()`: the latter is the
 * top-level WebContents, which would still read as "ours" even from a
 * malicious iframe nested inside a trusted page.
 */
function callerLocation(event: Electron.IpcMainInvokeEvent): string | null {
  return event.senderFrame?.url ?? null
}

/**
 * Same page, not just same origin.
 *
 * A packaged build's window is `file://`, and every `file:` URL's `.origin`
 * is the literal string `"null"` regardless of path — so comparing origins
 * alone would treat any two local files as identical, which is exactly the
 * case this needs to tell apart (this app's own bundled index.html vs. an
 * arbitrary local path). Comparing protocol, host and pathname together
 * covers both that and the ordinary http(s) case, and deliberately ignores
 * the query string: sessionWindowUrl() only ever differs from the caller's
 * own location there.
 */
function sameLocation(a: string, b: string): boolean {
  try {
    const ua = new URL(a)
    const ub = new URL(b)
    return ua.protocol === ub.protocol && ua.host === ub.host && ua.pathname === ub.pathname
  } catch {
    return false
  }
}

/** Well-formed and http(s) — the shape every caller of this file expects a
 * server address to have, whether it names the preview target or the API
 * itself. */
function validApiUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Which server the renderer has actually told us it is talking to.
 *
 * There is no fixed "the" API host to check openPreview's apiUrl against —
 * this app connects to whatever self-hosted server the person typed in, and
 * that is by design (see apps/web/src/lib/host.ts). What there is instead is
 * whatever the renderer most recently announced via setApiHost, which it
 * does once on load and again on every host change — a change that already
 * reloads the page, so "most recent" tracks the real value through that.
 *
 * This does not stop a renderer with genuine arbitrary code execution
 * (it could call setApiHost itself right before openPreview), but it does
 * close the bare "any call to openPreview, any host, no memory of what this
 * window is actually configured for" primitive: openPreview refuses an
 * apiUrl that does not match, rather than proxying a real bearer token
 * wherever it is told to.
 */
let configuredApiHost: string | null = null

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

async function openPreview(request: {
  projectId: string
  projectName: string
  apiUrl: string
  token: string
  url: string
}): Promise<{ ok: boolean; error?: string }> {
  const invalid = validate(request)
  if (invalid) return { ok: false, error: invalid }

  // Not a same-origin check against the caller's own page — the whole point
  // of this app is connecting to a self-hosted server that is almost never
  // the origin its own static assets loaded from — but it is checked against
  // what this window itself announced it is configured for (see
  // configuredApiHost above), since ensureRelay hands whatever is passed
  // here a real bearer token in an Authorization header the moment this
  // succeeds.
  if (!validApiUrl(request.apiUrl)) {
    return { ok: false, error: 'Invalid API address.' }
  }
  if (!configuredApiHost || !sameOrigin(request.apiUrl, configuredApiHost)) {
    return {
      ok: false,
      error: 'Refusing to relay to an API host this window is not configured for.',
    }
  }

  // The proxy runs wherever the API does, which for an installed app is not
  // this machine. A local port that carries each connection there is what makes
  // the window's proxy setting mean something.
  let proxyPort: number
  try {
    proxyPort = await ensureRelay({
      apiUrl: request.apiUrl,
      projectId: request.projectId,
      token: request.token,
    })
  } catch (error) {
    return { ok: false, error: String(error) }
  }

  const existing = previews.get(request.projectId)
  if (existing && !existing.isDestroyed()) {
    existing.focus()
    void existing.loadURL(request.url)
    return { ok: true }
  }

  // Partitioned so the proxy applies to this project and nothing else —
  // including Moonphase's own window, which must keep talking to the API
  // directly.
  const partition = `preview:${request.projectId}`
  const previewSession = session.fromPartition(partition)

  try {
    await previewSession.setProxy({
      proxyRules: `socks5://127.0.0.1:${proxyPort}`,
      // The load-bearing line. Chromium never proxies loopback addresses by
      // default, so without this every `localhost` request — which is to say
      // all of them — would go straight to this machine and miss the container
      // entirely. `<-loopback>` removes that implicit exception.
      proxyBypassRules: '<-loopback>',
    })
  } catch (error) {
    return { ok: false, error: String(error) }
  }

  const preview = new BrowserWindow({
    width: 1100,
    height: 800,
    backgroundColor: '#ffffff',
    title: `${request.projectName} — preview`,
    webPreferences: {
      partition,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  })

  previews.set(request.projectId, preview)
  preview.on('closed', () => {
    previews.delete(request.projectId)
    // The relay exists for this window. Leaving it listening would keep a port
    // open, and a WebSocket's worth of server-side proxy, for a preview nobody
    // has open any more.
    closeRelay({ apiUrl: request.apiUrl, projectId: request.projectId })
  })
  // Links inside a previewed app open in the same window: it is the app's own
  // navigation, and sending it to the real browser would drop it off the proxy
  // and back onto this machine's localhost.
  preview.webContents.setWindowOpenHandler(({ url }) => {
    // The app's own navigation stays in this window, on the proxy. Sending it
    // to the real browser would drop it back onto this machine's localhost,
    // where it means something else entirely.
    if (validate({ url }) === null) {
      void preview.loadURL(url)
    }
    return { action: 'deny' }
  })

  await preview.loadURL(request.url)
  return { ok: true }
}

const previews = new Map<string, BrowserWindow>()
const sessionWindows = new Map<string, BrowserWindow>()

/**
 * One session in a window of its own.
 *
 * People run several agents at once and want to see them at the same time.
 * Laying that out is a problem an operating system already solves better than
 * an in-app pane splitter ever will: a tiling window manager arranges these
 * across as many monitors as there are, and a plain one lets you drag them
 * wherever you like. So Moonphase makes windows and gets out of the way.
 *
 * No proxy here — this is Moonphase's own UI, talking to the API as usual.
 */
async function openSessionWindow(
  request: {
    projectId: string
    session: string
    title: string
    url: string
  },
  caller: string | null,
): Promise<{ ok: boolean; error?: string }> {
  const invalid = validate({ url: request.url })
  if (invalid) return { ok: false, error: invalid }

  // This is the one call that attaches the same privileged preload.js the
  // main window has — every capability in it, to whatever page loads at
  // `request.url`. The renderer only ever legitimately asks for a window on
  // its own page (see sessionWindowUrl in the web app, which builds this
  // from its own location); anything else would hand that bridge to a page
  // this app does not otherwise trust.
  if (!caller || !sameLocation(request.url, caller)) {
    return {
      ok: false,
      error: 'Refusing to open a session window on a different page than the app itself.',
    }
  }

  const key = `${request.projectId}:${request.session}`
  const existing = sessionWindows.get(key)
  if (existing && !existing.isDestroyed()) {
    // Raising the one that exists, rather than making a second view of the
    // same session, which would attach twice and squeeze the window.
    if (existing.isMinimized()) existing.restore()
    existing.focus()
    return { ok: true }
  }

  const window = new BrowserWindow({
    width: 900,
    height: 720,
    minWidth: 480,
    minHeight: 320,
    backgroundColor: '#0b0c12',
    title: request.title,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  })
  sessionWindows.set(key, window)
  window.on('closed', () => sessionWindows.delete(key))
  await window.loadURL(request.url)
  return { ok: true }
}

/**
 * How many of your sessions are waiting on you, as the page last said, shown
 * on the dock icon (macOS) or a launcher that takes a count (Linux) while no
 * window of this app has focus.
 *
 * Focus clears it: with the app in front of you the sidebar says the same
 * thing, and a badge that sits there while you read the answer is one people
 * learn to ignore. It comes back when the app goes behind something else and a
 * session is still waiting, because that is still worth knowing at a glance.
 * Windows has no count on a taskbar icon, only an overlay picture, and goes
 * without; the window title carries the count there.
 *
 * macOS shows the count only for an app allowed to notify, which it asks
 * about the first time the page shows a notification. Until then this does
 * nothing, without an error, and the user docs say where to switch it on.
 */
let waitingCount = 0

function showBadge(): void {
  const count = BrowserWindow.getFocusedWindow() ? 0 : waitingCount
  try {
    app.setBadgeCount(count)
  } catch {
    // A dock without the API. The title still says it.
  }
}

/**
 * Checks GitHub for a newer release and reports the result in a dialog.
 *
 * No silent auto-download: the app isn't code-signed, and Squirrel.Mac won't
 * drive an update onto an unsigned build. This tells the person a release
 * exists and hands them its page instead.
 */
async function runUpdateCheck(): Promise<void> {
  const parent = window ?? undefined
  const result = await checkForUpdates(app.getVersion())

  if (result.detail) {
    await (parent
      ? dialog.showMessageBox(parent, { type: 'warning', message: 'Could not check for updates', detail: result.detail })
      : dialog.showMessageBox({ type: 'warning', message: 'Could not check for updates', detail: result.detail }))
    return
  }

  if (!result.updateAvailable) {
    const detail = `Moonphase ${app.getVersion()} is the latest version.`
    await (parent
      ? dialog.showMessageBox(parent, { type: 'info', message: "You're up to date", detail })
      : dialog.showMessageBox({ type: 'info', message: "You're up to date", detail }))
    return
  }

  const options = {
    type: 'info' as const,
    message: `Moonphase ${result.latestVersion} is available`,
    detail: `You're running ${app.getVersion()}. Download the new version to update.`,
    buttons: ['Download', 'Later'],
    defaultId: 0,
    cancelId: 1,
  }
  const { response } = await (parent
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options))
  // Server-controlled today (GitHub's own release page), but every other
  // shell.openExternal in this file goes through the same check first, and
  // this is the one call that didn't — no reason for this to be the exception.
  if (response === 0 && result.releaseUrl && validate({ url: result.releaseUrl }) === null) {
    void shell.openExternal(result.releaseUrl)
  }
}

/**
 * Rebuilds Electron's default menu via roles so nothing standard is lost
 * (copy/paste, reload, quit, ...), adding just one item: Check for Updates.
 * On macOS that lives in the app menu, where people expect it; elsewhere in
 * Help.
 */
function buildMenu(): Menu {
  const template: Electron.MenuItemConstructorOptions[] = []

  if (process.platform === 'darwin') {
    template.push({
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Check for Updates…', click: () => void runUpdateCheck() },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    })
  }

  template.push({ role: 'fileMenu' })
  template.push({ role: 'editMenu' })
  template.push({ role: 'viewMenu' })
  template.push({ role: 'windowMenu' })
  template.push({
    role: 'help',
    submenu:
      process.platform === 'darwin'
        ? []
        : [{ label: 'Check for Updates…', click: () => void runUpdateCheck() }],
  })

  return Menu.buildFromTemplate(template)
}

// Windows shows a toast only from an app it can match to a Start menu
// shortcut, and it matches by this ID; the installer's shortcut is made with
// the appId in package.json. Without the two agreeing, the page's
// notifications vanish without an error. Unpackaged there is no such
// shortcut, so a development run keeps Electron's own default.
if (process.platform === 'win32' && app.isPackaged) {
  app.setAppUserModelId('dk.coec.moonphase')
}

void app.whenReady().then(() => {
  Menu.setApplicationMenu(buildMenu())
  ipcMain.handle('preview:open', (_event, request) => openPreview(request))
  ipcMain.handle('session:open', (event, request) =>
    openSessionWindow(request, callerLocation(event)),
  )
  ipcMain.on('host:set-current', (_event, host) => {
    if (typeof host === 'string' && validApiUrl(host)) configuredApiHost = host
  })
  ipcMain.on('badge:set', (event, count) => {
    // The main window keeps the count. A session window loads the same page
    // with the same preload but does not track the list, and one that ever
    // did would fight it.
    if (!window || event.sender !== window.webContents) return
    // Anything but a whole number from zero up is a bug in the page, not a count.
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) return
    waitingCount = Math.min(count, 9999)
    showBadge()
  })
  // Only ever the window that asked, so a page can raise itself and nothing else.
  ipcMain.on('window:reveal', (event) => {
    const target = BrowserWindow.fromWebContents(event.sender)
    if (!target || target.isDestroyed()) return
    if (target.isMinimized()) target.restore()
    target.show()
    target.focus()
  })
  ipcMain.handle('app:focused', () => BrowserWindow.getFocusedWindow() !== null)
  // Blur as well as focus: moving between two of this app's windows blurs one
  // and focuses the other, and the second event is the one that settles it.
  app.on('browser-window-focus', showBadge)
  app.on('browser-window-blur', showBadge)
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// On macOS the app stays alive with no windows, so relays are closed here
// rather than above: a listening port must not outlive the app on any platform.
app.on('will-quit', () => {
  closeAllRelays()
  // A Linux launcher keeps a count after the app that set it has gone, and a
  // count nobody is left to update is wrong from then on.
  waitingCount = 0
  showBadge()
})
