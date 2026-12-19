/**
 * The only privileged surface the renderer gets.
 *
 * Everything else in Moonphase is a plain web app talking to the API over HTTP,
 * and that is worth preserving — the same UI runs in a browser and on a phone.
 * The things a browser cannot do for itself are route its own requests
 * through a proxy, which is what a preview needs, and put a count on the app's
 * icon, which is what a browser's push would otherwise do. Those are exposed
 * here and nothing else.
 */
import { contextBridge, ipcRenderer } from 'electron'

export interface PreviewRequest {
  projectId: string
  projectName: string
  /**
   * Where the API is, and who is asking. The proxy runs on the API's machine,
   * which is not this one, so the shell opens a local port that carries each
   * connection there over an authenticated WebSocket.
   */
  apiUrl: string
  token: string
  /** Where to start, in the container's own terms — e.g. http://localhost:5173 */
  url: string
}

export interface SessionWindowRequest {
  projectId: string
  session: string
  title: string
  url: string
}

contextBridge.exposeInMainWorld('moonphase', {
  /** True when running inside the desktop shell, so the web build can adapt. */
  desktop: true,
  /**
   * `darwin` is the one value that matters here: it is the only platform
   * where the window has no native title bar (main.ts's `hiddenInset`) and
   * so the only one where macOS draws its own traffic-light buttons
   * floating over whatever the page renders in that corner, unless the page
   * reserves room for them.
   */
  platform: process.platform,
  openPreview: (request: PreviewRequest): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('preview:open', request),
  openSessionWindow: (
    request: SessionWindowRequest,
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('session:open', request),
  // Announces which server this window is actually talking to, so the main
  // process has something to check a later openPreview's apiUrl against
  // instead of trusting whatever that one call happens to say. Sent once at
  // startup and again on every host change (which already reloads the page),
  // never awaited — there is nothing to hand back.
  setApiHost: (host: string): void => ipcRenderer.send('host:set-current', host),
  // The app has no push, so the page raises its own notifications and keeps
  // the count of sessions waiting on you here. The main process shows it on
  // the icon only while no window of this app has focus. A number and nothing
  // else, so there is nothing in it a page could abuse beyond a wrong count.
  setBadgeCount: (count: number): void => ipcRenderer.send('badge:set', count),
  // Raises the calling window and nothing else, for a notification click to
  // land on: the page's own window.focus() does not restore a minimised one.
  revealWindow: (): void => ipcRenderer.send('window:reveal'),
  // Whether any window of this app is in front, which the page cannot see
  // from inside one: a session open in its own window leaves the main one
  // unfocused while you are plainly looking at Moonphase.
  anyWindowFocused: (): Promise<boolean> => ipcRenderer.invoke('app:focused'),
})
