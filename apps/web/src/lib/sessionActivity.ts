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

/**
 * What to compare the next poll against: this one, except that a session
 * whose state is `unknown` keeps the last state it was seen in.
 *
 * `unknown` only says the monitor has not looked lately — a server asleep or
 * out of reach, with the monitor backing off for minutes at a time. Taken as
 * a state of its own, a session that was waiting before the gap and is still
 * waiting after it read as starting to wait all over again, and the same
 * unanswered question was announced afresh every time the server came back.
 * The server's push does not do that either: it only knows what it last saw.
 */
export function withLastKnown(
  previous: Map<string, ActivityState> | null,
  current: Map<string, ActivityState>,
): Map<string, ActivityState> {
  const next = new Map(current)
  for (const [id, state] of current) {
    const before = previous?.get(id)
    if (state === 'unknown' && before && before !== 'unknown') next.set(id, before)
  }
  return next
}

/** One page notification to raise, and whether it should keep quiet. */
export interface PageAlert {
  transition: Transition
  silent: boolean
}

/** What one poll sets off. */
export interface PollAlerts {
  /** Play the sound alert. */
  chime: boolean
  /** The notifications to raise, where the page may raise them at all. */
  notify: PageAlert[]
}

/**
 * The sound and the notifications for one poll, decided together because
 * each depends on the other.
 *
 * The chime is for one of your sessions starting to wait, other than the one
 * `onScreen`. A notification keeps quiet only when that chime has sounded
 * for this very poll, so nobody hears two sounds for one moment. Keeping it
 * quiet whenever the sound alert was merely switched on made things worse
 * for having it on: a finished session (which never chimes) and the session
 * on screen in a window you are not looking at (which does not either) got a
 * silent banner where, with the sound alert off, they would have had the
 * system's sound.
 */
export function alertsFor(
  previous: Map<string, ActivityState> | null,
  current: Map<string, ActivityState>,
  sessions: Session[],
  options: { onScreen: SessionRef | null; soundOn: boolean },
): PollAlerts {
  const chime =
    options.soundOn && justStartedWaiting(previous, current, sessions, options.onScreen)
  const changed = transitions(previous, current, sessions)
  return { chime, notify: changed.map((transition) => ({ transition, silent: chime })) }
}
