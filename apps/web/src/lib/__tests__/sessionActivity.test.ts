import { describe, expect, it } from 'vitest'
import { justStartedWaiting, transitions } from '../sessionActivity'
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
