import type { FeedEvent, FeedQuestion } from './api'

/**
 * What Claude Code's permission question before an edit looks like: "Do you
 * want to make this edit to auth.py?" before an Edit, and "Do you want to
 * create auth.py?" (or overwrite, or write to) before a Write. Checked
 * against the 2.1 binary, which builds the question from exactly these verb
 * phrases and the file's name.
 */
const EDIT_QUESTION = /Do you want to (make this edit to|create|overwrite|write to) (.+?)\?\s*$/i

/** The file a pending question asks to change, and with which tool. */
export function editTarget(question: string): { tool: 'Edit' | 'Write'; file: string } | null {
  const match = EDIT_QUESTION.exec(question.trim())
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

/**
 * The change a pending question asks about, or undefined when it asks about
 * something else.
 *
 * The newest diff in the feed used to be shown under any question at all, so
 * a Bash approval read as approval of an edit that had been applied minutes
 * before. Now a diff is shown only under a question about an edit, and only
 * the newest change of the same kind to a file of the name the question
 * gives, made since you last asked for something: a pending edit always
 * belongs to the current turn. This is a stopgap. Nothing in the transcript
 * says yet which call a prompt is for, so two edits to files with the same
 * name could still be confused — but never an edit with a command.
 */
export function diffForQuestion(question: string, events: FeedEvent[]): FeedEvent | undefined {
  const target = editTarget(question)
  if (!target) return undefined
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.kind === 'user' && !event.sidechain) break
    if (
      event.kind === 'tool' &&
      event.tool === target.tool &&
      event.diff?.length &&
      names(event.text, target.file)
    ) {
      return event
    }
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
