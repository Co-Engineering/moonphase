import { describe, expect, it } from 'vitest'
import type { FeedEvent, FeedQuestion } from '../api'
import {
  answersByCall,
  diffForQuestion,
  editTarget,
  isChosen,
  lastAsked,
  planPreview,
} from '../feedContent'

function ev(over: Partial<FeedEvent>): FeedEvent {
  return {
    id: 'e',
    kind: 'tool',
    text: '',
    at: null,
    tool: null,
    ok: null,
    sidechain: false,
    diff: null,
    added: 0,
    removed: 0,
    truncated: false,
    image_media_type: null,
    image_data: null,
    todos: null,
    ...over,
  }
}

const aDiff = [{ sign: '+', text: 'x' }]

/**
 * Claude Code builds its edit question from a verb phrase and the file's
 * name. Anything else on screen — a Bash command, a fetch — is not about a
 * change, and must never be shown with one.
 */
describe('which file a question asks to change', () => {
  it('reads the file and the tool from an edit or a write question', () => {
    expect(editTarget('Do you want to make this edit to auth.py?')).toEqual({
      tool: 'Edit',
      file: 'auth.py',
    })
    expect(editTarget('Do you want to create notes/todo.md?')).toEqual({
      tool: 'Write',
      file: 'notes/todo.md',
    })
    expect(editTarget('Do you want to overwrite README.md?')?.tool).toBe('Write')
    expect(editTarget('Do you want to write to ~/.bashrc?')).toEqual({
      tool: 'Write',
      file: '.bashrc',
    })
  })

  it('finds nothing in a question about anything else', () => {
    expect(editTarget('Do you want to proceed?')).toBeNull()
    expect(editTarget('Do you want to allow Claude to fetch this content?')).toBeNull()
    expect(editTarget('Is this a project you created or one you trust?')).toBeNull()
  })
})

/**
 * The approval card used to show the newest diff in the feed under any
 * question at all, so a Bash approval looked like approval of an edit that
 * had already been applied. A diff now goes only with a question naming it.
 */
describe('the diff shown with a pending question', () => {
  const edit = ev({ id: 'edit', tool: 'Edit', text: '/workspace/src/auth.py', diff: aDiff })

  it('is the edit the question names', () => {
    expect(diffForQuestion('Do you want to make this edit to auth.py?', [edit])).toBe(edit)
  })

  it('is nothing under a question that is not about an edit', () => {
    const bash = ev({ id: 'bash', tool: 'Bash', text: 'rm -rf build' })
    expect(diffForQuestion('Do you want to proceed?', [edit, bash])).toBeUndefined()
  })

  it('is nothing when the question names a different file', () => {
    expect(diffForQuestion('Do you want to make this edit to routes.py?', [edit])).toBeUndefined()
  })

  it('does not take a file that only ends with the same letters', () => {
    const other = ev({ tool: 'Edit', text: '/workspace/src/oauth.py', diff: aDiff })
    expect(diffForQuestion('Do you want to make this edit to auth.py?', [other])).toBeUndefined()
  })

  it('is the newest change to that file, of the kind the question names', () => {
    const created = ev({ id: 'created', tool: 'Write', text: '/workspace/src/auth.py', diff: aDiff })
    const later = ev({ id: 'later', tool: 'Edit', text: '/workspace/src/auth.py', diff: aDiff })
    const events = [created, edit, later]
    expect(diffForQuestion('Do you want to make this edit to auth.py?', events)).toBe(later)
    expect(diffForQuestion('Do you want to create auth.py?', events)).toBe(created)
  })

  it('matches a name given relative to the working directory', () => {
    expect(diffForQuestion('Do you want to make this edit to src/auth.py?', [edit])).toBe(edit)
  })

  it('looks no further back than the last thing you asked for', () => {
    // A pending edit belongs to the current turn; one from before it was
    // already applied, even if the new one has not reached the feed yet.
    const asked = ev({ id: 'ask', kind: 'user', text: 'now tidy it up' })
    expect(
      diffForQuestion('Do you want to make this edit to auth.py?', [edit, asked]),
    ).toBeUndefined()
  })

  it('looks no further back than a command you ran either', () => {
    const goal = ev({ id: 'goal', kind: 'command', text: '/goal tidy it up' })
    expect(
      diffForQuestion('Do you want to make this edit to auth.py?', [edit, goal]),
    ).toBeUndefined()
  })

  it('is nothing when the newest edit to that file has no diff, not an older one', () => {
    // The newest call is the one waiting; an older one was already applied.
    const empty = ev({ id: 'empty', tool: 'Edit', text: '/workspace/src/auth.py', diff: null })
    expect(
      diffForQuestion('Do you want to make this edit to auth.py?', [edit, empty]),
    ).toBeUndefined()
  })

  it('finds a file whose path was shortened from the left for the row', () => {
    // A path too long for one row keeps its end, which is where the name is.
    const deep = ev({ id: 'deep', tool: 'Edit', text: '…/very/deep/src/auth.py', diff: aDiff })
    expect(diffForQuestion('Do you want to make this edit to auth.py?', [deep])).toBe(deep)
  })
})

/**
 * Antigravity asks "Accept this file edit?" before an edit_file call and
 * "Allow creation of this file?" before a write_file, and names no file in
 * either. The diff is that tool's newest call, which is the one waiting.
 */
describe('the diff shown with an Antigravity question', () => {
  const asked = ev({ id: 'ask', kind: 'user', text: 'greet everyone' })
  const editFile = ev({ id: 'edit', tool: 'edit_file', text: '/workspace/greet.txt', diff: aDiff })
  const writeFile = ev({ id: 'write', tool: 'write_file', text: '/workspace/new.txt', diff: aDiff })

  it('reads which tool each question is for', () => {
    expect(editTarget('Accept this file edit?')).toEqual({ tool: 'edit_file', file: null })
    expect(editTarget('Allow creation of this file?')).toEqual({ tool: 'write_file', file: null })
    expect(editTarget('Run this command?')).toBeNull()
    expect(editTarget('Allow access to this file?')).toBeNull()
  })

  it('is the edit an edit question is about', () => {
    expect(diffForQuestion('Accept this file edit?', [asked, writeFile, editFile])).toBe(editFile)
  })

  it('is the new file a creation question is about', () => {
    expect(diffForQuestion('Allow creation of this file?', [asked, writeFile, editFile])).toBe(
      writeFile,
    )
  })

  it('is nothing under a question about a command', () => {
    const run = ev({ id: 'run', tool: 'run_command', text: 'touch x' })
    expect(diffForQuestion('Run this command?', [asked, editFile, run])).toBeUndefined()
  })

  it('looks no further back than the last thing you asked for', () => {
    expect(diffForQuestion('Accept this file edit?', [editFile, asked])).toBeUndefined()
  })
})

/**
 * "Last asked" is the request the agent is working on. A slash command only
 * takes it over when it carries a request of its own and the agent went to
 * work on it; a setting changed or a conversation compacted does not.
 */
describe('what you last asked for', () => {
  const asked = ev({ id: 'ask', kind: 'user', text: 'add a health endpoint' })
  const reply = ev({ id: 'reply', kind: 'assistant', text: 'On it.' })

  it('is the newest message you sent', () => {
    const next = ev({ id: 'next', kind: 'user', text: 'and a readiness probe' })
    expect(lastAsked([asked, reply, next])).toBe(next)
  })

  it('is not the prompt a sub-agent was started with', () => {
    const sub = ev({ id: 'sub', kind: 'user', text: 'find the routers', sidechain: true })
    expect(lastAsked([asked, reply, sub])).toBe(asked)
  })

  it('is a command with a request the agent went to work on', () => {
    const goal = ev({ id: 'goal', kind: 'command', text: '/goal close the fixed issues' })
    const work = ev({ id: 'work', kind: 'tool', tool: 'Bash', text: 'gh issue list' })
    expect(lastAsked([asked, reply, goal, work])).toBe(goal)
  })

  it('is not a command the agent did not start on', () => {
    const model = ev({ id: 'model', kind: 'command', text: '/model opus' })
    const compact = ev({ id: 'compact', kind: 'command', text: '/compact keep the routes' })
    const divider = ev({ id: 'divider', kind: 'compaction', text: 'Conversation compacted' })
    expect(lastAsked([asked, reply, model])).toBe(asked)
    expect(lastAsked([asked, reply, compact, divider])).toBe(asked)
  })

  it('is not a command with nothing after its name, even when work follows it', () => {
    // After a usage limit resets, Claude Code carries on with the request
    // before; the command only set that up.
    const limits = ev({ id: 'limits', kind: 'command', text: '/rate-limit-options' })
    expect(lastAsked([asked, reply, limits, reply])).toBe(asked)
  })

  it('is not a command a background task woke the agent after', () => {
    const effort = ev({ id: 'effort', kind: 'command', text: '/effort high' })
    const note = ev({ id: 'note', kind: 'system', text: 'Background command finished' })
    expect(lastAsked([asked, reply, effort, note, reply])).toBe(asked)
  })
})

/**
 * A collapsed plan shows its first lines. Cutting inside a code block would
 * leave the fence open and turn the rest of the card into code, so the cut
 * closes it again.
 */
describe('the preview of a plan', () => {
  it('keeps the first lines that have something on them, and says there is more', () => {
    const plan = ['# Title', '', 'one', 'two', 'three', '', 'four'].join('\n')
    expect(planPreview(plan, 3)).toEqual({ text: '# Title\n\none\ntwo', more: true })
  })

  it('is the whole plan when it is short', () => {
    expect(planPreview('# Title\n\nshort\n', 10)).toEqual({ text: '# Title\n\nshort', more: false })
  })

  it('closes a code fence the cut left open', () => {
    const plan = ['# Title', '```ts', 'const a = 1', 'const b = 2', '```', 'after'].join('\n')
    expect(planPreview(plan, 3).text).toBe('# Title\n```ts\nconst a = 1\n```')
  })

  it('leaves a fence that closed before the cut alone', () => {
    const plan = ['```', 'code', '```', 'one', 'two'].join('\n')
    expect(planPreview(plan, 4).text).toBe('```\ncode\n```\none')
  })
})

function question(text: string, answer: string | null = null): FeedQuestion {
  return { question: text, header: '', multi_select: false, options: [], answer }
}

/**
 * The answers arrive on a later result that repeats the questions. Paired by
 * those questions, so each card gets its own answers and no other's.
 */
describe('pairing answers with the call that asked', () => {
  it('gives a call the answers of the result that repeats its questions', () => {
    const call = ev({ id: 'call', tool: 'AskUserQuestion', questions: [question('Which DB?')] })
    const result = ev({
      id: 'result',
      kind: 'result',
      ok: true,
      questions: [question('Which DB?', 'Postgres')],
    })
    expect(answersByCall([call, result]).get('call')?.[0].answer).toBe('Postgres')
  })

  it('leaves a call that is still waiting unanswered', () => {
    const call = ev({ id: 'call', tool: 'AskUserQuestion', questions: [question('Which DB?')] })
    const other = ev({ id: 'r', kind: 'result', questions: [question('Which port?', '8080')] })
    expect(answersByCall([call, other]).has('call')).toBe(false)
  })

  it('answers the question asked again, not the one that was declined', () => {
    const declined = ev({ id: 'first', tool: 'AskUserQuestion', questions: [question('Which DB?')] })
    const again = ev({ id: 'second', tool: 'AskUserQuestion', questions: [question('Which DB?')] })
    const result = ev({ id: 'r', kind: 'result', questions: [question('Which DB?', 'SQLite')] })
    const answers = answersByCall([declined, again, result])
    expect(answers.has('first')).toBe(false)
    expect(answers.get('second')?.[0].answer).toBe('SQLite')
  })
})

describe('which option was picked', () => {
  it('is the option whose label is the answer', () => {
    expect(isChosen('Postgres', 'Postgres', false)).toBe(true)
    expect(isChosen('SQLite', 'Postgres', false)).toBe(false)
    expect(isChosen('SQLite', null, false)).toBe(false)
  })

  it('is each label in a multi-select answer', () => {
    expect(isChosen('Lint', 'Lint, Unit tests', true)).toBe(true)
    expect(isChosen('Unit tests', 'Lint, Unit tests', true)).toBe(true)
    expect(isChosen('E2E', 'Lint, Unit tests', true)).toBe(false)
  })
})
