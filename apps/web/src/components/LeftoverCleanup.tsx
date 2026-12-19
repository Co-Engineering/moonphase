import { useEffect, useState } from 'react'
import { api, type Leftovers, type LeftoversCleaned } from '../lib/api'
import { formatBytes } from '../lib/bytes'

// Folders of sessions that no longer exist. A scan `du`s the project's whole
// session area, so it runs only when asked and the result is shown before
// anything is deleted.
//
// A folder's checkout can still hold work its session never committed — a
// session whose server was unreachable when it closed leaves exactly that — so
// the server snapshots it first, and keeps any folder whose work it could not
// save. Those are listed with why, and deleting them is a second, explicit step.
export function LeftoverCleanup({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [found, setFound] = useState<Leftovers | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(true)
  const [freed, setFreed] = useState<number | null>(null)
  const [result, setResult] = useState<LeftoversCleaned | null>(null)

  useEffect(() => {
    let live = true
    api
      .leftovers(projectId)
      .then((result) => live && setFound(result))
      .catch((err) => live && setError(err instanceof Error ? err.message : String(err)))
      .finally(() => live && setBusy(false))
    return () => {
      live = false
    }
  }, [projectId])

  const clean = async (names: string[], force: boolean) => {
    setBusy(true)
    setError(null)
    try {
      const answer = await api.cleanLeftovers(projectId, names, force)
      const cleaned = { ...answer, kept: answer.kept ?? [], saved: answer.saved ?? [] }
      setFreed((before) => (force ? (before ?? 0) : 0) + cleaned.freed_bytes)
      setResult((before) =>
        force && before
          ? { ...cleaned, saved: [...before.saved, ...cleaned.saved] }
          : cleaned,
      )
      setFound(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="leftover-cleanup">
      {error && <div className="banner error">{error}</div>}
      {freed !== null && result ? (
        <>
          <p className="hint">
            Freed {formatBytes(freed)}. The bars above catch up at the next sample, within a
            few minutes.{' '}
            {result.kept.length === 0 && (
              <button className="link" onClick={onClose}>
                Done
              </button>
            )}
          </p>
          {result.saved.length > 0 && (
            <p className="hint">
              Uncommitted changes in {result.saved.join(', ')} were kept in a hidden
              snapshot. A session opened with the same name gets them back.
            </p>
          )}
          {result.kept.length > 0 && (
            <>
              <p className="hint">
                Kept {result.kept.length} folder{result.kept.length === 1 ? '' : 's'}, because
                the uncommitted changes in {result.kept.length === 1 ? 'it' : 'them'} could not
                be saved first:
              </p>
              <ul className="leftover-list">
                {result.kept.map((k) => (
                  <li key={k.name}>
                    <span>{k.name}</span>
                    <span className="hint">{k.reason}</span>
                  </li>
                ))}
              </ul>
              <span className="row-menu-confirm">
                <button
                  className="danger"
                  disabled={busy}
                  onClick={() => void clean(result.kept.map((k) => k.name), true)}
                >
                  Delete anyway
                </button>
                <button disabled={busy} onClick={onClose}>
                  Keep them
                </button>
              </span>
            </>
          )}
        </>
      ) : busy && !found ? (
        <p className="hint">Looking for folders left behind by deleted sessions…</p>
      ) : found && found.sessions.length === 0 ? (
        <p className="hint">
          Nothing left over — every session folder belongs to a session that still
          exists.{' '}
          <button className="link" onClick={onClose}>
            Close
          </button>
        </p>
      ) : found ? (
        <>
          <p className="hint">
            {found.sessions.length} folder{found.sessions.length === 1 ? '' : 's'} from
            deleted sessions, {formatBytes(found.total_bytes)} in total. Their git branches
            are kept, and so are uncommitted changes, in a hidden snapshot; caches, uploads,
            checkouts and files git ignores, such as .env, are deleted.
          </p>
          <ul className="leftover-list">
            {found.sessions.map((s) => (
              <li key={s.name}>
                <span>{s.name}</span>
                <span className="hint">
                  {formatBytes(s.bytes)} · last changed{' '}
                  {new Date(s.modified_at).toLocaleDateString()}
                </span>
              </li>
            ))}
          </ul>
          <span className="row-menu-confirm">
            <button
              className="danger"
              disabled={busy}
              onClick={() => void clean(found.sessions.map((s) => s.name), false)}
            >
              Delete {found.sessions.length} folder{found.sessions.length === 1 ? '' : 's'}
            </button>
            <button disabled={busy} onClick={onClose}>
              Cancel
            </button>
          </span>
        </>
      ) : null}
    </div>
  )
}
