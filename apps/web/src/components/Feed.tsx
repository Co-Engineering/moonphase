import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  api,
  feedUrl,
  uploadSessionFile,
  type DiffLine,
  type FeedEvent,
  type FeedQuestion,
  type Prompt,
  type TodoItem,
} from '../lib/api'
import { readDraft, writeDraft } from '../lib/feedDraft'
import { keepFeedSocket } from '../lib/feedSocket'
import { copyText } from '../lib/clipboard'
import {
  answersByCall,
  diffForQuestion,
  isChosen,
  lastAsked,
  planPreview,
} from '../lib/feedContent'
import { Markdown } from './Markdown'

// Mirrors the backend's own limit (feed.py's and terminal.py's
// _MAX_UPLOAD_BYTES, both 15 MB) so an oversized file is refused here —
// instantly, before it ever leaves the device — rather than after however
// long an upload takes to fail.
const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024
const MAX_ATTACHMENT_MESSAGE = 'Attachments are limited to 15 MB.'

// How long a Stop that went through, but was not seen to land, says
// "Stopping…" before it can be pressed again. The server watches the terminal
// go still after the Escape; when it does not see that, the agent may still be
// at work, and a button stuck on "Stopping…" would leave no way to try again.
const STOP_PENDING_MAX_MS = 10_000
// How long a Stop that landed keeps the button away when nothing else says
// the agent has started again. Only the polled feed relies on this: its
// activity is the server's monitor's, which looks every 20 s, goes on calling
// a still terminal "working" for 45 s, and cannot tell a turn started from the
// terminal from the one just stopped. Long enough for that "working" to turn
// "idle", which brings the button back to normal first.
const STOP_LANDED_MAX_MS = 75_000
// On the live feed, how long after the last change the socket reported the
// terminal counts as still. The socket reads it every 1.5 s and reports each
// change, and a working agent's spinner changes it on every read; this allows
// for a read or two that came back slowly.
const PANE_STILL_AFTER_MS = 5_000
// A second tap on Stop this soon after the first is the same tap twice, not a
// second request. Sent, it would come back refused (the server takes one Stop
// per session every few seconds) and put an error under a Stop that worked.
const STOP_TAP_GUARD_MS = 500

interface Attachment {
  id: string
  file: File
  /** Images get their own preview and land in the session's home, same as
   *  before; anything else has no useful thumbnail and goes to the working
   *  tree instead — see `addFiles`. */
  kind: 'image' | 'file'
  previewUrl?: string
  /** Set once the upload lands and the container has a path to point at. */
  path: string | null
  uploading: boolean
  error: string | null
}

interface Props {
  projectId: string
  session: string
  running: boolean
  /**
   * Shared with view-only access. The feed is the whole point of a read-only
   * share, so it streams exactly as it does for anyone else; only the ways of
   * putting something *into* the session go away.
   */
  readOnly?: boolean
  /** Called when an attempt to send was refused, so the caller can react. */
  onRefusedInput?: () => void
  /**
   * What to call the agent on its own rows and while it works. Every feed
   * said "Claude" when Claude Code was the only harness with one; an
   * Antigravity session's replies are not Claude's.
   */
  agent?: string
}

const TOOL_ICON: Record<string, string> = {
  Read: '◇',
  Edit: '✎',
  Write: '✎',
  Bash: '$',
  Grep: '⌕',
  Glob: '⌕',
  Task: '⚙',
  WebFetch: '↓',
  WebSearch: '⌕',
}

/** Newest wins on id, and the buffer is bounded — a long session is unbounded. */
const MAX_EVENTS = 600

function merge(current: FeedEvent[], incoming: FeedEvent[]): FeedEvent[] {
  if (incoming.length === 0) return current
  const seen = new Set(current.map((e) => e.id))
  const fresh = incoming.filter((e) => !seen.has(e.id))
  return fresh.length ? [...current, ...fresh].slice(-MAX_EVENTS) : current
}

// Below this, two timestamps a row apart are not a gap worth marking — the
// same burst of tool calls that always lands together while the agent works.
const TIME_GAP_MS = 60_000

type FeedListRow =
  | { kind: 'event'; event: FeedEvent; thread?: FeedEvent[] }
  | { kind: 'divider'; key: string; label: string }
  | { kind: 'tool-group'; key: string; events: FeedEvent[] }

/** A stamp inserted wherever more than `TIME_GAP_MS` passed since the last
 *  timestamped row — including one before the very first — so scrolling
 *  through history shows where the time actually went, without repeating a
 *  clock on every line. Takes rows rather than raw events so it can run
 *  after `attachSidechainThreads` and leave a thread-carrying row untouched
 *  rather than losing the thread it's carrying. */
function insertTimeDividers(rows: FeedListRow[]): FeedListRow[] {
  const out: FeedListRow[] = []
  let last: number | null = null
  for (const row of rows) {
    if (row.kind !== 'event') {
      out.push(row)
      continue
    }
    const at = row.event.at ? Date.parse(row.event.at) : NaN
    if (!Number.isNaN(at) && (last === null || at - last > TIME_GAP_MS)) {
      out.push({ kind: 'divider', key: `t-${row.event.id}`, label: formatEventTime(at) })
    }
    if (!Number.isNaN(at)) last = at
    out.push(row)
  }
  return out
}

/** A run of at least this many plain tool calls in a row collapses into one
 *  "N tool calls" line — a judgment call about what reads as a burst worth
 *  folding away, not a technical constraint. */
const TOOL_BURST_MIN_SIZE = 3

/**
 * Pairs a `Task` tool call with the sidechain (sub-agent) events that follow
 * it, so the feed can show them as one collapsible thread instead of a run
 * of individually dimmed rows interleaved with the main conversation.
 *
 * There is no real parent id linking a sidechain run to the Task call that
 * spawned it (Claude Code's transcript records a flat `isSidechain` flag and
 * nothing else) — this is a heuristic: the most recent unclaimed `Task` call
 * claims the very next run of sidechain events. It fails safe rather than
 * guessing wrong: a sidechain run with no preceding Task call (cut off by
 * `MAX_EVENTS`, say), or two `Task` calls with nothing resolved between them
 * (which Task would the next run even belong to?), both fall through to
 * today's flat, individually dimmed rows rather than attaching to the wrong
 * thread.
 */
function attachSidechainThreads(events: FeedEvent[]): FeedListRow[] {
  const rows: FeedListRow[] = []
  let pendingTask: number | 'ambiguous' | null = null
  let i = 0
  while (i < events.length) {
    const event = events[i]
    if (event.sidechain) {
      const run: FeedEvent[] = []
      while (i < events.length && events[i].sidechain) {
        run.push(events[i])
        i++
      }
      if (typeof pendingTask === 'number') {
        const claimed = rows[pendingTask]
        if (claimed.kind === 'event') claimed.thread = run
      } else {
        for (const sidechainEvent of run) rows.push({ kind: 'event', event: sidechainEvent })
      }
      pendingTask = null
      continue
    }
    rows.push({ kind: 'event', event })
    if (event.kind === 'tool' && event.tool === 'Task') {
      pendingTask = pendingTask === null ? rows.length - 1 : 'ambiguous'
    }
    i++
  }
  return rows
}

/**
 * Folds a run of `TOOL_BURST_MIN_SIZE`+ plain tool calls into one collapsed
 * row. A call carrying a diff is never folded in — an Edit or Write worth
 * approving on its own merits must stay visible, not buried in a summary
 * someone has to expand to notice. A plan or a set of questions stays out
 * for the same reason: each is a card to read before answering. A row
 * already carrying a sidechain thread is left alone too: it renders as its
 * own `SubagentThread`, not a plain tool line, so it shouldn't be swallowed
 * into a burst summary either.
 */
function groupToolBursts(rows: FeedListRow[]): FeedListRow[] {
  const out: FeedListRow[] = []
  let run: FeedEvent[] = []
  const flush = () => {
    if (run.length >= TOOL_BURST_MIN_SIZE) {
      out.push({ kind: 'tool-group', key: `g-${run[0].id}`, events: run })
    } else {
      for (const event of run) out.push({ kind: 'event', event })
    }
    run = []
  }
  for (const row of rows) {
    if (row.kind === 'event' && !row.thread && isPlainToolCall(row.event)) {
      run.push(row.event)
      continue
    }
    flush()
    out.push(row)
  }
  flush()
  return out
}

function isPlainToolCall(event: FeedEvent): boolean {
  return (
    event.kind === 'tool' && !event.diff?.length && !event.plan && !event.questions?.length
  )
}

function formatEventTime(at: number): string {
  const d = new Date(at)
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return time
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (d.toDateString() === yesterday.toDateString()) return `Yesterday ${time}`
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`
}

/**
 * The phone client.
 *
 * A readable account of what the agent is doing, rather than an 80-column TUI
 * on a 390-pixel screen. It never attaches a terminal — partly because it does
 * not need one, and partly because tmux sizes a window to its most recent
 * client, so a phone attaching would squeeze the desktop down to phone width.
 *
 * Everything it sends goes through the same session the desktop is attached
 * to, so answering here shows up there as if it had been typed.
 */
export function Feed({
  projectId,
  session,
  running,
  readOnly = false,
  onRefusedInput,
  agent = 'Claude',
}: Props) {
  const [events, setEvents] = useState<FeedEvent[]>([])
  const [prompt, setPrompt] = useState<Prompt | null>(null)
  const [activity, setActivity] = useState('unknown')
  const [available, setAvailable] = useState(true)
  const [live, setLive] = useState(false)
  // Briefly true right after falling back to polling, so the change is
  // visible rather than only ever knowable from a hover title — which is
  // never available on the phone this view is mainly built for.
  const [justWentQuiet, setJustWentQuiet] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The unsent message, kept in storage per session (see feedDraft.ts) so it
  // survives switching sessions and the phone evicting the app. Reloaded
  // during render when the session changes under a mounted Feed, so the
  // first frame never shows the previous session's draft. Held together with
  // the session it belongs to, so a send that finishes after a switch clears
  // only its own. Someone who can only watch cannot send a draft, and on a
  // shared device the one stored here may not be theirs, so it is not shown.
  const draftKey = `${projectId}:${session}`
  const storedDraft = () => (readOnly ? '' : readDraft(projectId, session))
  const [draft, setDraft] = useState(() => ({ key: draftKey, text: storedDraft() }))
  if (draft.key !== draftKey) setDraft({ key: draftKey, text: storedDraft() })
  const message = draft.text
  const setMessage = useCallback(
    (text: string) => {
      setDraft({ key: draftKey, text })
      writeDraft(projectId, session, text)
    },
    [draftKey, projectId, session],
  )
  const [sending, setSending] = useState(false)
  const [attachments, setAttachments] = useState<Attachment[]>([])
  // Whether this session's harness has a key that stops it (the server says),
  // whether a Stop is on its way or has not been seen to land yet, and
  // whether one landed: the terminal went still after the Escape, so the work
  // the button was for is over, whatever the activity goes on saying.
  const [canInterrupt, setCanInterrupt] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [stopLanded, setStopLanded] = useState(false)
  const stopTappedAtRef = useRef(0)
  // Live feed only: whether the terminal is changing now, as a working
  // agent's spinner keeps it changing. The activity cannot say so in time:
  // it calls a terminal "working" for 45 s after it last changed, so it would
  // offer Stop for most of a minute after every turn, stopped or finished.
  // Every "prompt" message the socket sends for a screen that moved is a
  // change it saw, except the first on each connection, which is the terminal
  // as it was found. After a
  // Stop lands the count starts again too, so the stopped agent redrawing its
  // screen once is not taken for it moving.
  const [paneMoving, setPaneMoving] = useState(false)
  const paneChangesRef = useRef(0)
  const paneStillTimerRef = useRef<number | undefined>(undefined)
  const resetPaneMotion = useCallback(() => {
    paneChangesRef.current = 0
    window.clearTimeout(paneStillTimerRef.current)
    setPaneMoving(false)
  }, [])
  const notePaneChange = useCallback(() => {
    paneChangesRef.current += 1
    if (paneChangesRef.current < 2) return
    setPaneMoving(true)
    // Moving again after a Stop landed is a new turn, which can be stopped.
    setStopLanded(false)
    window.clearTimeout(paneStillTimerRef.current)
    paneStillTimerRef.current = window.setTimeout(() => setPaneMoving(false), PANE_STILL_AFTER_MS)
  }, [])

  const bottomRef = useRef<HTMLDivElement | null>(null)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const messageRef = useRef<HTMLTextAreaElement | null>(null)
  // Only follow new output when the reader is already at the bottom; yanking
  // the view while someone is reading history is worse than a missed update.
  const pinnedRef = useRef(true)
  const disposedRef = useRef(false)

  // Object URLs are the browser's, not React's — they leak until revoked, so
  // every attachment that ever existed gets cleaned up on the way out.
  const revokeAttachments = useCallback((list: Attachment[]) => {
    for (const a of list) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl)
  }, [])
  const attachmentsRef = useRef<Attachment[]>([])
  useEffect(() => {
    attachmentsRef.current = attachments
  }, [attachments])
  useEffect(() => () => revokeAttachments(attachmentsRef.current), [revokeAttachments])

  const addFiles = useCallback(
    (files: Iterable<File>) => {
      const incoming = Array.from(files)
      if (!incoming.length) return
      const next: Attachment[] = incoming.map((file) => {
        const isImage = file.type.startsWith('image/')
        const tooLarge = file.size > MAX_ATTACHMENT_BYTES
        return {
          id: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2)}`,
          file,
          kind: isImage ? 'image' : 'file',
          previewUrl: isImage ? URL.createObjectURL(file) : undefined,
          path: null,
          uploading: !tooLarge,
          error: tooLarge ? MAX_ATTACHMENT_MESSAGE : null,
        }
      })
      setAttachments((current) => [...current, ...next])
      for (const attachment of next) {
        if (attachment.error) continue // too large — nothing to upload
        // Images land in the session's home (feed/upload) — a reference a
        // message points at, not meant to show up as an untracked file in
        // `git status`. Anything else goes into the working tree instead,
        // through the same endpoint the terminal's own upload button uses:
        // a spec, a CSV or a config file dropped here is meant to become
        // part of the project, not just be glanced at once.
        const upload =
          attachment.kind === 'image'
            ? api.uploadFeedImage(projectId, attachment.file, session)
            : uploadSessionFile(projectId, attachment.file, session)
        upload
          .then((res) =>
            setAttachments((current) =>
              current.map((a) =>
                a.id === attachment.id ? { ...a, uploading: false, path: res.path } : a,
              ),
            ),
          )
          .catch((err) =>
            setAttachments((current) =>
              current.map((a) =>
                a.id === attachment.id
                  ? {
                      ...a,
                      uploading: false,
                      error: err instanceof Error ? err.message : String(err),
                    }
                  : a,
              ),
            ),
          )
      }
    },
    [projectId, session],
  )

  const removeAttachment = useCallback(
    (id: string) => {
      setAttachments((current) => {
        const found = current.find((a) => a.id === id)
        if (found) revokeAttachments([found])
        return current.filter((a) => a.id !== id)
      })
    },
    [revokeAttachments],
  )

  useEffect(() => {
    if (!running) return
    disposedRef.current = false
    setEvents([])
    setPrompt(null)
    setCanInterrupt(false)
    setStopping(false)
    setStopLanded(false)
    resetPaneMotion()
    setAttachments((current) => {
      revokeAttachments(current)
      return []
    })
    pinnedRef.current = true

    let pollTimer: number | undefined
    let quietTimer: number | undefined
    let polling = false
    // Moves on whenever polling starts or stops. A poll still in flight from
    // an earlier round, which can outlive a stop and the start after it, sees
    // that it is no longer wanted and neither applies its answer nor goes on
    // polling beside the round that replaced it.
    let pollRound = 0
    let cursor = ''

    /**
     * Stands in while the socket is down for more than a moment — a proxy
     * that strips upgrades, or a flaky mobile connection. Slower, but the
     * feed still works rather than sitting empty. The socket keeps trying
     * meanwhile, and the polling stops as soon as it is back.
     */
    const startPolling = () => {
      if (polling) return
      polling = true
      const round = ++pollRound
      setJustWentQuiet(true)
      window.clearTimeout(quietTimer)
      quietTimer = window.setTimeout(() => setJustWentQuiet(false), 4000)
      const tick = async () => {
        if (disposedRef.current || round !== pollRound) return
        try {
          const page = await api.feed(projectId, session, cursor || undefined)
          // The socket came back while this was in flight, and what it said
          // is newer than this.
          if (round !== pollRound) return
          cursor = page.cursor
          setAvailable(page.available)
          setCanInterrupt(page.can_interrupt === true)
          setActivity(page.activity)
          setPrompt(page.prompt)
          setEvents((current) => merge(current, page.events))
          setError(null)
        } catch (err) {
          if (round !== pollRound) return
          setError(err instanceof Error ? err.message : String(err))
        }
        pollTimer = window.setTimeout(tick, 3000)
      }
      void tick()
    }

    const stopPolling = () => {
      polling = false
      pollRound += 1
      window.clearTimeout(pollTimer)
    }

    const stopSocket = keepFeedSocket(() => feedUrl(projectId, session), {
      onOpen: () => {
        stopPolling()
        setLive(true)
        setError(null)
      },
      onMessage: (msg) => {
        if (msg.type === 'page') {
          setAvailable((msg.available as boolean | undefined) ?? true)
          setCanInterrupt(msg.can_interrupt === true)
          // The terminal as this connection found it: not a change.
          resetPaneMotion()
          setEvents((msg.events as FeedEvent[] | undefined) ?? [])
          // So polling, if the socket drops again, carries on from here.
          if (typeof msg.cursor === 'string') cursor = msg.cursor
        } else if (msg.type === 'events') {
          setEvents((current) => merge(current, (msg.events as FeedEvent[] | undefined) ?? []))
        } else if (msg.type === 'prompt') {
          setPrompt((msg.prompt as Prompt | null | undefined) ?? null)
          if (typeof msg.activity === 'string') setActivity(msg.activity)
          // A server that judged the same screen afresh (working turning idle
          // as it stays still) says the screen did not move. Older servers
          // sent a frame only when it had, and do not say.
          if (msg.pane_changed !== false) notePaneChange()
        } else if (msg.type === 'error') {
          setError(String(msg.message))
        }
      },
      onDown: (failures) => {
        setLive(false)
        // One drop is usually a blip the next try fixes. After a few in a
        // row, polling is better than a screen that is quietly out of date.
        if (failures >= 3) startPolling()
      },
      onRefused: (code) => {
        setLive(false)
        if (code === 4409) setAvailable(false)
      },
      // As the feed always has: with no socket to be had at all, poll at once.
      onUnavailable: startPolling,
    })

    return () => {
      disposedRef.current = true
      stopSocket()
      stopPolling()
      window.clearTimeout(quietTimer)
      resetPaneMotion()
    }
  }, [projectId, session, running, revokeAttachments, resetPaneMotion, notePaneChange])

  useEffect(() => {
    if (pinnedRef.current) bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [events, prompt])

  const onScroll = () => {
    const el = scrollerRef.current
    if (!el) return
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
  }

  // Grows with what's typed rather than scrolling internally at one line —
  // resetting to 'auto' first is what lets it shrink back down again, since
  // scrollHeight only ever reports a height at least as tall as the current one.
  useEffect(() => {
    const el = messageRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [message])

  const send = useCallback(
    async (text: string, withAttachments: Attachment[] = [], label?: string): Promise<boolean> => {
      const paths = withAttachments.filter((a) => a.path).map((a) => a.path as string)
      if (!text.trim() && paths.length === 0) return false
      // A path per line ahead of the message, same as pasting one in by hand —
      // the harness reads it with its own Read tool, no special syntax needed.
      const body = [...paths, text.trim()].filter(Boolean).join('\n')
      setSending(true)
      setError(null)
      try {
        await api.answerFeed(projectId, body, session, label)
        if (withAttachments.length) {
          revokeAttachments(withAttachments)
          setAttachments([])
        }
        // The stream will report the result; clearing the prompt immediately
        // stops a tapped button sitting there looking unresponsive.
        setPrompt(null)
        // Whatever this sets going is new work, which Stop is for.
        setStopLanded(false)
        return true
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        return false
      } finally {
        setSending(false)
      }
    },
    [projectId, session, revokeAttachments],
  )

  // Sending what was typed is what clears the draft. Tapping an option does
  // not, so a message started before a question appeared is still there once
  // the question has been answered.
  //
  // The stored copy goes as the send starts, not once it lands. A phone can
  // put the app away after the message has reached the agent but before the
  // answer is back, and a draft still there when it reopened would look
  // unsent and be sent twice. It is put back if the send fails.
  const sendMessage = useCallback(async () => {
    const key = draftKey
    const text = message
    writeDraft(projectId, session, '')
    if (await send(text, attachments)) {
      setDraft((current) => (current.key === key ? { key, text: '' } : current))
    } else {
      writeDraft(projectId, session, text)
    }
  }, [send, message, attachments, draftKey, projectId, session])

  // Esc in the terminal, pressed from here. The server decides whether it is
  // safe to send — not while a question is showing, not to an agent that has
  // already stopped, not twice in a row — so this only has to keep one tap
  // from becoming two requests, and say "Stopping…" until it shows.
  const stop = useCallback(async () => {
    const now = Date.now()
    if (now - stopTappedAtRef.current < STOP_TAP_GUARD_MS) return
    stopTappedAtRef.current = now
    setStopping(true)
    setError(null)
    try {
      const result = await api.interruptFeed(projectId, session)
      if (result?.stopped) {
        setStopping(false)
        setStopLanded(true)
        resetPaneMotion()
      }
    } catch (err) {
      setStopping(false)
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [projectId, session, resetPaneMotion])

  // Once the activity changes, whatever it changes to, the work the button
  // was for is over, and whatever comes next is judged afresh.
  useEffect(() => {
    setStopping(false)
    setStopLanded(false)
  }, [activity])

  useEffect(() => {
    if (!stopping) return
    const timer = window.setTimeout(() => setStopping(false), STOP_PENDING_MAX_MS)
    return () => window.clearTimeout(timer)
  }, [stopping])

  useEffect(() => {
    if (!stopLanded) return
    const timer = window.setTimeout(() => setStopLanded(false), STOP_LANDED_MAX_MS)
    return () => window.clearTimeout(timer)
  }, [stopLanded])

  // Only someone who could type here, and only while the agent is working on
  // something: a question on screen takes Esc as its answer ("No"), so Stop
  // goes the moment one appears. On the live feed, working means the terminal
  // is changing now, which is also what the server checks before it sends.
  const showStop =
    !readOnly &&
    running &&
    canInterrupt &&
    !prompt &&
    activity === 'working' &&
    !stopLanded &&
    (!live || paneMoving)

  // Whatever hid the button also ends a "Stopping…" that was never confirmed,
  // so the next time it shows it can be pressed.
  useEffect(() => {
    if (!showStop) setStopping(false)
  }, [showStop])

  // An edit awaiting approval: show its diff with the question, so the answer
  // is made on the change rather than on a file name. Only when the question
  // is about that edit (see `diffForQuestion`): under any other question the
  // newest diff is an unrelated one, already applied.
  // Not under a list picked by highlight (folder trust and the like): those
  // are never about an edit.
  const pendingDiff =
    prompt && !prompt.context ? diffForQuestion(prompt.question, events) : undefined

  // The answers to each question card, which arrive on a later result.
  const answers = useMemo(() => answersByCall(events), [events])

  // Sidechain runs are paired with the Task call that spawned them, then a
  // stamp is inserted before a real time gap, then a run of plain tool
  // calls folds into one line — each pass builds on the last, so order
  // matters: pairing needs the raw event list, dividers need to skip over
  // a thread rather than splitting it, and grouping must not fold a row
  // that a divider or a thread already claimed.
  const rows = useMemo(
    () => groupToolBursts(insertTimeDividers(attachSidechainThreads(events))),
    [events],
  )

  // The most recent TodoWrite call's own checklist — a sub-agent's is
  // excluded on purpose, since its scratch list is not "the plan" for the
  // session as a whole.
  const latestTodos = useMemo(
    () =>
      [...events]
        .reverse()
        .find((e) => e.kind === 'tool' && e.tool === 'TodoWrite' && !e.sidechain && e.todos?.length)
        ?.todos ?? null,
    [events],
  )

  // What you last asked for, pinned above the scroll so it survives being
  // buried under everything the agent did in response — the terminal has no
  // equivalent (there's nothing to pin above a real PTY), which is exactly
  // why this exists here instead. Harness notes, compactions and commands
  // that only change a setting never take it over (see `lastAsked`).
  const lastUserMessage = useMemo(() => lastAsked(events), [events])
  const scrollToEvent = useCallback((id: string) => {
    document.getElementById(`feed-event-${id}`)?.scrollIntoView({ block: 'start' })
  }, [])

  return (
    <div className="feed">
      <div className="feed-scroll" ref={scrollerRef} onScroll={onScroll}>
        {(latestTodos || lastUserMessage) && (
          <div className="feed-pinned">
            {latestTodos && <TodoChecklist todos={latestTodos} />}
            {lastUserMessage && (
              <button
                type="button"
                className="feed-pinned-ask"
                title="Jump to this message"
                onClick={() => scrollToEvent(lastUserMessage.id)}
              >
                <span className="feed-pinned-label">Last asked</span>
                <span className="feed-pinned-text">{lastUserMessage.text}</span>
              </button>
            )}
          </div>
        )}
        {!running ? (
          <div className="empty">
            <h3>Project is not running</h3>
            Start it to see what the agent is doing.
          </div>
        ) : !available ? (
          <div className="empty">
            <h3>Nothing yet</h3>
            The agent has not written anything to this session.
          </div>
        ) : events.length === 0 ? (
          <div className="empty">Waiting for the first message…</div>
        ) : (
          rows.map((row) =>
            row.kind === 'divider' ? (
              <div className="feed-time-divider" key={row.key}>
                {row.label}
              </div>
            ) : row.kind === 'tool-group' ? (
              <ToolGroup key={row.key} events={row.events} agent={agent} />
            ) : row.thread ? (
              <div key={row.event.id} id={`feed-event-${row.event.id}`}>
                <SubagentThread taskEvent={row.event} thread={row.thread} agent={agent} />
              </div>
            ) : (
              <div key={row.event.id} id={`feed-event-${row.event.id}`}>
                <FeedRow event={row.event} agent={agent} answered={answers.get(row.event.id)} />
              </div>
            ),
          )
        )}
        <div ref={bottomRef} />
      </div>

      {error && <div className="feed-error">{error}</div>}

      {prompt && (
        <div className="feed-prompt">
          {pendingDiff && (
            <Diff
              lines={pendingDiff.diff ?? []}
              added={pendingDiff.added}
              removed={pendingDiff.removed}
              truncated={pendingDiff.truncated}
              path={pendingDiff.text}
              startOpen
            />
          )}
          <div className="feed-question">{prompt.question}</div>
          {prompt.context && (
            // The rest of what the screen says: for folder trust, what the
            // folder pre-approves and that yes trusts the whole repository.
            <pre className="feed-prompt-context">{prompt.context}</pre>
          )}
          {prompt.terminal_only && (
            // Picked with the arrow keys; anything sent from here would land
            // with an Enter on whatever is highlighted, so it is refused.
            <div className="muted">Answer this one in the terminal, with the arrow keys.</div>
          )}
          <div className="feed-options">
            {prompt.options.map((option) => (
              <button
                key={option.key}
                className={option.key === '1' ? 'primary' : ''}
                disabled={sending}
                title={
                  readOnly
                    ? "This session belongs to someone else — only they can answer"
                    : undefined
                }
                onClick={() =>
                  readOnly ? onRefusedInput?.() : void send(option.key, [], option.label)
                }
              >
                <span className="feed-option-key">{option.key}</span>
                {option.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <form
        className="feed-compose"
        onSubmit={(e) => {
          e.preventDefault()
          if (readOnly) onRefusedInput?.()
          else void sendMessage()
        }}
        onDragOver={(e) => {
          if (!readOnly) e.preventDefault()
        }}
        onDrop={(e) => {
          if (readOnly) {
            onRefusedInput?.()
            return
          }
          if (e.dataTransfer.files.length) {
            e.preventDefault()
            addFiles(e.dataTransfer.files)
          }
        }}
      >
        {attachments.length > 0 && (
          <div className="feed-attachments">
            {attachments.map((a) => (
              <div
                key={a.id}
                className={`feed-attachment${a.kind === 'file' ? ' file' : ''}${a.error ? ' error' : ''}`}
              >
                {a.kind === 'image' ? (
                  <img src={a.previewUrl} alt="" />
                ) : (
                  <span className="feed-attachment-file" title={a.file.name}>
                    {a.file.name}
                  </span>
                )}
                {(a.uploading || a.error) && (
                  <div className="feed-attachment-status" title={a.error ?? undefined}>
                    {a.uploading ? (
                      <span className="feed-attachment-spinner" aria-hidden="true" />
                    ) : (
                      <span>!</span>
                    )}
                  </div>
                )}
                <button
                  type="button"
                  className="feed-attachment-remove"
                  onClick={() => removeAttachment(a.id)}
                  aria-label={a.kind === 'image' ? 'Remove image' : 'Remove file'}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="feed-compose-row">
          <input
            ref={fileInputRef}
            className="feed-file-input"
            type="file"
            multiple
            tabIndex={-1}
            onChange={(e) => {
              if (e.target.files?.length) addFiles(e.target.files)
              e.target.value = ''
            }}
          />
          <button
            type="button"
            className="feed-attach"
            title={
              readOnly
                ? "This session belongs to someone else — only they can answer"
                : prompt
                  ? 'Answer the question above first'
                  : 'Attach a file'
            }
            aria-label="Attach a file"
            disabled={!running || !!prompt}
            onClick={() => (readOnly ? onRefusedInput?.() : fileInputRef.current?.click())}
          >
            +
          </button>
          <textarea
            ref={messageRef}
            className="feed-message"
            rows={1}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              // Shift+Enter is left alone entirely — a plain textarea already
              // inserts the newline on its own, nothing to intervene in here.
              if (e.key !== 'Enter' || e.shiftKey) return
              e.preventDefault()
              if (readOnly) {
                onRefusedInput?.()
                return
              }
              if (!running || sending || prompt || attachments.some((a) => a.uploading)) return
              if (!message.trim() && attachments.length === 0) return
              void sendMessage()
            }}
            onPaste={(e) => {
              if (readOnly) return
              const files = Array.from(e.clipboardData.files).filter((f) =>
                f.type.startsWith('image/'),
              )
              if (files.length) addFiles(files)
            }}
            placeholder={
              readOnly
                ? 'Read-only — this session is someone else\u2019s'
                : prompt?.terminal_only
                  ? 'Waiting on an answer in the terminal'
                  : prompt
                    ? 'Tap a choice above to answer'
                    : activity === 'working'
                      ? `${agent} is working…`
                      : 'Send a message'
            }
            readOnly={readOnly}
            onClick={() => readOnly && onRefusedInput?.()}
            disabled={!running || sending || !!prompt}
          />
          {showStop && (
            // Before Send, not after: when it goes, the message box grows
            // into its place and Send stays put, so a late second tap lands
            // on the box rather than sending whatever is typed in it.
            <button
              type="button"
              className="danger"
              title="Stop what it is doing, as Esc in the terminal would"
              disabled={stopping}
              onClick={() => void stop()}
            >
              {stopping ? 'Stopping…' : 'Stop'}
            </button>
          )}
          <button
            className="primary"
            type="submit"
            disabled={
              !running ||
              sending ||
              !!prompt ||
              attachments.some((a) => a.uploading) ||
              (!readOnly && !message.trim() && attachments.length === 0)
            }
          >
            Send
          </button>
          <span className="feed-live-wrap" role="status" aria-live="polite">
            <span
              className={`feed-live${live ? ' on' : ''}`}
              aria-hidden="true"
              title={live ? 'Streaming live' : 'Polling — the live connection is unavailable'}
            />
            <span className="sr-only">
              {live ? 'Live' : 'Not live — checking for updates every few seconds'}
            </span>
            {justWentQuiet && (
              <span className="feed-live-notice" aria-hidden="true">
                Live updates unavailable
              </span>
            )}
          </span>
        </div>
      </form>
    </div>
  )
}

/**
 * A change, sized for a phone.
 *
 * Collapsed to a one-line summary by default: most edits scroll past and only
 * the one you are being asked to approve needs reading. Horizontal scrolling
 * rather than wrapping, because wrapped code stops being scannable.
 */
function Diff({
  lines,
  added,
  removed,
  truncated,
  path,
  startOpen = false,
}: {
  lines: DiffLine[]
  added: number
  removed: number
  truncated: boolean
  path: string
  startOpen?: boolean
}) {
  const [open, setOpen] = useState(startOpen)

  return (
    <div className="diff">
      <button
        className={`diff-head${open ? ' open' : ''}`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="disclose" aria-hidden="true" />
        <span className="diff-path" title={path}>
          {shortPath(path)}
        </span>
        {added > 0 && <span className="diff-added">+{added}</span>}
        {removed > 0 && <span className="diff-removed">−{removed}</span>}
      </button>
      {open && (
        <div className="diff-body">
          {lines.map((line, index) => (
            <div key={index} className={`diff-line diff-${signClass(line.sign)}`}>
              <span className="diff-sign">{line.sign === '@' ? '' : line.sign}</span>
              {line.text}
            </div>
          ))}
          {truncated && (
            <div className="diff-line diff-meta">
              … the rest is not shown; the counts above are for the whole change
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Keep the end of a path, which is the part that identifies the file.
 *
 * Truncating in JS rather than with `direction: rtl`, which flips the leading
 * slash to the end and renders "/api/routes.py" as "api/routes.py/".
 */
function shortPath(path: string, max = 34): string {
  return path.length <= max ? path : '…' + path.slice(-(max - 1))
}

function signClass(sign: string): string {
  if (sign === '+') return 'add'
  if (sign === '-') return 'del'
  if (sign === '@') return 'hunk'
  return 'ctx'
}

/**
 * Reasoning, collapsed to one line until asked for.
 *
 * Expanding in place rather than behind a global toggle: reasoning is usually
 * long enough to bury the conversation on a phone, but occasionally the exact
 * thing you opened the app to read.
 */
function Thinking({ text, dim }: { text: string; dim: string }) {
  const [open, setOpen] = useState(false)
  const firstLine = text.split('\n').find((l) => l.trim()) ?? text

  return (
    <button
      className={`feed-row feed-thinking${dim}${open ? ' open' : ''}`}
      onClick={() => setOpen((v) => !v)}
      title={open ? 'Hide reasoning' : 'Show reasoning'}
    >
      <span className="disclose" aria-hidden="true" />
      <span className="feed-body">{open ? text : firstLine}</span>
    </button>
  )
}

/**
 * A screenshot the agent took, most often while checking a UI change in the
 * browser MCP server it has been given.
 *
 * Shown at a glance, thumbnail-sized, with a click to see it full size — the
 * same disclose pattern as a diff or a thinking block, and no different from
 * viewing an image anywhere else: nothing here reaches into the browser.
 */
function Screenshot({
  mediaType,
  data,
  dim,
}: {
  mediaType: string
  data: string
  dim: string
}) {
  const [open, setOpen] = useState(false)
  const src = `data:${mediaType};base64,${data}`

  return (
    <button
      className={`feed-row feed-screenshot${dim}${open ? ' open' : ''}`}
      onClick={() => setOpen((v) => !v)}
      title={open ? 'Shrink screenshot' : 'View full size'}
    >
      <span className="disclose" aria-hidden="true" />
      <img className="feed-screenshot-img" src={src} alt="Screenshot from the agent's browser" />
    </button>
  )
}

/** Non-blank lines a collapsed plan shows: enough to see its shape. */
const PLAN_PREVIEW_LINES = 10

/**
 * A plan the agent asks to have approved, readable before it is approved.
 *
 * Collapsed to its first lines, because a plan runs to pages and this is a
 * phone screen, and expanded in place like a diff. Copy takes the whole plan
 * as the markdown it was written in. Read-only: it is approved or not with
 * the question's own buttons, exactly as before.
 */
function PlanCard({ plan, dim }: { plan: string; dim: string }) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const preview = useMemo(() => planPreview(plan, PLAN_PREVIEW_LINES), [plan])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 2000)
    return () => window.clearTimeout(timer)
  }, [copied])

  return (
    <div className={`feed-row feed-plan${dim}`}>
      <div className="feed-plan-head">
        <span className="feed-plan-label">Plan</span>
        <button
          type="button"
          className="feed-plan-copy"
          onClick={() => void copyText(plan).then(setCopied)}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <div className="feed-plan-body">
        <Markdown text={open || !preview.more ? plan : preview.text} />
      </div>
      {preview.more && (
        <button
          type="button"
          className={`feed-plan-toggle${open ? ' open' : ''}`}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="disclose" aria-hidden="true" />
          {open ? 'Collapse plan' : 'Expand plan'}
        </button>
      )}
    </div>
  )
}

/**
 * Questions the agent asked with options to pick from, each option with the
 * description the terminal shows under it; the prompt's own buttons carry
 * only a shortened label. Read-only: answering stays on those buttons. Once
 * the answers arrive the picked options are marked and the answer is shown
 * as given, which also covers one typed instead of picked.
 */
function QuestionCard({
  questions,
  answered,
  dim,
}: {
  questions: FeedQuestion[]
  answered?: FeedQuestion[]
  dim: string
}) {
  return (
    <div className={`feed-row feed-ask${dim}`}>
      {questions.map((q, index) => {
        const answer = answered?.find((a) => a.question === q.question)?.answer ?? null
        const header = [q.header, q.multi_select ? 'pick any' : ''].filter(Boolean).join(' · ')
        return (
          <div key={index} className="feed-ask-question">
            {header && <div className="feed-ask-header">{header}</div>}
            <div className="feed-ask-text">{q.question}</div>
            <ol className="feed-ask-options">
              {q.options.map((option, i) => {
                const chosen = isChosen(option.label, answer, q.multi_select)
                return (
                  <li key={i} className={`feed-ask-option${chosen ? ' chosen' : ''}`}>
                    <span className="feed-ask-option-label">
                      {chosen && <span className="sr-only">Picked: </span>}
                      {option.label}
                    </span>
                    {option.description && (
                      <span className="feed-ask-option-description">{option.description}</span>
                    )}
                  </li>
                )
              })}
            </ol>
            {answer !== null && (
              <div className="feed-ask-answer">
                <span className="feed-ask-answer-label">Answer</span>
                {answer}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

const TODO_STATUS_GLYPH: Record<TodoItem['status'], string> = {
  completed: '✓',
  in_progress: '◐',
  pending: '○',
}

/**
 * The current plan, pinned above the scroll — collapsed to a progress count
 * and whatever's active, same disclosure pattern as `Diff`/`Thinking`. A
 * sub-agent's own TodoWrite calls never reach this component (see
 * `latestTodos` in `Feed`), so what's shown here is always the main
 * conversation's plan, not one narrower slice of it.
 */
function TodoChecklist({ todos }: { todos: TodoItem[] }) {
  const [open, setOpen] = useState(false)
  const done = todos.filter((t) => t.status === 'completed').length
  const current = todos.find((t) => t.status === 'in_progress') ?? todos.find((t) => t.status === 'pending')

  return (
    <div className="feed-todos">
      <button
        type="button"
        className={`feed-todos-head${open ? ' open' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title={open ? 'Hide the plan' : 'Show the plan'}
      >
        <span className="disclose" aria-hidden="true" />
        <span className="feed-todos-progress">
          {done}/{todos.length}
        </span>
        {!open && current && <span className="feed-todos-current">{current.content}</span>}
      </button>
      {open && (
        <div className="feed-todos-list">
          {todos.map((todo, index) => (
            <div
              key={index}
              className={`feed-todo-item${
                todo.status === 'completed' ? ' done' : todo.status === 'in_progress' ? ' active' : ''
              }`}
            >
              <span className="feed-todo-status" aria-hidden="true">
                {TODO_STATUS_GLYPH[todo.status]}
              </span>
              {todo.content}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * A run of `TOOL_BURST_MIN_SIZE`+ plain tool calls, collapsed to one line —
 * expanding it renders each original event through the ordinary `FeedRow`,
 * so nothing about how a single call looks is duplicated here.
 */
function ToolGroup({ events, agent }: { events: FeedEvent[]; agent: string }) {
  const [open, setOpen] = useState(false)
  const counts = new Map<string, number>()
  for (const event of events) {
    const name = event.tool ?? 'tool'
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const summary = [...counts.entries()]
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
    .join(', ')

  return (
    <div className="feed-tool-group">
      <button
        type="button"
        className={`feed-tool-group-head${open ? ' open' : ''}`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="disclose" aria-hidden="true" />
        <span className="feed-tool-icon">⏺</span>
        <span className="feed-tool-name">{events.length} tool calls</span>
        <span className="feed-tool-arg">{summary}</span>
      </button>
      {open && (
        <div className="feed-tool-group-body">
          {events.map((event) => (
            <FeedRow key={event.id} event={event} agent={agent} />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * A `Task` call and the sub-agent run it spawned, collapsed by default —
 * exactly the kind of thing that should stay out of the way until asked
 * for, same as today's dimmed-not-hidden treatment of sidechain traffic.
 * The thread's own events get the same time-divider and tool-burst
 * treatment the top level gets, recursively, so a busy sub-agent reads as
 * easily as the main conversation does.
 */
function SubagentThread({
  taskEvent,
  thread,
  agent,
}: {
  taskEvent: FeedEvent
  thread: FeedEvent[]
  agent: string
}) {
  const [open, setOpen] = useState(false)
  const threadRows = useMemo(
    () => groupToolBursts(insertTimeDividers(thread.map((event) => ({ kind: 'event' as const, event })))),
    [thread],
  )

  return (
    <div className="feed-subagent">
      <button
        type="button"
        className={`feed-subagent-head${open ? ' open' : ''}`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="disclose" aria-hidden="true" />
        <ToolLine tool={taskEvent.tool} text={taskEvent.text} />
        <span className="feed-subagent-count">
          {thread.length} step{thread.length === 1 ? '' : 's'}
        </span>
      </button>
      {open && (
        <div className="feed-subagent-body">
          {threadRows.map((row) =>
            row.kind === 'divider' ? (
              <div className="feed-time-divider" key={row.key}>
                {row.label}
              </div>
            ) : row.kind === 'tool-group' ? (
              <ToolGroup key={row.key} events={row.events} agent={agent} />
            ) : (
              <FeedRow
                key={row.event.id}
                event={row.event}
                suppressSidechainDim
                agent={agent}
              />
            ),
          )}
        </div>
      )}
    </div>
  )
}

/** The icon+name+arg content of one tool-call row, shared by `FeedRow`'s own
 *  plain tool rows, a collapsed `SubagentThread`'s header (the Task call
 *  that spawned it), and — via the same classes — `ToolGroup`'s summary. */
function ToolLine({ tool, text }: { tool: string | null; text: string }) {
  return (
    <>
      <span className="feed-tool-icon">{TOOL_ICON[tool ?? ''] ?? '⏺'}</span>
      <span className="feed-tool-name">{tool}</span>
      {text && <span className="feed-tool-arg">{text}</span>}
    </>
  )
}

export function FeedRow({
  event,
  suppressSidechainDim = false,
  agent = 'Claude',
  answered,
}: {
  event: FeedEvent
  /** True only from inside a `SubagentThread` — its own wrapper already
   *  says "this is sub-agent content," so dimming every row inside it too
   *  is redundant. A row shown flat (no thread could be attached to it)
   *  keeps the dim, since it's the only signal it has. */
  suppressSidechainDim?: boolean
  /** Who the agent's own rows are from. See `Feed`'s prop of the same name. */
  agent?: string
  /** For a question card: the same questions with their answers, once given. */
  answered?: FeedQuestion[]
}) {
  const dim = event.sidechain && !suppressSidechainDim ? ' sidechain' : ''

  if (event.kind === 'command') {
    // Typed at the harness's own prompt rather than asked of the agent: a
    // small chip, not a "You" message.
    return (
      <div className={`feed-row feed-command${dim}`}>
        <span className="feed-command-chip" title="Run at the agent's own prompt">
          {event.text}
        </span>
      </div>
    )
  }

  if (event.kind === 'compaction') {
    // Above this line the agent has only a summary to go on, which is worth
    // knowing when it seems to have forgotten something.
    return <div className={`feed-compaction${dim}`}>{event.text}</div>
  }

  if (event.kind === 'system') {
    return <div className={`feed-row feed-note${dim}`}>{event.text}</div>
  }

  if (event.kind === 'tool') {
    if (event.plan) {
      return <PlanCard plan={event.plan} dim={dim} />
    }
    if (event.questions?.length) {
      return <QuestionCard questions={event.questions} answered={answered} dim={dim} />
    }
    if (event.diff?.length) {
      return (
        <div className={`feed-row${dim}`}>
          <Diff
            lines={event.diff}
            added={event.added}
            removed={event.removed}
            truncated={event.truncated}
            path={event.text}
          />
        </div>
      )
    }
    return (
      <div className={`feed-row feed-tool${dim}`}>
        <ToolLine tool={event.tool} text={event.text} />
      </div>
    )
  }

  if (event.kind === 'result') {
    if (event.image_data) {
      return (
        <Screenshot
          mediaType={event.image_media_type ?? 'image/png'}
          data={event.image_data}
          dim={dim}
        />
      )
    }
    // Successful results are noise on a small screen; failures never are.
    if (event.ok) return null
    return (
      <div className={`feed-row feed-result${dim}`}>
        <span className="feed-tool-icon">✕</span>
        <span className="feed-tool-arg">{event.text}</span>
      </div>
    )
  }

  if (event.kind === 'thinking') {
    return <Thinking text={event.text} dim={dim} />
  }

  // Your own typed message is shown exactly as typed — it is input, not a
  // reply, and re-interpreting a stray `*` or `_` in it as formatting would
  // make it look different from what was actually sent. The agent's side is
  // real markdown and reads far better rendered as such.
  const isUser = event.kind === 'user'
  return (
    <div className={`feed-row feed-${event.kind}${dim}`}>
      <div className="feed-who">{isUser ? 'You' : agent}</div>
      <div className="feed-body">{isUser ? event.text : <Markdown text={event.text} />}</div>
    </div>
  )
}
