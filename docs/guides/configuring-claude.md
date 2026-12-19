# Configuring Claude Code

Three scopes, same things to configure at each: permissions & behaviour, MCP
servers, CLAUDE.md, skills, and environment variables.

- **Organization** — **Settings → Claude Code.** Set once, applies to every project.
  Environment variables live on their own **Settings → Workspace** tab rather than
  inside this one, since that predates the project and session layers below it.
- **Project** — a project's **⋯ menu → Configure.** Applies to every session in that
  project, for everyone who can drive one.
- **Session** — a session's **⋯ menu → Configure.** Applies to that one session only,
  and only its owner (or a project admin) can see or change it.

Antigravity sessions get the same instructions, MCP servers, skills and environment
variables, layered the same way; **Permissions and behaviour** is Claude Code's own
`settings.json` and does not apply to them — see
[what Antigravity shares](antigravity.md#what-it-shares-with-claude-codes-configuration).

A session's effective config is all three layers combined — org, then project, then
session — materialised into that session's own `HOME` when it starts, not into the
project's git checkout. That keeps it out of `git status` and out of the way of a
team's own committed `.claude/` files. CLAUDE.md instructions from every layer that
sets one are concatenated together; MCP servers and skills merge by name, with the
more specific scope winning a collision; permission rules union, with the strictest
decision winning regardless of which layer set it — a project-wide `deny` cannot be
quietly reopened by someone's own session settings; the rest of the permissions go
the same way, so the default mode is the strictest any layer asks for, anything a
layer switches off (`disableBypassPermissionsMode`, `disableAutoMode`,
`blockReadsOutsideWorkingDirectories`) stays off, and `additionalDirectories` from
every layer are kept; environment variables merge by key, most specific scope wins.

## Permissions and behaviour

Claude Code's `settings.json`, as a form.

Permission rules are rows — a decision, a tool, and an optional pattern — which serialise
to the `Tool(pattern)` strings the file expects:

| Decision | Tool   | Pattern             | Becomes                    |
| -------- | ------ | ------------------- | -------------------------- |
| Allow    | `Bash` | `npm run test:*`    | `Bash(npm run test:*)`     |
| Deny     | `Write`| `./secrets/**`      | `Write(./secrets/**)`      |
| Ask      | `WebFetch` |                 | `WebFetch`                 |

A rule with no pattern covers the whole tool; a pattern narrows it.

The default mode — what happens when Claude wants to do something you have no rule for —
is a dropdown:

- **Not set** — this scope has no say; Claude asks each time unless another scope
  chooses a mode
- **Ask each time** — written out as `default`, so it counts against a less strict mode
  set elsewhere
- **Accept file edits automatically**
- **Plan mode** — read-only until you approve
- **Bypass all permission prompts**

When more than one scope sets a mode, the strictest wins, whichever scope it came from.
From strictest to least strict: `dontAsk` (only what the rules allow, never asks),
plan, ask each time, accept file edits, `auto`, bypass. A project in plan mode stays in
plan mode in every session, even one whose own settings say bypass, and a project set to
**Ask each time** makes its sessions ask even for someone whose own settings say bypass.
A scope left at **Not set** takes whatever the others choose. The two modes the dropdown
does not offer can still be set with **Edit as JSON**, and the dropdown shows them by
name.

!!! note "Your own mode now reaches sessions with config of their own"
    Before this release, a session whose project or session settings had anything in
    them lost the mode from your own settings and asked each time. It now runs in the
    strictest mode across all three, so a personal **Bypass** or **Accept file edits**
    applies there too, unless the project or session asks for something stricter.

!!! warning "Bypass means bypass"
    Every tool runs without asking, including commands that delete files or reach the
    network. Reasonable in a throwaway container — and this is one — but it is your
    account and your repository inside it.

### Usage limits

**When a usage limit stops Claude** sets Claude Code's own `autoContinueAtUsageLimit`.
It only applies when signed in with a Claude subscription.

- **Not set** — this scope has no say. Claude Code's own default is to wait, so with no
  scope setting it, Claude waits for the limit to reset and carries on.
- **Wait for the limit to reset, then carry on** — writes `true`.
- **Stop, and offer the wait as a choice** — writes `false`.

Like the rest of this form it can be set per organization, project or session, and the
most specific scope that sets it wins, so a session can turn it back on over a project
that turned it off.

## After a server restart

When a server restarts, Moonphase brings every session on it back by itself, with its
conversation reopened ([how](../concepts/sessions.md#surviving-a-reboot)). The agent
then waits for you.

**Settings → Claude Code → Continue interrupted work after a restart** goes one step
further. With it on, a Claude Code session that was working when the server went down
is told to carry on once Claude is back at its input box. The message asks it to check
first whether the step it was in the middle of already happened, such as a push, a
migration or a request to another system, and to say so if it cannot tell rather than
do it twice.

It is off by default, and it is yours alone: it covers sessions that run on your
account, in every project. A session gets this message at most once per restart, and
not again if its server restarts within half an hour of the last one, in case the work
itself is what keeps bringing it down.

The message is only for work nobody else has picked up. It is not sent when:

- the session was last seen working more than half an hour before it came back, since
  your plans may have changed in the meantime;
- Moonphase found the project's container stopped and recorded the project as stopped.
  It comes back only when someone presses **Start**, maybe much later and maybe not
  you, so that person decides what happens next;
- someone restarted, resumed or switched the account of the session before the message
  went;
- a question came up on screen first, such as how to reopen a long conversation, or
  anything is typed into Claude's input box, or the conversation moves on before the
  message goes. Moonphase waits until two looks about twenty seconds apart find the
  same screen with an empty input box, and looks once more right before typing.

In each of these cases the session is still brought back with its conversation reopened.
It just waits for you.

## MCP servers

The `mcpServers` key of `~/.claude.json`, as a card per server. Pick the transport and
you are shown only the fields it needs:

=== "Local process"

    A command Claude runs and talks to over stdio.

    - **Command** — `npx`
    - **Arguments** — `-y @modelcontextprotocol/server-filesystem /home/dev/sessions`
    - **Environment** — key/value pairs

    Arguments are split respecting quotes, so a path with a space in it survives.

=== "HTTP / SSE"

    A remote server Claude calls over the network.

    - **URL** — `https://example.com/mcp`
    - **Headers** — key/value pairs

There are one-click templates for the common ones, because nobody should have to remember
`@modelcontextprotocol/server-filesystem` from memory.

!!! tip "Verifying UI changes in a real browser"
    The **Browser** template adds `@playwright/mcp` in headless mode — no `DISPLAY`
    needed, and no e2e setup to write. It only works in a project created on the
    **Debian 12 + browser tools** [environment](environments.md), which is the one
    that actually has Chromium installed; the default environments don't carry a
    browser, so the template alone gets you a command that fails to launch on
    everything else. An existing project can switch by recreating its container on
    that environment, same as any other environment change.

    Every screenshot Claude takes with it also shows up in the project's
    **Feed**, right alongside the tool call that took it — so you can watch
    what it's checking without opening a live view of the browser yourself.

!!! tip "Secrets belong in Workspace"
    Values you put in an MCP server's environment are written into the container as
    written. Anything secret belongs in **Settings → Workspace → Environment variables**,
    which is encrypted at rest.

### Connecting a server that needs OAuth

An HTTP or SSE server with no API key field to fill in usually authenticates with
OAuth instead — Notion, Linear and similar connectors. Its own OAuth flow expects a
browser on the same machine as the `claude` process, which is never true here, so a
**Connect** button appears next to a named HTTP/SSE server and relays it instead: open
the link it gives you, approve, then paste back wherever your browser lands (it will
fail to load — that is expected, the address in the bar is what matters).

Available at every scope — the org's own **Settings → Claude Code**, a project's or a
session's own **Configure** — because the credential it produces is org-wide regardless
of where you clicked Connect. A session's own dialog relays through that session
directly; the org and project levels have no one session in hand, so they relay through
any one of your own currently-running sessions instead, and ask you to start one first
if you have none.

## Two things that make the forms safe

**Unknown keys survive.** `hooks`, `statusLine`, a per-server `timeout` — anything the
form cannot show is preserved exactly, and the form says so rather than presenting itself
as the whole file:

> Also in this file and kept as-is: `hooks`, `statusLine`. Use *Edit as JSON* to change
> them.

An editor that silently drops what it does not understand is worse than a textarea.

**The JSON is still there.** Every editor has an **Edit as JSON** tab showing the exact
file, and it will not save until it parses. Structure is a convenience, not a cage.

## Skills

A name and a body of instructions — written to `~/.claude/skills/<name>/SKILL.md`.
Unlike CLAUDE.md, a skill is not loaded every time: Claude discovers it on its own and
only pulls it into context when the task at hand looks like a match. Single-file
skills only for now — no supporting scripts or reference docs alongside `SKILL.md`.

A name collision between scopes is not an error: the more specific one wins, the same
as an MCP server would.

## CLAUDE.md

At the org level, written to `~/.claude/CLAUDE.md`, so it applies to every project
rather than needing a copy in each repository. Preferences that are about *you* rather
than about a codebase belong here — project- and session-specific instructions belong
one level down, where they can say something specific without every other project
inheriting it.

## When it takes effect

On session start. An already-running session keeps the configuration it launched with —
press **Restart harness** to pick up changes.
