import { afterEach, describe, expect, it } from 'vitest'
import { pushSupport } from '../notifications'

const win = window as unknown as { moonphase?: { desktop: boolean; platform: string } }

afterEach(() => {
  delete win.moonphase
})

/**
 * Every check push makes passes in Electron, so Settings offered "Enable on
 * this device" in the desktop app and it failed afterwards, from a service
 * worker that cannot register on a page loaded from disk. Saying so up front,
 * with what it does instead, is the honest answer.
 */
describe('pushSupport in the desktop app', () => {
  it('says the app cannot receive push, and what it does instead', () => {
    win.moonphase = { desktop: true, platform: 'darwin' }
    const support = pushSupport()
    expect(support.supported).toBe(false)
    if (support.supported) return
    expect(support.reason).toMatch(/desktop app cannot receive push/)
    expect(support.fix).toMatch(/its own notifications/)
  })
})
