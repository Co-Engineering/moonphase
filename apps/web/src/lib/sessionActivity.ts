/** What changed in the caller's own sessions between two polls.
 *
 *  `previous` being `null` means this is the first poll — a session that was
 *  already waiting when the app opened should not announce itself as new. */

import type { ActivityState, Session } from './api'

/** One session, as the selection and a notification's deep link name it. */
export interface SessionRef {
  projectId: string
  session: string
}

export function isSession(session: Session, ref: SessionRef | null): boolean {
  return Boolean(
    ref && session.project_id === ref.projectId && session.tmux_session === ref.session,
  )
}

export interface Transition {
  session: Session
  /** `waiting`: it is asking you something. `finished`: it stopped working. */
  kind: 'waiting' | 'finished'
}

/**
 * The transitions worth telling someone about, in the same terms the server's
 * push uses (activity.notification_for): starting to wait, and going from
 * working to idle. Only your own sessions — someone else's agent waiting is
 * not something you could answer.
 *
 * Waiting counts from any state rather than only from working, as the sound
 * always has: a poll can miss the working phase of a short turn entirely, and
 * a question is the one thing that should never go unannounced.
 */
export function transitions(
  previous: Map<string, ActivityState> | null,
  current: Map<string, ActivityState>,
  sessions: Session[],
): Transition[] {
  if (!previous) return []
  const found: Transition[] = []
  for (const session of sessions) {
    if (!session.is_mine) continue
    const before = previous.get(session.id)
    const now = current.get(session.id)
    if (now === 'awaiting_input' && before !== 'awaiting_input') {
      found.push({ session, kind: 'waiting' })
    } else if (now === 'idle' && before === 'working') {
      found.push({ session, kind: 'finished' })
    }
  }
  return found
}

/** Whether any of the caller's own sessions just transitioned into
 *  `awaiting_input` — other than `onScreen`, the one already open in front of
 *  them, whose question they can see appear. A chime for that one only says
 *  what the screen already does, and is what makes people turn the sound off. */
export function justStartedWaiting(
  previous: Map<string, ActivityState> | null,
  current: Map<string, ActivityState>,
  sessions: Session[],
  onScreen: SessionRef | null = null,
): boolean {
  return transitions(previous, current, sessions).some(
    (t) => t.kind === 'waiting' && !isSession(t.session, onScreen),
  )
}
