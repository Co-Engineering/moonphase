/**
 * What has been typed into a session's Feed but not sent yet.
 *
 * Kept in localStorage rather than React state, because the Feed is mounted
 * afresh whenever you switch sessions or flip to the Terminal and back, and a
 * phone evicts a backgrounded home-screen app whenever it likes. Either way
 * the half-written message used to vanish with it. Keyed by project and
 * session, so each session keeps its own.
 *
 * Every access is wrapped: storage can be full, or unavailable in private
 * browsing, and losing a draft must never break the Feed.
 *
 * The key names no person, so drafts are forgotten on signing out (see
 * `forgetDrafts`); on a shared computer the next person to sign in would
 * otherwise find them in sessions they can open.
 */

const PREFIX = 'moonphase.feedDraft'

function keyFor(projectId: string, session: string): string {
  return `${PREFIX}:${projectId}:${session}`
}

export function readDraft(projectId: string, session: string): string {
  try {
    return window.localStorage.getItem(keyFor(projectId, session)) ?? ''
  } catch {
    return ''
  }
}

/** Saves the draft, or forgets it once it is empty, so sent and abandoned
 *  messages do not pile up in storage. */
export function writeDraft(projectId: string, session: string, text: string): void {
  try {
    if (text) window.localStorage.setItem(keyFor(projectId, session), text)
    else window.localStorage.removeItem(keyFor(projectId, session))
  } catch {
    // Full or unavailable. The draft still lives as long as the Feed does.
  }
}

/** Forgets every draft kept on this device, for every project and session. */
export function forgetDrafts(): void {
  try {
    const storage = window.localStorage
    const keys: string[] = []
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (key?.startsWith(`${PREFIX}:`)) keys.push(key)
    }
    // Collected first: removing while walking the keys shifts the indices.
    for (const key of keys) storage.removeItem(key)
  } catch {
    // Unavailable, in which case nothing was kept to forget.
  }
}
