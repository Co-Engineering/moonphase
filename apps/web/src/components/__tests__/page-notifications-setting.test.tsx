import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Settings } from '../../routes/Settings'
import { api, type WorkspaceProfile } from '../../lib/api'

vi.mock('../../lib/supabase', () => ({
  accessToken: async () => 'test-token',
  client: () => ({ auth: {} }),
}))

vi.mock('../../lib/notifications', () => ({
  pushSupport: () => ({ supported: false, reason: 'not in a test' }),
  isInstalled: () => false,
  isApplePhone: () => false,
  enable: async () => ({}),
  disable: async () => ({}),
}))

const win = window as unknown as { moonphase?: { desktop: boolean; platform: string } }

const requestPermission = vi.fn<() => Promise<NotificationPermission>>()

beforeEach(() => {
  vi.stubGlobal('Notification', { permission: 'default', requestPermission })
  vi.spyOn(api, 'profile').mockResolvedValue({
    harness_connected: false,
    harness_auth_mode: null,
    github_connected: false,
  } as unknown as WorkspaceProfile)
  vi.spyOn(api, 'environments').mockResolvedValue([])
  vi.spyOn(api, 'harnessAccounts').mockResolvedValue([])
  vi.spyOn(api, 'pushStatus').mockResolvedValue({
    configured: true,
    public_key: null,
    subscribed: false,
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  requestPermission.mockReset()
  delete win.moonphase
  window.localStorage.clear()
})

const label = 'Show a notification when a session needs me or finishes'

/**
 * The switch for notifications raised by the open app. A browser only asks
 * for permission because someone pressed this, and a refusal must leave it
 * off with the reason on screen — a switch that shows "on" while the browser
 * blocks every notification is a promise nothing keeps.
 */
describe('notifications while the app is open', () => {
  it('asks the browser for permission when turned on, and stays off if refused', async () => {
    requestPermission.mockResolvedValue('denied')
    render(<Settings onClose={() => {}} onSaved={() => {}} />)

    const box = await screen.findByLabelText(label, undefined, { timeout: 6000 })
    expect(box).not.toBeChecked()
    fireEvent.click(box)

    await waitFor(() => expect(requestPermission).toHaveBeenCalled())
    expect(await screen.findByText(/blocked for this site/)).toBeInTheDocument()
    expect(box).not.toBeChecked()
  })

  it('turns on once the browser allows it', async () => {
    requestPermission.mockResolvedValue('granted')
    render(<Settings onClose={() => {}} onSaved={() => {}} />)

    const box = await screen.findByLabelText(label, undefined, { timeout: 6000 })
    fireEvent.click(box)

    await waitFor(() => expect(box).toBeChecked())
    expect(window.localStorage.getItem('moonphase.pageNotifications')).toBe('on')
  })

  it('is already on in the desktop app, which has no other way to say anything', async () => {
    win.moonphase = { desktop: true, platform: 'darwin' }
    render(<Settings onClose={() => {}} onSaved={() => {}} />)

    expect(await screen.findByLabelText(label, undefined, { timeout: 6000 })).toBeChecked()
    expect(requestPermission).not.toHaveBeenCalled()
  })
})
