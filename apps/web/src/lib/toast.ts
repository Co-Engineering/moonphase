/**
 * Short messages about something that just happened somewhere other than where
 * you are looking.
 *
 * The sidebar's actions run from a menu that closes the moment you choose, so
 * when one failed — a server removed over a flaky SSH link, a session that
 * would not close — there was nowhere left to say so, and it looked exactly
 * like nothing had happened. A toast is that somewhere.
 *
 * A module-level list rather than a context, so anything can raise one without
 * being handed a callback, and one `<Toasts />` shows them all.
 */

export interface ToastAction {
  label: string
  run: () => void
  /** Styled as destructive, like the confirmation it stands in for. */
  danger?: boolean
}

export interface Toast {
  id: number
  message: string
  tone: 'error' | 'info'
  /** A question rather than a report: it stays until answered or dismissed. */
  action?: ToastAction
}

/** Long enough to read a sentence twice; a question waits for an answer instead. */
export const TOAST_MS = 8000

let toasts: Toast[] = []
let nextId = 1
const listeners = new Set<() => void>()

function publish(next: Toast[]) {
  toasts = next
  listeners.forEach((listener) => listener())
}

export function showToast(
  message: string,
  options: { tone?: Toast['tone']; action?: ToastAction } = {},
): number {
  const id = nextId++
  publish([...toasts, { id, message, tone: options.tone ?? 'info', action: options.action }])
  if (!options.action) window.setTimeout(() => dismissToast(id), TOAST_MS)
  return id
}

/** `what` failed, and why, in the words the server used. */
export function showError(what: string, err: unknown): number {
  const why = err instanceof Error ? err.message : String(err)
  return showToast(why ? `${what}: ${why}` : `${what}.`, { tone: 'error' })
}

export function dismissToast(id: number) {
  if (toasts.some((t) => t.id === id)) publish(toasts.filter((t) => t.id !== id))
}

export function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function currentToasts(): Toast[] {
  return toasts
}

/** For tests: start from nothing. */
export function clearToasts() {
  publish([])
}
