import { ApiError, api, refusalCode, type Uncommitted } from './api'
import { formatBytes } from './bytes'

/**
 * What closing a session says before it happens, and what it asks when the
 * server could not keep the work.
 *
 * Closing deletes the session's checkout. What it had not committed is kept
 * first, in a hidden snapshot a session of the same name gets back — but only
 * what git can see: files .gitignore covers are deleted with it, and the
 * confirmation has to say so rather than promise more than it keeps.
 */

const WHAT_IT_DOES = 'Ends the agent and removes its worktree. Its branch is kept.'
const IGNORED = 'Files git ignores, such as .env, are not kept.'

/** Shown while the count is on its way. */
export const CLOSE_CHECKING = `${WHAT_IT_DOES} Checking for uncommitted changes…`

// With the project stopped the server cannot reach the files, so closing only
// forgets the session and the folder is left for the leftover cleanup, which
// snapshots it first. Promising a snapshot here would be promising the wrong one.
const STOPPED =
  'Its project is stopped, so this only forgets the session: its worktree stays on the ' +
  "server, uncommitted changes and all, until you clean up leftovers in the server's " +
  'disk usage. Its branch is kept.'

/** The confirmation, given what the checkout holds; null when it could not be asked. */
export function closeDetail(found: Uncommitted | null): string {
  if (!found) {
    return `${WHAT_IT_DOES} Uncommitted changes are kept in a hidden snapshot. ${IGNORED}`
  }
  if (found.stopped) return STOPPED
  if (found.files === 0) return `${WHAT_IT_DOES} Nothing is uncommitted. ${IGNORED}`
  if (found.too_big) {
    return (
      `${WHAT_IT_DOES} Its uncommitted changes (${found.files} file` +
      `${found.files === 1 ? '' : 's'}, ${formatBytes(found.bytes)}) are more than a hidden ` +
      `snapshot keeps (${formatBytes(found.limit_bytes)}), so you will be asked before ` +
      'they are deleted.'
    )
  }
  // A repository inside the checkout counts as one file to git, but a snapshot
  // keeps only which commit it is on — never claim it among the kept.
  const nested = found.nested ?? []
  const keepable = found.files - nested.length
  const parts = [WHAT_IT_DOES]
  if (keepable > 0) {
    parts.push(
      `${keepable} uncommitted file${keepable === 1 ? '' : 's'} will be kept in a hidden ` +
        'snapshot, back again if you open a session with this name.',
    )
  }
  if (nested.length > 0) {
    const one = nested.length === 1
    parts.push(
      `${nested.join(', ')} ${one ? 'is a git repository of its' : 'are git repositories of their'} ` +
        `own, whose contents a snapshot cannot keep, so you will be asked before ` +
        `${one ? 'it is' : 'they are'} deleted.`,
    )
  }
  parts.push(IGNORED)
  return parts.join(' ')
}

/** The confirmation, asked of the server. Never fails: it falls back to the general promise. */
export function loadCloseDetail(projectId: string, session: string): Promise<string> {
  return api.sessionUncommitted(projectId, session).then(closeDetail, () => closeDetail(null))
}

/**
 * The "close anyway?" question for a close the server refused because the
 * work could not be kept; null for any other failure.
 */
export function closeAnywayQuestion(err: unknown, session: string): string | null {
  const code = refusalCode(err)
  if (code === 'uncommitted_too_big') {
    const bytes = Number((err as ApiError).info?.bytes ?? 0)
    return (
      `Couldn't save ${formatBytes(bytes)} of uncommitted changes in ${session}. ` +
      'Close anyway? They will be deleted.'
    )
  }
  if (code === 'uncommitted_not_saved') {
    return `${(err as ApiError).message} Close ${session} anyway? Its changes will be deleted.`
  }
  // The server's words already name the repositories and say what is lost.
  if (code === 'nested_repos') return `${(err as ApiError).message} Close ${session} anyway?`
  return null
}
