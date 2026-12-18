import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readDraft, writeDraft } from '../feedDraft'

/**
 * Drafts live in localStorage so they outlast the Feed. Storage is not always
 * there (private browsing) or not always willing (full), and neither may ever
 * break the Feed: the draft is simply not kept.
 */
describe('a Feed draft in storage', () => {
  beforeEach(() => window.localStorage.clear())
  afterEach(() => vi.restoreAllMocks())

  it('is kept per project and session', () => {
    writeDraft('p1', 's1', 'first')
    writeDraft('p1', 's2', 'second')
    writeDraft('p2', 's1', 'third')
    expect(readDraft('p1', 's1')).toBe('first')
    expect(readDraft('p1', 's2')).toBe('second')
    expect(readDraft('p2', 's1')).toBe('third')
    expect(readDraft('p2', 's2')).toBe('')
  })

  it('is forgotten once empty, so sent messages do not pile up', () => {
    writeDraft('p1', 's1', 'something')
    writeDraft('p1', 's1', '')
    expect(window.localStorage.length).toBe(0)
  })

  it('reads as empty when storage cannot be read', () => {
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    expect(readDraft('p1', 's1')).toBe('')
  })

  it('is quietly not kept when storage cannot be written', () => {
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    expect(() => writeDraft('p1', 's1', 'too much')).not.toThrow()
  })
})
