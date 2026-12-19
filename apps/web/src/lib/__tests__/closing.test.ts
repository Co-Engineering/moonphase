import { describe, expect, it } from 'vitest'
import { ApiError } from '../api'
import { closeAnywayQuestion, closeDetail } from '../closing'

const found = (files: number, bytes = 1200) => ({
  files,
  bytes,
  limit_bytes: 50_000_000,
  too_big: bytes > 50_000_000,
})

/**
 * Closing keeps uncommitted work in a hidden snapshot, but only what git can
 * see. The confirmation has to say how much is kept, and must never promise to
 * keep the ignored files it deletes.
 */
describe('the close confirmation', () => {
  it('says how many uncommitted files will be kept', () => {
    expect(closeDetail(found(3))).toContain(
      '3 uncommitted files will be kept in a hidden snapshot',
    )
    expect(closeDetail(found(1))).toContain('1 uncommitted file will be kept')
  })

  it('always says that ignored files are not kept', () => {
    for (const detail of [closeDetail(found(3)), closeDetail(found(0)), closeDetail(null)]) {
      expect(detail).toContain('Files git ignores, such as .env, are not kept.')
    }
  })

  it('says when there is nothing uncommitted', () => {
    expect(closeDetail(found(0))).toContain('Nothing is uncommitted.')
  })

  it('names a repository inside the checkout instead of counting it as kept', () => {
    // A snapshot records only which commit a nested repository is on, so its
    // files used to come back as an empty folder after a promise to keep them.
    const detail = closeDetail({ ...found(3), nested: ['vendor-lib'] })
    expect(detail).toContain('2 uncommitted files will be kept in a hidden snapshot')
    expect(detail).toContain(
      'vendor-lib is a git repository of its own, whose contents a snapshot cannot keep, ' +
        'so you will be asked before it is deleted.',
    )
  })

  it('promises nothing kept when the repositories are all there is', () => {
    const detail = closeDetail({ ...found(2), nested: ['a', 'b'] })
    expect(detail).not.toContain('will be kept')
    expect(detail).toContain('a, b are git repositories of their own')
  })

  it('says a stopped project leaves the folder where it is', () => {
    // Closing then touches nothing on disk, so no snapshot is taken either.
    const detail = closeDetail({ ...found(0), stopped: true })
    expect(detail).toContain('Its project is stopped')
    expect(detail).toContain('its worktree stays on the server')
    expect(detail).not.toContain('removes its worktree')
    expect(detail).not.toContain('hidden snapshot')
  })

  it('warns ahead of time when there is too much to keep', () => {
    const detail = closeDetail(found(4210, 312_000_000))
    expect(detail).toContain('4210 files, 312.0 MB')
    expect(detail).toContain('more than a hidden snapshot keeps (50.0 MB)')
    expect(detail).not.toContain('will be kept')
  })
})

describe('closing anyway', () => {
  it('asks when the work was too big to keep', () => {
    const err = new ApiError(409, 'Too much.', 'uncommitted_too_big', { bytes: 312_000_000 })
    expect(closeAnywayQuestion(err, 'olol')).toBe(
      "Couldn't save 312.0 MB of uncommitted changes in olol. Close anyway? They will be deleted.",
    )
  })

  it('asks when git could not save it, in the words the server used', () => {
    const err = new ApiError(409, 'Could not save: disk full.', 'uncommitted_not_saved', {})
    expect(closeAnywayQuestion(err, 'olol')).toBe(
      'Could not save: disk full. Close olol anyway? Its changes will be deleted.',
    )
  })

  it('asks about repositories a snapshot cannot keep, in the words the server used', () => {
    const err = new ApiError(
      409,
      'vendor-lib is a git repository of its own. Closing anyway deletes it.',
      'nested_repos',
      { nested: ['vendor-lib'] },
    )
    expect(closeAnywayQuestion(err, 'olol')).toBe(
      'vendor-lib is a git repository of its own. Closing anyway deletes it. Close olol anyway?',
    )
  })

  it('does not ask about any other failure', () => {
    expect(closeAnywayQuestion(new ApiError(409, 'Something else.'), 'olol')).toBeNull()
    expect(
      closeAnywayQuestion(new ApiError(502, 'SSH.', 'uncommitted_too_big'), 'olol'),
    ).toBeNull()
    expect(closeAnywayQuestion(new Error('boom'), 'olol')).toBeNull()
  })
})
