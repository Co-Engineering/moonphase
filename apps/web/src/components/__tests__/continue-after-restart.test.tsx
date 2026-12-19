import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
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

afterEach(() => vi.restoreAllMocks())

const profile = {
  claude_settings_json: null,
  claude_md: null,
  mcp_json: null,
  skills: {},
  env_vars: {},
  harness_connected: false,
  harness_auth_mode: null,
  github_connected: false,
} as unknown as WorkspaceProfile

async function openClaudeTab(saved: Partial<WorkspaceProfile> = {}) {
  vi.spyOn(api, 'profile').mockResolvedValue({ ...profile, ...saved })
  vi.spyOn(api, 'environments').mockResolvedValue([])
  vi.spyOn(api, 'harnesses').mockResolvedValue([])
  vi.spyOn(api, 'harnessAccounts').mockResolvedValue([])
  vi.spyOn(api, 'mcpOAuthConnections').mockResolvedValue([])
  render(<Settings onClose={() => {}} onSaved={() => {}} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Claude Code' }))
  return screen.findByRole('checkbox', { name: /continue interrupted work after a restart/i })
}

/**
 * After a restart a session comes back with its conversation reopened, and
 * then waits. Telling it to carry on unattended is the person's call, so the
 * choice is off until they tick it, sits with Claude Code's settings, and is
 * saved on its own as it is ticked rather than with the form below it.
 */
describe('continuing interrupted work after a restart', () => {
  it('is off until the person turns it on', async () => {
    expect(await openClaudeTab()).not.toBeChecked()
  })

  it('saves the choice as soon as it is ticked', async () => {
    const box = await openClaudeTab()
    const saved = vi
      .spyOn(api, 'setContinueAfterRestart')
      .mockResolvedValue({ ...profile, continue_after_restart: true })

    fireEvent.click(box)

    await waitFor(() => expect(saved).toHaveBeenCalledWith(true))
  })

  it('shows a saved choice as on, and turning it off saves that too', async () => {
    const box = await openClaudeTab({ continue_after_restart: true })
    expect(box).toBeChecked()
    const saved = vi
      .spyOn(api, 'setContinueAfterRestart')
      .mockResolvedValue({ ...profile, continue_after_restart: false })

    fireEvent.click(box)

    await waitFor(() => expect(saved).toHaveBeenCalledWith(false))
  })
})
