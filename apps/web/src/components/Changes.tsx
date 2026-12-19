import { useMemo, useRef, useState } from 'react'
import * as api from '../lib/api'
import { useResource } from '../lib/useResource'

/**
 * What the agent actually did to the code.
 *
 * The feed says what it did and the terminal says what it is doing. Neither
 * answers the question you have after leaving it alone for an hour, and the
 * honest answer to that is a diff rather than a summary of one.
 *
 * Uncommitted work counts. An agent that has written twenty files and
 * committed none has still changed twenty files, and a review screen that
 * showed nothing until it committed would be worse than not having one.
 */

interface Props {
  projectId: string
  session: string
}

export function Changes({ projectId, session }: Props) {
  // The last full answer, and whose it was. A poll that finds nothing new gets
  // back a marker rather than the same patch again, and this is what keeps
  // showing in the meantime.
  const held = useRef<{ key: string; data: api.Changes } | null>(null)
  const key = `${projectId}/${session}`
  const changes = useResource(
    async () => {
      const last = held.current?.key === key ? held.current.data : null
      const next = await api.changes(projectId, session, last?.version || undefined)
      if (next.unchanged && last) return last
      held.current = { key, data: next }
      return next
    },
    [projectId, session],
    { pollMs: 15000 },
  )
  const [open, setOpen] = useState<string | null>(null)

  const data = changes.data
  // Split the patch per file once, so opening one does not re-scan it.
  const patches = useMemo(() => splitPatch(data?.patch ?? ''), [data?.patch])

  if (changes.error) return <div className="error">{changes.error}</div>
  if (!data) return <p className="hint">Reading the worktree…</p>
  if (data.detail) return <div className="empty">{data.detail}</div>

  return (
    <div className="changes">
      <div className="changes-head">
        <span className="branch">{data.branch || 'no branch'}</span>
        <span className="muted">vs {data.base || 'base'}</span>
        <span className="stat-added">+{data.added}</span>
        <span className="stat-removed">−{data.removed}</span>
        <span className="muted">
          {data.files.length} file{data.files.length === 1 ? '' : 's'}
        </span>
      </div>

      {data.files.length === 0 ? (
        <div className="empty">
          <h3>Nothing has changed yet</h3>
          This session has not touched a file since it branched.
        </div>
      ) : (
        <div className="file-list">
          {data.files.map((file) => (
            <div key={file.path} className="file">
              <button
                className="file-head"
                onClick={() => setOpen(open === file.path ? null : file.path)}
              >
                <span className={`file-status status-${file.status}`}>
                  {statusLabel(file.status)}
                </span>
                <span className="file-path">
                  {file.previous_path ? `${file.previous_path} → ${file.path}` : file.path}
                </span>
                {file.added > 0 && <span className="stat-added">+{file.added}</span>}
                {file.removed > 0 && <span className="stat-removed">−{file.removed}</span>}
              </button>
              {open === file.path && (
                <Patch
                  text={patches.get(file.path) ?? ''}
                  status={file.status}
                  cut={data.truncated}
                />
              )}
            </div>
          ))}
        </div>
      )}

      {data.untracked_capped && (
        <p className="hint">
          There are too many new files, or too much in them, to read every time this
          refreshes, so they are listed without their lines. Adding generated files and
          downloads to .gitignore brings the rest back.
        </p>
      )}

      {data.truncated && (
        <p className="hint">
          The patch was cut short — this is a large change. Open the session to see all
          of it.
        </p>
      )}
    </div>
  )
}

function statusLabel(status: string): string {
  if (status === 'untracked') return 'new'
  if (status === 'binary') return 'bin'
  if (status === 'renamed') return 'mv'
  return '~'
}

/**
 * One file's part of the patch. `cut` is whether the patch as a whole was cut
 * short, which is then why a file can have no part in it at all.
 */
function Patch({ text, status, cut }: { text: string; status: string; cut: boolean }) {
  if (!text.trim()) {
    // A new file has its lines here like any other, unless it is too large to
    // read every time this refreshes, there were too many new files, or the
    // patch was cut short before it.
    if (status === 'untracked') {
      return (
        <p className="hint patch-note">
          A new file whose lines are not shown here. Open the session to read it.
        </p>
      )
    }
    // Saying "no textual diff" for a file the patch never reached hid an edit
    // behind a claim that there was none.
    if (cut) {
      return (
        <p className="hint patch-note">
          The patch was cut short before it reached this file. Open the session to read
          it.
        </p>
      )
    }
    return <p className="hint patch-note">No textual diff for this file.</p>
  }
  return (
    <pre className="patch">
      {text.split('\n').map((line, index) => (
        <span key={index} className={`patch-line ${lineClass(line)}`}>
          {line || ' '}
        </span>
      ))}
    </pre>
  )
}

function lineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---')) return 'meta'
  if (line.startsWith('@@')) return 'hunk'
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'del'
  return ''
}

/**
 * Cut a unified diff into one patch per file.
 *
 * Done here rather than on the server because the whole patch arrives in one
 * response anyway, and a second round trip per file opened would make browsing
 * a change feel like waiting.
 */
export function splitPatch(patch: string): Map<string, string> {
  const out = new Map<string, string>()
  if (!patch) return out

  let path: string | null = null
  let body: string[] = []

  const flush = () => {
    if (path) out.set(path, body.join('\n'))
  }

  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush()
      // `diff --git a/x b/x` — take the b-side, which is the path as it is now.
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
      path = match ? match[2] : null
      body = []
      continue
    }
    if (path) body.push(line)
  }
  flush()
  return out
}
