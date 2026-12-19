import type { FeedEvent, FeedQuestion } from './api'

/**
 * What Claude Code's permission question before an edit looks like: "Do you
 * want to make this edit to auth.py?" before an Edit, and "Do you want to
 * create auth.py?" (or overwrite, or write to) before a Write. Checked
 * against the 2.1 binary, which builds the question from exactly these verb
 * phrases and the file's name.
 */
const EDIT_QUESTION = /Do you want to (make this edit to|create|overwrite|write to) (.+?)\?\s*$/i

/**
 * Antigravity's questions before its own edit_file and write_file calls, as
 * listed in its prompt patterns (harness/antigravity.py). They name no file:
 * agy shows the path on a line of its own above, which the prompt does not
 * carry.
 */
const AGY_EDIT_QUESTIONS: [RegExp, string][] = [
  [/\bAccept this file edit\?\s*$/i, 'edit_file'],
  [/\bAllow creation of this file\?\s*$/i, 'write_file'],
]

/**
 * What a pending question asks to change: the tool that would change it,
 * and the file's name when the question gives one.
 */
export interface EditTarget {
  tool: string
  file: string | null
}

export function editTarget(question: string): EditTarget | null {
  const trimmed = question.trim()
  for (const [pattern, tool] of AGY_EDIT_QUESTIONS) {
    if (pattern.test(trimmed)) return { tool, file: null }
  }
  const match = EDIT_QUESTION.exec(trimmed)
  if (!match) return null
  // The name may be shown relative to home or to the working directory; the
  // diff's own path is absolute, so only the part after either prefix counts.
  const file = match[2].trim().replace(/^(?:~|\.)\//, '')
  if (!file) return null
  return { tool: /make this edit/i.test(match[1]) ? 'Edit' : 'Write', file }
}

function names(path: string, file: string): boolean {
  return path === file || path.endsWith(`/${file}`)
}

/** Something you typed: a message, or a command at the harness's own prompt. */
function typedByYou(event: FeedEvent): boolean {
  return !event.sidechain && (event.kind === 'user' || event.kind === 'command')
}

/**
 * The change a pending question asks about, or undefined when it asks about
 * something else.
 *
 * The newest diff in the feed used to be shown under any question at all, so
 * a Bash approval read as approval of an edit that had been applied minutes
 * before. Now a diff is shown only under a question about an edit, and only
 * for the newest call of the tool it is about — to a file of the name the
 * question gives, when it gives one — made since you last typed anything: a
 * pending edit is always the newest of its kind, and always belongs to the
 * current turn. When that call has no diff to show, none is shown, rather
 * than an older one already applied. This is a stopgap. Nothing in the
 * transcript says yet which call a prompt is for, so two edits to files with
 * the same name could still be confused — but never an edit with a command.
 */
export function diffForQuestion(question: string, events: FeedEvent[]): FeedEvent | undefined {
  const target = editTarget(question)
  if (!target) return undefined
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (typedByYou(event)) break
    if (event.kind !== 'tool' || event.tool !== target.tool) continue
    if (target.file !== null && !names(event.text, target.file)) continue
    return event.diff?.length ? event : undefined
  }
  return undefined
}

/** Events that are the agent at work. */
const AGENT_AT_WORK = new Set(['assistant', 'thinking', 'tool', 'result'])

/** A slash command with something typed after its name: `/goal fix the tests`. */
const COMMAND_WITH_REQUEST = /^\/\S+\s+\S/

/**
 * What you last asked the agent for, pinned above the feed: the newest
 * message you sent it, leaving out the prompt a sub-agent was started with.
 *
 * A slash command counts too when something was typed after its name and
 * the agent went straight to work on it. `/goal fix the tests`, or a custom
 * command or skill given arguments, is a request in all but form, and the
 * agent can spend hours on it. A command that changes a setting or compacts
 * the conversation (`/model opus`, `/compact`) is dealt with by Claude Code
 * itself, so what comes after it is the next thing you typed, or nothing.
 * One with nothing after its name is left out even when work follows it:
 * after `/rate-limit-options` Claude Code goes back to the request before.
 */
export function lastAsked(events: FeedEvent[]): FeedEvent | undefined {
  let after: FeedEvent | undefined
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.sidechain) continue
    if (event.kind === 'user') return event
    if (
      event.kind === 'command' &&
      after !== undefined &&
      AGENT_AT_WORK.has(after.kind) &&
      COMMAND_WITH_REQUEST.test(event.text)
    ) {
      return event
    }
    after = event
  }
  return undefined
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/

/**
 * The start of a plan for its collapsed card: up to `maxLines` lines that
 * have something on them, with the blank lines between kept so the markdown
 * still reads the same. `more` says whether anything was left out.
 *
 * Cutting inside a fenced code block would leave the fence open, and the
 * markdown renderer would then swallow everything after it into the block, so
 * a fence left open by the cut is closed again.
 */
export function planPreview(markdown: string, maxLines = 10): { text: string; more: boolean } {
  const kept: string[] = []
  let shown = 0
  let more = false
  let fence: string | null = null
  for (const line of markdown.split(/\r?\n/)) {
    const visible = line.trim().length > 0
    if (visible && shown >= maxLines) {
      more = true
      break
    }
    kept.push(line)
    if (visible) shown++
    const marker = FENCE.exec(line)?.[1]
    if (!marker) continue
    if (fence === null) fence = marker
    else if (marker[0] === fence[0] && marker.length >= fence.length && !line.trim().slice(marker.length)) {
      fence = null
    }
  }
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop()
  if (more && fence) kept.push(fence)
  return { text: kept.join('\n'), more }
}

/** The questions a call asked, as one comparable value. */
function asked(questions: FeedQuestion[]): string {
  return JSON.stringify(questions.map((q) => q.question))
}

/**
 * Each AskUserQuestion call's answered questions, by the call's event id.
 *
 * The answers arrive later, on the call's result, which carries the questions
 * again beside them. Nothing in the transcript links a result to its call
 * yet, so they are paired by the questions themselves: a result answers the
 * newest call still waiting that asked exactly the same ones. Claude Code
 * asks and then waits, so that is the call just answered; an older one with
 * the same questions is one that was declined and asked again.
 */
export function answersByCall(events: FeedEvent[]): Map<string, FeedQuestion[]> {
  const waiting = new Map<string, string[]>()
  const answered = new Map<string, FeedQuestion[]>()
  for (const event of events) {
    if (!event.questions?.length) continue
    const key = asked(event.questions)
    if (event.kind === 'tool') {
      waiting.set(key, [...(waiting.get(key) ?? []), event.id])
    } else if (event.kind === 'result') {
      const call = waiting.get(key)?.pop()
      if (call) answered.set(call, event.questions)
    }
  }
  return answered
}

/**
 * Whether `label` is what was picked. A multi-select answer is the picked
 * labels joined with ", ", which is how Claude Code records it; a typed
 * answer matches no option, and is shown as written instead.
 */
export function isChosen(label: string, answer: string | null, multiSelect: boolean): boolean {
  if (answer === null) return false
  if (answer === label) return true
  return multiSelect && answer.split(', ').includes(label)
}
