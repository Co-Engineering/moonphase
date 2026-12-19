import { describe, expect, it } from 'vitest'
import { alertsFor, justStartedWaiting, transitions, withLastKnown } from '../sessionActivity'
import type { ActivityState, Session } from '../api'

const session = (over: Partial<Session> = {}): Session =>
  ({ id: 's1', project_id: 'p1', tmux_session: 'olol', is_mine: true, ...over }) as unknown as Session

const states = (entries: Record<string, ActivityState>) => new Map(Object.entries(entries))

describe('justStartedWaiting', () => {
  it('is false on the first poll, even if already awaiting_input', () => {
    const current = new Map([['s1', 'awaiting_input' as const]])
    expect(justStartedWaiting(null, current, [session()])).toBe(false)
  })

  it('is true when a session transitions into awaiting_input', () => {
    const previous = new Map([['s1', 'working' as const]])
    const current = new Map([['s1', 'awaiting_input' as const]])
    expect(justStartedWaiting(previous, current, [session()])).toBe(true)
  })

  it('is false when a session was already awaiting_input', () => {
    const previous = new Map([['s1', 'awaiting_input' as const]])
    const current = new Map([['s1', 'awaiting_input' as const]])
    expect(justStartedWaiting(previous, current, [session()])).toBe(false)
  })

  it('ignores a transition on a session that is not yours', () => {
    const previous = new Map([['s1', 'working' as const]])
    const current = new Map([['s1', 'awaiting_input' as const]])
    expect(justStartedWaiting(previous, current, [session({ is_mine: false })])).toBe(false)
  })

  it('is false when nothing transitioned', () => {
    const previous = new Map([['s1', 'working' as const]])
    const current = new Map([['s1', 'working' as const]])
    expect(justStartedWaiting(previous, current, [session()])).toBe(false)
  })
})

/**
 * The chime played for the session already open in front of you too, so the
 * one moment you were watching was the one it interrupted — which is how a
 * sound alert ends up switched off and then missed for every other session.
 */
describe('justStartedWaiting with a session on screen', () => {
  const previous = states({ s1: 'working', s2: 'working' })

  it('stays quiet when the only session to start waiting is the one on screen', () => {
    const current = states({ s1: 'awaiting_input', s2: 'working' })
    const onScreen = { projectId: 'p1', session: 'olol' }
    expect(justStartedWaiting(previous, current, [session()], onScreen)).toBe(false)
  })

  it('still plays for another session while one is on screen', () => {
    const current = states({ s1: 'working', s2: 'awaiting_input' })
    const sessions = [session(), session({ id: 's2', tmux_session: 'other' })]
    const onScreen = { projectId: 'p1', session: 'olol' }
    expect(justStartedWaiting(previous, current, sessions, onScreen)).toBe(true)
  })

  it('tells sessions of the same name in different projects apart', () => {
    const current = states({ s1: 'awaiting_input' })
    const onScreen = { projectId: 'another-project', session: 'olol' }
    expect(justStartedWaiting(previous, current, [session()], onScreen)).toBe(true)
  })
})

/**
 * A notification from the page has to fire on the same events a push does —
 * starting to wait, and finishing — or the desktop app would say less than a
 * phone does about the same session.
 */
describe('transitions', () => {
  it('reports starting to wait and finishing, each once', () => {
    const sessions = [session(), session({ id: 's2', tmux_session: 'other' })]
    const found = transitions(
      states({ s1: 'working', s2: 'working' }),
      states({ s1: 'awaiting_input', s2: 'idle' }),
      sessions,
    )
    expect(found.map((t) => [t.session.id, t.kind])).toEqual([
      ['s1', 'waiting'],
      ['s2', 'finished'],
    ])
  })

  it('does not call it finished unless it was working', () => {
    // Answering a question can leave a session idle without it having done
    // anything since; the server does not push "finished" for that either.
    const found = transitions(
      states({ s1: 'awaiting_input' }),
      states({ s1: 'idle' }),
      [session()],
    )
    expect(found).toEqual([])
  })

  it('reports nothing on the first poll', () => {
    expect(transitions(null, states({ s1: 'awaiting_input' }), [session()])).toEqual([])
  })

  it('leaves out sessions that are not yours', () => {
    const found = transitions(
      states({ s1: 'working' }),
      states({ s1: 'idle' }),
      [session({ is_mine: false })],
    )
    expect(found).toEqual([])
  })
})

/**
 * A server out of reach makes its sessions `unknown` for a while, and when it
 * answered again a session still waiting on the same question counted as
 * starting to wait. Each time, the same unanswered question was announced
 * again, with a fresh notification that stays until it is clicked.
 */
describe('withLastKnown', () => {
  it('does not announce a question again after a spell of unknown', () => {
    const sessions = [session()]
    const seen = withLastKnown(null, states({ s1: 'awaiting_input' }))
    const gap = states({ s1: 'unknown' })
    const afterGap = withLastKnown(seen, gap)
    expect(transitions(seen, gap, sessions)).toEqual([])
    expect(transitions(afterGap, states({ s1: 'awaiting_input' }), sessions)).toEqual([])
  })

  it('still reports a session that finished while it could not be seen', () => {
    // The server would push this too: it last saw the session working.
    const afterGap = withLastKnown(states({ s1: 'working' }), states({ s1: 'unknown' }))
    const found = transitions(afterGap, states({ s1: 'idle' }), [session()])
    expect(found.map((t) => t.kind)).toEqual(['finished'])
  })

  it('keeps unknown for a session never seen in any other state', () => {
    expect(withLastKnown(null, states({ s1: 'unknown' })).get('s1')).toBe('unknown')
  })

  it('drops a session no longer in the list', () => {
    const next = withLastKnown(states({ s1: 'working', s2: 'idle' }), states({ s1: 'working' }))
    expect([...next.keys()]).toEqual(['s1'])
  })
})

/**
 * The sound alert and the page's notifications for one poll. With the sound
 * alert on, every notification used to be silent, including the ones no chime
 * played for, so switching the sound on made those quieter rather than louder.
 */
describe('alertsFor', () => {
  const onScreen = { projectId: 'p1', session: 'olol' }
  const other = session({ id: 's2', tmux_session: 'other' })

  it('silences a notification only when the chime played for the same poll', () => {
    const alerts = alertsFor(
      states({ s2: 'working' }),
      states({ s2: 'awaiting_input' }),
      [session(), other],
      { onScreen, soundOn: true },
    )
    expect(alerts.chime).toBe(true)
    expect(alerts.notify.map((a) => a.silent)).toEqual([true])
  })

  it('lets a finished session make its own sound with the sound alert on', () => {
    const alerts = alertsFor(states({ s1: 'working' }), states({ s1: 'idle' }), [session()], {
      onScreen: null,
      soundOn: true,
    })
    expect(alerts.chime).toBe(false)
    expect(alerts.notify).toEqual([
      { transition: { session: session(), kind: 'finished' }, silent: false },
    ])
  })

  it('lets the session on screen make its own sound, since it gets no chime', () => {
    const alerts = alertsFor(
      states({ s1: 'working' }),
      states({ s1: 'awaiting_input' }),
      [session()],
      { onScreen, soundOn: true },
    )
    expect(alerts.chime).toBe(false)
    expect(alerts.notify.map((a) => [a.transition.kind, a.silent])).toEqual([['waiting', false]])
  })

  it('never chimes with the sound alert off, and leaves the sound to the system', () => {
    const alerts = alertsFor(states({ s2: 'working' }), states({ s2: 'awaiting_input' }), [other], {
      onScreen: null,
      soundOn: false,
    })
    expect(alerts.chime).toBe(false)
    expect(alerts.notify.map((a) => a.silent)).toEqual([false])
  })

  it('has nothing to say on the first poll', () => {
    const alerts = alertsFor(null, states({ s1: 'awaiting_input' }), [session()], {
      onScreen: null,
      soundOn: true,
    })
    expect(alerts).toEqual({ chime: false, notify: [] })
  })
})
