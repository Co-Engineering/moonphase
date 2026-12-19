import { useEffect, useMemo, useRef, useState } from 'react'
import type { McpHealth, McpOAuthConnectionInfo } from '../lib/api'

/**
 * Claude Code configuration, without writing JSON.
 *
 * The old screen was three textareas and a promise that you knew the schema.
 * That is fine if you have it memorised and hostile if you do not: nothing
 * tells you that permission rules are `Tool(pattern)` strings, that an MCP
 * server is keyed by name inside `mcpServers`, or that a stdio server takes
 * `command` and `args` while an HTTP one takes `url`. You found out by pasting
 * something, restarting a harness, and watching it not work.
 *
 * These editors know the shape. Two properties make them safe to use on a file
 * you already care about:
 *
 * 1. **Unknown keys survive.** The parsed document is kept whole and the form
 *    writes back into it, so `hooks`, `statusLine`, or anything Anthropic ships
 *    next month is preserved even though nothing here can edit it. An editor
 *    that silently drops what it does not understand is worse than a textarea.
 * 2. **The JSON is still there.** Every editor has a raw tab showing the exact
 *    file. Structure is a convenience, not a cage — and it is the honest way to
 *    show what the form is actually doing.
 */

export type Doc = Record<string, unknown>

export function parseDoc(text: string | null): Doc {
  if (!text || !text.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Doc)
      : {}
  } catch {
    return {}
  }
}

/** Empty objects and empty strings are noise in a config file, so drop them. */
export function serializeDoc(doc: Doc): string | null {
  const clean: Doc = {}
  for (const [key, value] of Object.entries(doc)) {
    if (value === null || value === undefined || value === '') continue
    if (Array.isArray(value) && value.length === 0) continue
    if (
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value as Doc).length === 0
    )
      continue
    clean[key] = value
  }
  return Object.keys(clean).length === 0 ? null : JSON.stringify(clean, null, 2)
}

// --- permission rules --------------------------------------------------------

/**
 * The tools a rule can name. Not exhaustive on purpose — the field is a
 * combobox, so anything Claude Code adds can still be typed in, and these are
 * only the ones worth not having to remember.
 */
const TOOLS = [
  'Bash',
  'Read',
  'Edit',
  'Write',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'Task',
  'NotebookEdit',
]

const DECISIONS = ['allow', 'ask', 'deny'] as const
type Decision = (typeof DECISIONS)[number]

export interface Rule {
  decision: Decision
  tool: string
  /** The part in parentheses. Empty means the rule covers the whole tool. */
  pattern: string
}

export function parseRule(raw: string): { tool: string; pattern: string } {
  const match = /^([^(]+)\((.*)\)$/s.exec(raw.trim())
  if (match) return { tool: match[1].trim(), pattern: match[2] }
  return { tool: raw.trim(), pattern: '' }
}

export function formatRule(rule: Rule): string {
  return rule.pattern.trim() ? `${rule.tool}(${rule.pattern.trim()})` : rule.tool
}

export function rulesFrom(doc: Doc): Rule[] {
  const permissions = (doc.permissions ?? {}) as Doc
  const rules: Rule[] = []
  for (const decision of DECISIONS) {
    const list = permissions[decision]
    if (!Array.isArray(list)) continue
    for (const raw of list) {
      if (typeof raw !== 'string') continue
      rules.push({ decision, ...parseRule(raw) })
    }
  }
  return rules
}

/** Write rules back without disturbing the other permission keys. */
export function rulesInto(doc: Doc, rules: Rule[]): Doc {
  const permissions = { ...((doc.permissions ?? {}) as Doc) }
  for (const decision of DECISIONS) {
    const list = rules
      .filter((rule) => rule.decision === decision && rule.tool.trim())
      .map(formatRule)
    if (list.length > 0) permissions[decision] = list
    else delete permissions[decision]
  }
  const next = { ...doc }
  if (Object.keys(permissions).length > 0) next.permissions = permissions
  else delete next.permissions
  return next
}

// --- settings.json -----------------------------------------------------------

// "Not set" and "Ask each time" are different choices. The same form edits
// someone's own settings, a project's and a session's, and a session runs in
// the strictest mode any of them sets. Leaving the key out has no say in
// that, so a project could not make its sessions ask over someone's own
// bypass; writing `default` does.
const MODES = [
  { value: '', label: 'Not set (ask each time, unless another scope chooses)' },
  { value: 'default', label: 'Ask each time' },
  { value: 'acceptEdits', label: 'Accept file edits automatically' },
  { value: 'plan', label: 'Plan mode — read only until you approve' },
  { value: 'bypassPermissions', label: 'Bypass all permission prompts' },
]

interface SettingsProps {
  value: string | null
  onChange: (next: string | null) => void
}

export function SettingsEditor({ value, onChange }: SettingsProps) {
  const [raw, setRaw] = useState(false)
  const doc = useMemo(() => parseDoc(value), [value])
  // The rows as shown, kept here rather than re-read from the document on
  // every keystroke: a row with no tool yet cannot be written to it (so a new
  // rule vanished as it was added), and the document groups rules by
  // decision (so a row could jump away mid-typing).
  const [rules, setRules] = useState<Rule[]>(() => rulesFrom(doc))
  const written = useRef(value)
  useEffect(() => {
    if (value !== written.current) {
      written.current = value
      setRules(rulesFrom(parseDoc(value)))
    }
  }, [value])
  const permissions = (doc.permissions ?? {}) as Doc
  const mode = typeof permissions.defaultMode === 'string' ? permissions.defaultMode : ''
  const usageLimit =
    doc.autoContinueAtUsageLimit === true
      ? 'on'
      : doc.autoContinueAtUsageLimit === false
        ? 'off'
        : ''

  const update = (next: Doc) => {
    const serialized = serializeDoc(next)
    written.current = serialized
    onChange(serialized)
  }
  const setPermission = (key: string, next: unknown) => {
    const merged = { ...permissions }
    if (next === '' || next === null || next === undefined) delete merged[key]
    else merged[key] = next
    const outer = { ...doc }
    if (Object.keys(merged).length > 0) outer.permissions = merged
    else delete outer.permissions
    update(outer)
  }

  if (raw) {
    return (
      <RawTab
        value={value}
        onChange={onChange}
        onBack={() => setRaw(false)}
        placeholder={'{\n  "permissions": {\n    "allow": ["Bash(npm run test:*)"]\n  }\n}'}
      />
    )
  }

  return (
    <div className="config-editor">
      <div className="config-head">
        <span>
          Written to <code>~/.claude/settings.json</code> in every session
        </span>
        <button className="ghost small" onClick={() => setRaw(true)}>
          Edit as JSON
        </button>
      </div>

      <label>
        <span>When Claude wants to do something</span>
        <select
          value={mode}
          onChange={(event) => setPermission('defaultMode', event.target.value)}
        >
          {MODES.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
          {/* A mode set as JSON that the list does not offer, such as
              dontAsk or auto. Shown as itself: otherwise the select would
              fall back to the first option and claim nothing was set. */}
          {!MODES.some((option) => option.value === mode) && (
            <option value={mode}>{mode}</option>
          )}
        </select>
      </label>
      <p className="muted small">
        A session runs in the strictest mode set across your own settings, its
        project’s and its own, so “Not set” takes whatever the others choose.
      </p>
      {permissions.defaultMode === 'bypassPermissions' && (
        <p className="warn-note">
          Every tool runs without asking, including commands that delete files or
          reach the network. Reasonable in a throwaway container, and this is one —
          but it is your account and your repository inside it.
        </p>
      )}

      <h4>Permission rules</h4>
      <p className="muted small">
        Exceptions to the setting above. A rule with no pattern covers the whole
        tool; a pattern narrows it — <code>npm run test:*</code> under Bash allows
        those commands and nothing else.
      </p>
      <RuleList
        rules={rules}
        onChange={(next) => {
          setRules(next)
          const serialized = serializeDoc(rulesInto(doc, next))
          written.current = serialized
          onChange(serialized)
        }}
      />

      <h4>Model</h4>
      <label>
        <span>Overrides the account default for every session</span>
        <input
          value={(doc.model as string) ?? ''}
          onChange={(event) => update({ ...doc, model: event.target.value })}
          placeholder="leave blank to use the account default"
          list="model-suggestions"
        />
        <datalist id="model-suggestions">
          <option value="claude-opus-5" />
          <option value="claude-sonnet-5" />
          <option value="claude-haiku-4-5" />
        </datalist>
      </label>

      <h4>Usage limits</h4>
      <label>
        <span>When a usage limit stops Claude</span>
        {/* Three choices rather than a checkbox. This form edits a project
            or a session without seeing the scopes around it, and a box
            without the key would show ticked over a project that turned it
            off. "Not set" says that honestly; on and off are each written
            out, so a session can turn it back on over its project. */}
        <select
          value={usageLimit}
          onChange={(event) =>
            update({
              ...doc,
              autoContinueAtUsageLimit:
                event.target.value === 'on'
                  ? true
                  : event.target.value === 'off'
                    ? false
                    : undefined,
            })
          }
        >
          <option value="">Not set (wait and carry on, unless another scope says otherwise)</option>
          <option value="on">Wait for the limit to reset, then carry on</option>
          <option value="off">Stop, and offer the wait as a choice</option>
        </select>
      </label>
      <p className="muted small">
        Claude Code’s own <code>autoContinueAtUsageLimit</code>, which is on unless
        something turns it off. It only applies when signed in with a Claude
        subscription. The most specific scope that sets it wins.
      </p>

      <h4>Housekeeping</h4>
      <label className="check">
        <input
          type="checkbox"
          checked={doc.includeCoAuthoredBy !== false}
          onChange={(event) =>
            update({
              ...doc,
              // Only written when turned off: the default is on, and a config
              // file should say what you changed, not restate the defaults.
              ...(event.target.checked
                ? { includeCoAuthoredBy: undefined }
                : { includeCoAuthoredBy: false }),
            })
          }
        />
        <span>Add a Co-Authored-By line to commits Claude makes</span>
      </label>
      <label>
        <span>Keep chat transcripts for (days)</span>
        <input
          type="number"
          min="1"
          value={(doc.cleanupPeriodDays as number) ?? ''}
          onChange={(event) =>
            update({
              ...doc,
              cleanupPeriodDays: event.target.value ? Number(event.target.value) : undefined,
            })
          }
          placeholder="30"
        />
      </label>

      <UnknownKeys doc={doc} known={KNOWN_SETTINGS} />
    </div>
  )
}

const KNOWN_SETTINGS = [
  'permissions',
  'model',
  'autoContinueAtUsageLimit',
  'includeCoAuthoredBy',
  'cleanupPeriodDays',
]

function RuleList({
  rules,
  onChange,
}: {
  rules: Rule[]
  onChange: (next: Rule[]) => void
}) {
  const set = (index: number, patch: Partial<Rule>) =>
    onChange(rules.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)))

  return (
    <div className="rule-list">
      {rules.map((rule, index) => (
        <div className="rule-row" key={index}>
          <select
            value={rule.decision}
            onChange={(event) => set(index, { decision: event.target.value as Decision })}
            className={`decision decision-${rule.decision}`}
          >
            <option value="allow">Allow</option>
            <option value="ask">Ask</option>
            <option value="deny">Deny</option>
          </select>
          <input
            value={rule.tool}
            onChange={(event) => set(index, { tool: event.target.value })}
            placeholder="Tool"
            list="tool-suggestions"
          />
          <input
            value={rule.pattern}
            onChange={(event) => set(index, { pattern: event.target.value })}
            placeholder="pattern (optional)"
          />
          <button
            className="ghost small"
            onClick={() => onChange(rules.filter((_, i) => i !== index))}
            aria-label="Remove rule"
          >
            ✕
          </button>
        </div>
      ))}
      <datalist id="tool-suggestions">
        {TOOLS.map((tool) => (
          <option key={tool} value={tool} />
        ))}
      </datalist>
      <button
        className="ghost small"
        onClick={() => onChange([...rules, { decision: 'allow', tool: '', pattern: '' }])}
      >
        + Add rule
      </button>
    </div>
  )
}

// --- .mcp.json ---------------------------------------------------------------

export interface McpServer {
  name: string
  transport: 'stdio' | 'http' | 'sse'
  command: string
  args: string
  url: string
  env: Record<string, string>
  headers: Record<string, string>
}

export function serversFrom(doc: Doc): McpServer[] {
  const servers = (doc.mcpServers ?? {}) as Doc
  return Object.entries(servers).map(([name, raw]) => {
    const entry = (raw ?? {}) as Doc
    const declared = typeof entry.type === 'string' ? entry.type : ''
    // The transport is usually implied rather than declared: a `url` means
    // remote, a `command` means a local process.
    const transport: McpServer['transport'] =
      declared === 'http' || declared === 'sse'
        ? declared
        : entry.url
          ? 'http'
          : 'stdio'
    return {
      name,
      transport,
      command: typeof entry.command === 'string' ? entry.command : '',
      args: Array.isArray(entry.args) ? entry.args.join(' ') : '',
      url: typeof entry.url === 'string' ? entry.url : '',
      env: (entry.env ?? {}) as Record<string, string>,
      headers: (entry.headers ?? {}) as Record<string, string>,
    }
  })
}

/**
 * Split a command line into arguments, respecting quotes.
 *
 * Naive splitting on spaces breaks the moment a path or a JSON argument
 * contains one, which is exactly the case people hit and cannot debug.
 */
export function splitArgs(line: string): string[] {
  const out: string[] = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(line)) !== null) {
    out.push(match[1] ?? match[2] ?? match[3])
  }
  return out
}

export function serversInto(doc: Doc, servers: McpServer[]): Doc {
  const existing = (doc.mcpServers ?? {}) as Doc
  const next: Doc = {}
  for (const server of servers) {
    const name = server.name.trim()
    if (!name) continue
    // Keep anything this form does not model on the server it belongs to.
    const previous = (existing[name] ?? {}) as Doc
    const entry: Doc = { ...previous }
    delete entry.command
    delete entry.args
    delete entry.url
    delete entry.type
    delete entry.headers

    if (server.transport === 'stdio') {
      entry.command = server.command.trim()
      const args = splitArgs(server.args)
      if (args.length > 0) entry.args = args
      delete entry.env
      if (Object.keys(server.env).length > 0) entry.env = server.env
    } else {
      entry.type = server.transport
      entry.url = server.url.trim()
      if (Object.keys(server.headers).length > 0) entry.headers = server.headers
    }
    next[name] = entry
  }
  const outer = { ...doc }
  if (Object.keys(next).length > 0) outer.mcpServers = next
  else delete outer.mcpServers
  return outer
}

/** Servers common enough that typing the command from memory is a waste. */
const TEMPLATES: {
  label: string
  /** What the container must already have, when a template needs anything. */
  needs?: string
  server: Omit<McpServer, 'name'> & { name: string }
}[] = [
  {
    label: 'Filesystem',
    server: {
      name: 'filesystem',
      transport: 'stdio',
      command: 'npx',
      args: '-y @modelcontextprotocol/server-filesystem /home/dev/sessions',
      url: '',
      env: {},
      headers: {},
    },
  },
  {
    label: 'Postgres',
    server: {
      name: 'postgres',
      transport: 'stdio',
      command: 'npx',
      args: '-y @modelcontextprotocol/server-postgres',
      url: '',
      env: { DATABASE_URL: '' },
      headers: {},
    },
  },
  {
    label: 'Browser',
    // Needs a browser in the container, which only one environment installs.
    needs: 'the "Debian 12 + browser tools" environment — no other one has a browser to drive',
    server: {
      name: 'browser',
      transport: 'stdio',
      command: 'npx',
      // `--browser chromium` is not optional. Without it the server uses its
      // own default, which is the *chrome channel* — a system Google Chrome
      // at /opt/google/chrome/chrome, which nothing here installs. It
      // connects happily and then fails on first use with "Chromium isn't
      // installed at the expected path", which reads like a broken
      // environment rather than a wrong flag.
      // Pinned, and the browser environment installs the browser this exact
      // version expects — see PLAYWRIGHT_MCP_VERSION in environments.py.
      // `@latest` here meant the server asked for a browser revision the image
      // had never heard of, and reported it as "not installed".
      args: '-y @playwright/mcp@0.0.79 --browser chromium --headless --isolated',
      url: '',
      // Matches where the "Browser tools" built-in environment installs
      // Chromium (see environments.py) — headless needs no DISPLAY, but it
      // does need to find the browser binary, and that path is not npx's
      // default.
      env: { PLAYWRIGHT_BROWSERS_PATH: '/opt/playwright-browsers' },
      headers: {},
    },
  },
  {
    label: 'Remote (HTTP)',
    server: {
      name: 'remote',
      transport: 'http',
      command: '',
      args: '',
      url: 'https://example.com/mcp',
      env: {},
      headers: {},
    },
  },
]

export function McpEditor({
  value,
  onChange,
  onConnect,
  onCheck,
  connections,
}: SettingsProps & {
  /**
   * Relay this server's OAuth through a running session. At session scope
   * that's this specific session; at project or org scope there is no one
   * session in hand, so the backend picks any one of the caller's own
   * running sessions in the right place to carry it.
   */
  onConnect?: (serverName: string) => void
  /**
   * Ask a running session to actually try reaching every configured
   * server (`claude mcp list`) and report what happened — the only way to
   * tell "connected" apart from "config exists and nobody has checked".
   * Same scope-resolution as onConnect. Rejects if there is nothing running
   * to check with, or the harness cannot check at all.
   */
  onCheck?: () => Promise<McpHealth[]>
  /**
   * OAuth connections already on file for this user, org-wide — the same
   * list Settings → Accounts shows, matched here by server name so a row
   * can say whether the name it declares is actually connected. Undefined
   * while still loading; a row shows nothing rather than guessing.
   */
  connections?: McpOAuthConnectionInfo[]
}) {
  const [raw, setRaw] = useState(false)
  const [health, setHealth] = useState<McpHealth[] | null>(null)
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState<string | null>(null)
  const doc = useMemo(() => parseDoc(value), [value])
  const servers = useMemo(() => serversFrom(doc), [doc])

  const update = (next: McpServer[]) => onChange(serializeDoc(serversInto(doc, next)))
  const set = (index: number, patch: Partial<McpServer>) =>
    update(servers.map((server, i) => (i === index ? { ...server, ...patch } : server)))

  const runCheck = async () => {
    if (!onCheck) return
    setChecking(true)
    setCheckError(null)
    try {
      setHealth(await onCheck())
    } catch (err) {
      setCheckError(err instanceof Error ? err.message : String(err))
    } finally {
      setChecking(false)
    }
  }

  if (raw) {
    return (
      <RawTab
        value={value}
        onChange={onChange}
        onBack={() => setRaw(false)}
        placeholder={'{\n  "mcpServers": {}\n}'}
      />
    )
  }

  return (
    <div className="config-editor">
      <div className="config-head">
        <span>
          Written to the <code>mcpServers</code> key of <code>~/.claude.json</code> in
          every session
        </span>
        <button className="ghost small" onClick={() => setRaw(true)}>
          Edit as JSON
        </button>
      </div>

      {onCheck && servers.length > 0 && (
        <div className="config-head">
          <span className="hint">
            {health
              ? `Checked ${health.filter((h) => h.ok).length} of ${health.length} reachable.`
              : "Config existing, or even a saved sign-in, doesn't mean a server actually answers."}
          </span>
          <button className="ghost small" disabled={checking} onClick={() => void runCheck()}>
            {checking ? 'Checking…' : 'Check connections'}
          </button>
        </div>
      )}
      {checkError && <div className="banner error">{checkError}</div>}

      {servers.length === 0 && (
        <p className="muted small">
          No MCP servers configured. They give Claude tools beyond the ones it ships
          with — a database it can query, a filesystem outside the repo, an internal
          API.
        </p>
      )}

      {servers.map((server, index) => {
        const trimmedName = server.name.trim()
        const connected =
          server.transport !== 'stdio' &&
          !!trimmedName &&
          connections?.some((c) => c.server_name === trimmedName)
        const checked = health?.find((h) => h.name === trimmedName)
        // A server just added has nothing worth collapsing yet — one that
        // was already configured (loaded from the saved doc) starts folded,
        // so a long list of working servers reads as a list, not a wall of
        // forms. Uncontrolled on purpose: past the first render this is the
        // browser's own toggle state, not React's.
        const incomplete =
          server.transport === 'stdio' ? !server.command.trim() : !server.url.trim()

        let statusClass = 'mcp-status'
        let statusLabel: string
        let statusTitle: string
        if (checked) {
          statusClass += checked.ok ? ' mcp-status-connected' : ' mcp-status-error'
          statusLabel = checked.ok ? 'Connected' : 'Failed'
          statusTitle = checked.detail
        } else if (server.transport === 'stdio') {
          statusLabel = 'Local process'
          statusTitle = "Claude Code starts this itself — check to see if it actually runs"
        } else {
          statusClass += connected ? ' mcp-status-connected' : ''
          statusLabel = connected ? 'OAuth saved' : 'No OAuth saved'
          statusTitle = connected
            ? 'Authenticated via OAuth — check to see if it still works'
            : 'No stored OAuth connection for this name yet'
        }

        return (
        <details
          className="mcp-server"
          key={index}
          // Uncontrolled: only the initial state should come from `incomplete`
          // — past first mount this is the browser's own toggle, not React's,
          // so the ref sets it once and never touches it again. (`defaultOpen`
          // is real DOM behaviour React supports, but missing from the
          // installed @types/react version, hence doing it by hand.)
          ref={(el) => {
            if (el && el.dataset.mcpInit === undefined) {
              el.open = incomplete
              el.dataset.mcpInit = '1'
            }
          }}
        >
          <summary className="mcp-server-summary">
            <span className={statusClass} title={statusTitle}>
              <span className="dot" />
              <span className="mcp-summary-status-text">{statusLabel}</span>
            </span>
            <span className="mcp-summary-name">{trimmedName || 'unnamed server'}</span>
            <button
              className="ghost small"
              onClick={(event) => {
                event.stopPropagation()
                update(servers.filter((_, i) => i !== index))
              }}
              aria-label="Remove server"
            >
              ✕
            </button>
          </summary>

          <div className="mcp-server-body">
            <div className="mcp-server-head">
              <input
                className="mcp-name"
                value={server.name}
                onChange={(event) => set(index, { name: event.target.value })}
                placeholder="name"
              />
              <select
                value={server.transport}
                onChange={(event) =>
                  set(index, { transport: event.target.value as McpServer['transport'] })
                }
              >
                <option value="stdio">Local process</option>
                <option value="http">HTTP</option>
                <option value="sse">SSE</option>
              </select>
              {onConnect && server.transport !== 'stdio' && trimmedName && (
                <button
                  className="ghost small"
                  onClick={() => onConnect(trimmedName)}
                  title="Relay this server's OAuth through this session"
                >
                  {connected ? 'Reconnect' : 'Connect'}
                </button>
              )}
            </div>

            {server.transport === 'stdio' ? (
              <>
                <label>
                  <span>Command</span>
                  <input
                    value={server.command}
                    onChange={(event) => set(index, { command: event.target.value })}
                    placeholder="npx"
                  />
                </label>
                <label>
                  <span>Arguments</span>
                  <input
                    value={server.args}
                    onChange={(event) => set(index, { args: event.target.value })}
                    placeholder="-y @modelcontextprotocol/server-filesystem /path"
                  />
                </label>
                <PairEditor
                  label="Environment"
                  hint="Values are written into the container as-is. Anything secret belongs in Environment variables, not here."
                  pairs={server.env}
                  onChange={(env) => set(index, { env })}
                />
              </>
            ) : (
              <>
                <label>
                  <span>URL</span>
                  <input
                    value={server.url}
                    onChange={(event) => set(index, { url: event.target.value })}
                    placeholder="https://example.com/mcp"
                  />
                </label>
                <PairEditor
                  label="Headers"
                  pairs={server.headers}
                  onChange={(headers) => set(index, { headers })}
                />
              </>
            )}
          </div>
        </details>
        )
      })}

      <div className="mcp-add">
        <button
          className="ghost small"
          onClick={() => {
            // serversInto drops any entry whose name is blank — an empty
            // name here would round-trip through onChange and vanish before
            // ever rendering, which is exactly what made this button look
            // like it did nothing. A unique placeholder survives that
            // round-trip; the name field is still the first thing to edit.
            let name = 'server'
            for (let n = 1; servers.some((s) => s.name === name); n++) name = `server-${n}`
            update([
              ...servers,
              {
                name,
                transport: 'stdio',
                command: '',
                args: '',
                url: '',
                env: {},
                headers: {},
              },
            ])
          }}
        >
          + Add server
        </button>
        {TEMPLATES.map((template) => (
          <button
            key={template.label}
            className="ghost small"
            // Said on the button rather than after the fact: a server that
            // needs something this project does not have connects perfectly
            // and fails on first use, which reads as a broken environment
            // rather than the wrong choice here.
            title={template.needs ? `Needs ${template.needs}` : undefined}
            onClick={() => update([...servers, { ...template.server }])}
          >
            + {template.label}
          </button>
        ))}
      </div>
      {servers.some((server) => server.name === 'browser') && (
        <p className="hint">
          The browser server needs a browser to drive, and only the{' '}
          <strong>Debian 12 + browser tools</strong> environment installs one.
          On any other environment it will connect and then fail to launch.
        </p>
      )}

      <UnknownKeys doc={doc} known={['mcpServers']} />
    </div>
  )
}

// --- skills --------------------------------------------------------------------

/**
 * Skills, as {name: SKILL.md body}.
 *
 * Single-file skills only — a name and one body of instructions, no
 * supporting scripts or reference docs alongside it. Claude discovers a skill
 * on its own and only pulls it into context when it looks relevant, which is
 * what makes it different from CLAUDE.md: instructions there load every time,
 * a skill only when it is actually needed.
 */
export function SkillsEditor({ value, onChange }: SkillsProps) {
  const entries = Object.entries(value)

  const rename = (index: number, name: string) => {
    const next = entries.map(([n, body], i) => [i === index ? name : n, body] as const)
    onChange(Object.fromEntries(next))
  }
  const setBody = (index: number, body: string) => {
    const next = entries.map(([n, b], i) => [n, i === index ? body : b] as const)
    onChange(Object.fromEntries(next))
  }
  const remove = (index: number) =>
    onChange(Object.fromEntries(entries.filter((_, i) => i !== index)))
  const add = () => {
    let name = 'new-skill'
    for (let n = 1; name in value; n++) name = `new-skill-${n}`
    onChange({ ...value, [name]: '' })
  }

  return (
    <div className="config-editor">
      <div className="config-head">
        <span>
          Written to <code>~/.claude/skills/&lt;name&gt;/SKILL.md</code>
        </span>
      </div>

      {entries.length === 0 && (
        <p className="muted small">
          No skills configured. A skill teaches Claude how to do one specific task —
          discovered on its own and only loaded into context when it looks relevant,
          unlike CLAUDE.md which loads every time.
        </p>
      )}

      {entries.map(([name, body], index) => (
        <div className="mcp-server" key={index}>
          <div className="mcp-server-head">
            <input
              className="mcp-name"
              value={name}
              onChange={(event) => rename(index, event.target.value)}
              placeholder="skill-name"
            />
            <button
              className="ghost small"
              onClick={() => remove(index)}
              aria-label="Remove skill"
            >
              ✕
            </button>
          </div>
          <textarea
            value={body}
            onChange={(event) => setBody(index, event.target.value)}
            placeholder={
              '---\nname: skill-name\ndescription: When Claude should reach for this\n---\n\nInstructions for the task itself.'
            }
            rows={10}
          />
        </div>
      ))}

      <button className="ghost small" onClick={add}>
        + Add skill
      </button>
    </div>
  )
}

interface SkillsProps {
  value: Record<string, string>
  onChange: (next: Record<string, string>) => void
}

// --- combined editor, reused across org / project / session scopes ---------

export interface ClaudeConfigValue {
  claude_settings_json: string | null
  claude_md: string | null
  mcp_json: string | null
  skills: Record<string, string>
  env_vars: Record<string, string>
}

type ClaudeConfigSection = 'settings' | 'mcp' | 'md' | 'skills' | 'env'

/**
 * The Claude Code editors as one unit — permissions, MCP servers, CLAUDE.md,
 * skills and environment variables — parameterised by what "applies to"
 * means, since the same fields exist at the org, project and session scope
 * and only that sentence changes between them.
 */
export function ClaudeConfigFields({
  value,
  onChange,
  claudeMdHint,
  onConnectMcp,
  onCheckMcp,
  mcpConnections,
  showEnvVars = true,
  claudeSettings = true,
  instructionTabLabel,
}: {
  value: ClaudeConfigValue
  onChange: (next: ClaudeConfigValue) => void
  claudeMdHint: string
  onConnectMcp?: (serverName: string) => void
  /** See `McpEditor`'s `onCheck` prop — threaded through unchanged. */
  onCheckMcp?: () => Promise<McpHealth[]>
  /** See `McpEditor`'s `connections` prop — threaded through unchanged. */
  mcpConnections?: McpOAuthConnectionInfo[]
  /**
   * The org scope already has a dedicated environment-variables editor
   * (Settings → Workspace) predating this tab; showing a second one here
   * too would just be two places editing the same thing, so the org caller
   * turns this off rather than the tab meaning something different there.
   */
  showEnvVars?: boolean
  /**
   * Whether to offer Claude Code's own settings.json (permissions and
   * behaviour). Off for another harness's project or session, which never
   * reads it; the rest of the fields are stored either way, and the
   * instructions tab drops a file name that is Claude's.
   */
  claudeSettings?: boolean
  /** Override label for instructions tab. Defaults to CLAUDE.md or Instructions. */
  instructionTabLabel?: string
}) {
  const [section, setSection] = useState<ClaudeConfigSection>(claudeSettings ? 'settings' : 'mcp')

  const tabs: [ClaudeConfigSection, string][] = [
    ...(claudeSettings
      ? ([['settings', 'Permissions & behaviour']] as [ClaudeConfigSection, string][])
      : []),
    ['mcp', 'MCP servers'],
    ['md', instructionTabLabel ?? (claudeSettings ? 'CLAUDE.md' : 'Instructions')],
    ['skills', 'Skills'],
    ...(showEnvVars ? ([['env', 'Environment variables']] as [ClaudeConfigSection, string][]) : []),
  ]

  return (
    <>
      <div className="subtabs" role="tablist">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            role="tab"
            aria-selected={section === key}
            className={section === key ? 'active' : ''}
            onClick={() => setSection(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {section === 'settings' && claudeSettings && (
        <SettingsEditor
          value={value.claude_settings_json}
          onChange={(next) => onChange({ ...value, claude_settings_json: next })}
        />
      )}
      {section === 'mcp' && (
        <McpEditor
          value={value.mcp_json}
          onChange={(next) => onChange({ ...value, mcp_json: next })}
          onConnect={onConnectMcp}
          onCheck={onCheckMcp}
          connections={mcpConnections}
        />
      )}
      {section === 'md' && (
        <label>
          <span>{claudeMdHint}</span>
          <textarea
            value={value.claude_md ?? ''}
            onChange={(event) =>
              onChange({ ...value, claude_md: event.target.value })
            }
            placeholder={
              '# My preferences\n\n- Prefer small, focused commits\n- Never add comments that restate the code'
            }
            rows={14}
          />
        </label>
      )}
      {section === 'skills' && (
        <SkillsEditor
          value={value.skills}
          onChange={(next) => onChange({ ...value, skills: next })}
        />
      )}
      {section === 'env' && (
        <div className="config-editor">
          <PairEditor
            label="Environment variables"
            hint="Written into every session's environment at this scope. Values are stored as plain text, the same as the other settings on this screen — not a secrets vault."
            pairs={value.env_vars}
            onChange={(next) => onChange({ ...value, env_vars: next })}
          />
        </div>
      )}
    </>
  )
}

// --- shared ------------------------------------------------------------------

function PairEditor({
  label,
  hint,
  pairs,
  onChange,
}: {
  label: string
  hint?: string
  pairs: Record<string, string>
  onChange: (next: Record<string, string>) => void
}) {
  const entries = Object.entries(pairs)
  return (
    <div className="pair-editor">
      <span className="pair-label">{label}</span>
      {hint && <p className="muted small">{hint}</p>}
      {entries.map(([key, value], index) => (
        <div className="pair-row" key={index}>
          <input
            value={key}
            onChange={(event) => {
              const next = Object.fromEntries(
                entries.map(([k, v], i) => (i === index ? [event.target.value, v] : [k, v])),
              )
              onChange(next)
            }}
            placeholder="KEY"
          />
          <input
            value={value}
            onChange={(event) => onChange({ ...pairs, [key]: event.target.value })}
            placeholder="value"
          />
          <button
            className="ghost small"
            onClick={() =>
              onChange(Object.fromEntries(entries.filter((_, i) => i !== index)))
            }
            aria-label={`Remove ${key}`}
          >
            ✕
          </button>
        </div>
      ))}
      <button className="ghost small" onClick={() => onChange({ ...pairs, '': '' })}>
        + Add
      </button>
    </div>
  )
}

/**
 * Say plainly what the form is not showing.
 *
 * The keys are preserved either way, but a person editing through a form is
 * entitled to know that the file contains more than what is on screen —
 * otherwise the form quietly misrepresents the file as complete.
 */
function UnknownKeys({ doc, known }: { doc: Doc; known: string[] }) {
  const extra = Object.keys(doc).filter((key) => !known.includes(key))
  if (extra.length === 0) return null
  return (
    <p className="muted small config-extra">
      Also in this file and kept as-is: {extra.map((key) => <code key={key}>{key}</code>)}.
      Use <em>Edit as JSON</em> to change them.
    </p>
  )
}

function RawTab({
  value,
  onChange,
  onBack,
  placeholder,
}: {
  value: string | null
  onChange: (next: string | null) => void
  onBack: () => void
  placeholder: string
}) {
  const [text, setText] = useState(value ?? '')
  const [error, setError] = useState<string | null>(null)

  const apply = (next: string) => {
    setText(next)
    if (!next.trim()) {
      setError(null)
      onChange(null)
      return
    }
    try {
      const parsed: unknown = JSON.parse(next)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setError('Must be a JSON object.')
        return
      }
      setError(null)
      onChange(next)
    } catch (err) {
      // Held, not discarded: an incomplete document is what typing looks like,
      // and throwing it away mid-keystroke would make the tab unusable.
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="config-editor">
      <div className="config-head">
        <span>Raw JSON</span>
        <button className="ghost small" onClick={onBack}>
          Back to form
        </button>
      </div>
      <textarea
        value={text}
        onChange={(event) => apply(event.target.value)}
        placeholder={placeholder}
        rows={14}
        spellCheck={false}
      />
      {error ? (
        <p className="error small">{error} — not saved until this parses.</p>
      ) : (
        <p className="muted small">Valid JSON.</p>
      )}
    </div>
  )
}
