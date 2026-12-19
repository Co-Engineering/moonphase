import { useSyncExternalStore } from 'react'
import { currentToasts, dismissToast, subscribeToasts } from '../lib/toast'

/**
 * Where `showToast` messages appear: the bottom corner, out of the way of the
 * terminal and the feed, newest last.
 *
 * Errors are announced as alerts and everything else politely, so a screen
 * reader hears that a removal failed without being interrupted by the rest.
 */
export function Toasts() {
  const toasts = useSyncExternalStore(subscribeToasts, currentToasts)
  if (toasts.length === 0) return null

  return (
    <div className="toasts">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`toast ${toast.tone}`}
          role={toast.tone === 'error' ? 'alert' : 'status'}
        >
          <span className="toast-message">{toast.message}</span>
          {toast.action && (
            <button
              className={toast.action.danger ? 'danger' : undefined}
              onClick={() => {
                dismissToast(toast.id)
                toast.action?.run()
              }}
            >
              {toast.action.label}
            </button>
          )}
          <button
            className="ghost toast-dismiss"
            aria-label="Dismiss"
            title="Dismiss"
            onClick={() => dismissToast(toast.id)}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  )
}
