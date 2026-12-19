import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { RowMenu } from '../RowMenu'

/**
 * Removing a server, project or session was possible all along, at the bottom
 * of a detail panel you had to know to open — so it was reported as impossible.
 */
describe('row actions', () => {
  it('asks before doing something destructive', () => {
    const onSelect = vi.fn()
    render(
      <RowMenu
        label="worker"
        actions={[{ label: 'Remove server', danger: true, onSelect }]}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove server' }))

    // Not yet: the first click asks.
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Remove server' }))
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('lets the question be declined', () => {
    const onSelect = vi.fn()
    render(
      <RowMenu label="worker" actions={[{ label: 'Remove', danger: true, onSelect }]} />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onSelect).not.toHaveBeenCalled()
  })

  it('does what a harmless action says immediately', () => {
    const onSelect = vi.fn()
    render(<RowMenu label="worker" actions={[{ label: 'Share', onSelect }]} />)

    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Share' }))

    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('says why an action is unavailable rather than hiding it', () => {
    // A menu that silently omits things teaches people it is incomplete. Saying
    // "not yours" answers the question they were about to ask.
    render(
      <RowMenu
        label="worker"
        actions={[
          { label: 'Remove', danger: true, disabledReason: 'not yours', onSelect: vi.fn() },
        ]}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    expect(screen.getByText('not yours')).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Remove' })).toBeNull()
  })

  /**
   * "Close session" can only say how many uncommitted files it will keep once
   * the server has counted them, so the confirmation is asked for as it opens.
   */
  it('shows a confirmation the server answers once the answer arrives', async () => {
    let reply: (text: string) => void = () => {}
    const confirmDetail = vi.fn(() => new Promise<string>((resolve) => (reply = resolve)))
    render(
      <RowMenu
        label="olol"
        actions={[
          {
            label: 'Close session',
            danger: true,
            detail: 'Checking for uncommitted changes…',
            confirmDetail,
            onSelect: vi.fn(),
          },
        ]}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Actions for olol' }))
    expect(confirmDetail).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Close session' }))

    expect(screen.getByText('Checking for uncommitted changes…')).toBeTruthy()
    await act(async () => reply('3 uncommitted files will be kept in a hidden snapshot.'))
    expect(screen.getByText('3 uncommitted files will be kept in a hidden snapshot.')).toBeTruthy()
  })

  it('drops an answer for a confirmation that was cancelled', async () => {
    let reply: (text: string) => void = () => {}
    render(
      <RowMenu
        label="olol"
        actions={[
          {
            label: 'Close session',
            danger: true,
            detail: 'Checking…',
            confirmDetail: () => new Promise<string>((resolve) => (reply = resolve)),
            onSelect: vi.fn(),
          },
        ]}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Actions for olol' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Close session' }))
    const stale = reply
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Close session' }))

    await act(async () => stale('an old answer'))

    expect(screen.queryByText('an old answer')).toBeNull()
    expect(screen.getByText('Checking…')).toBeTruthy()
  })
})
