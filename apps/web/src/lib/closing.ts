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

/** The confirmation, given what the checkout holds; null when it could not be asked. */
export function closeDetail(found: Uncommitted | null): string {
  if (!found) {
    return `${WHAT_IT_DOES} Uncommitted changes are kept in a hidden snapshot. ${IGNORED}`
  }
  if (found.files === 0) return `${WHAT_IT_DOES} Nothing is uncommitted. ${IGNORED}`
  const files = `${found.files} uncommitted file${found.files === 1 ? '' : 's'}`
  if (found.too_big) {
    return (
      `${WHAT_IT_DOES} Its uncommitted changes (${found.files} file` +
      `${found.files === 1 ? '' : 's'}, ${formatBytes(found.bytes)}) are more than a hidden ` +
      `snapshot keeps (${formatBytes(found.limit_bytes)}), so you will be asked before ` +
      'they are deleted.'
    )
  }
  return (
    `${WHAT_IT_DOES} ${files} will be kept in a hidden snapshot, back again if you open ` +
    `a session with this name. ${IGNORED}`
  )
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
  return null
}
