import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Toasts } from '../Toasts'
import { clearToasts, showError, showToast, TOAST_MS } from '../../lib/toast'

/**
 * The sidebar's actions run from a menu that has closed by the time they
 * finish, so a removal that failed over a flaky SSH link used to look exactly
 * like nothing had happened. A toast is where that gets said.
 */
describe('toasts', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    act(() => clearToasts())
    vi.useRealTimers()
  })

  it('says what failed and why, then goes away by itself', () => {
    render(<Toasts />)

    act(() => {
      showError('Could not remove worker', new Error('SSH connection lost.'))
    })

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Could not remove worker: SSH connection lost.',
    )
    act(() => {
      vi.advanceTimersByTime(TOAST_MS)
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps a question until it is answered, and answering runs it once', () => {
    const run = vi.fn()
    render(<Toasts />)

    act(() => {
      showToast('Close anyway?', {
        tone: 'error',
        action: { label: 'Close anyway', danger: true, run },
      })
    })
    act(() => {
      vi.advanceTimersByTime(TOAST_MS * 3)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Close anyway' }))

    expect(run).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Close anyway?')).toBeNull()
  })

  it('can be dismissed without answering', () => {
    const run = vi.fn()
    render(<Toasts />)
    act(() => {
      showToast('Close anyway?', { action: { label: 'Close anyway', run } })
    })

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))

    expect(screen.queryByText('Close anyway?')).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })

  it('shows several at once, oldest first', () => {
    render(<Toasts />)
    act(() => {
      showError('Could not remove a', new Error('one'))
      showError('Could not remove b', new Error('two'))
    })

    expect(screen.getAllByRole('alert').map((el) => el.textContent)).toEqual([
      expect.stringContaining('Could not remove a: one'),
      expect.stringContaining('Could not remove b: two'),
    ])
  })
})
