# Moonphase

Moonphase is a self-hosted control surface for coding agents. A FastAPI backend holds
SSH keys to servers people own, provisions one Docker container per project on them,
and runs each agent (Claude Code, Antigravity, OpenCode, Pydantic AI) as a real
terminal UI inside a detached `tmux` session there. People attach from a web app, the
same app installed on a phone, or an Electron desktop shell, and walk away; the session
never notices.

Much of the work on Moonphase is done by agents running *inside* Moonphase. The
checkout you are in may well be a session's worktree (`/home/dev/sessions/<name>/work`)
in a project container on a registered server, with other people's sessions in the same
container and other projects on the same machine. Act accordingly.

These are defaults, not laws. If one of them fights the task in front of you, say so
plainly and ask before breaking it.

## Words

- **server**: a machine Moonphase reaches over SSH. **project**: one container on it,
  with `/workspace` holding the repository.
- **session**: one tmux session in a project, running one **harness** (the agent CLI),
  with its own `HOME` and its own git worktree on `moonphase/<session>`. A session
  belongs to one person.
- **Feed**: the phone's readable view, parsed from the harness's transcript.
  **Terminal**: the real PTY. **Attention**: every waiting question across sessions.
  **push**: Web Push sent by the monitor when a session starts waiting or finishes.
- **viewer** / **collaborator**: the two share roles, which resolve to `read` and
  `write` access (see [sharing](docs/guides/sharing.md)).

## Four ways to hurt someone

1. **Killing by pattern.** Never `pkill -f`, `killall`, `tmux kill-server`,
   `tmux kill-session` on a name you matched, or `docker stop`/`docker rm` on a
   filtered list, on any machine that is a registered server. You are probably running
   in one of those tmux sessions and one of those containers, and so are other
   people's agents. Stop only what you started, by the PID or exact name you captured
   when you started it. The same rule holds for code Moonphase itself runs on servers:
   it acts on names it recorded, never on whatever happens to match.
2. **Treating a session as private.** Every session in a project runs as the same user,
   `dev`, with passwordless `sudo`, on one tmux server and one network. Any session, or
   the agent in it, can read every other session's credentials and `tmux send-keys`
   into it. So nothing inside a container (a file an agent writes, a local socket, a
   line in the transcript the Feed reads) is proof of who did something, and no feature
   may present it as an authorization boundary. Anything that stores a secret for a
   session must say that the other sessions in the project can read it. Separate
   projects keep people's credentials apart, but every project on a server sits on
   Docker's default bridge and can reach the others' services; see
   [the security model](docs/concepts/security.md#boundaries).
3. **Going around row-level security.** Tenancy is enforced by Postgres, not by route
   handlers. Request work runs in `db.user_session()` by default. `db.service_session()`
   sees every tenant, so a handler uses it only for the `private` schema, or for a
   privileged read or write after it has checked access itself
   (`runtime.load_project_context` at the level it needs, or a check such as
   `is_mine`), with a comment saying why. Background work with no caller uses it too.
   Every route depends on `current_principal` (or `websocket_principal` for a
   WebSocket); `apps/api/tests/test_route_auth.py` fails on one that does not, and
   adding a route to its public list needs a reason a reviewer would accept. That test
   proves only that a route asks who is calling, not that it checks what they may do.
   A handler that acts outside Postgres (a tunnel, a container, a file) gets nothing
   from RLS and needs its own access check.
4. **Destroying work nobody asked to remove.** Migrations are additive and
   forward-only. A session's branch may hold the only copy of something, and a
   worktree may hold uncommitted work, so anything that deletes either needs the user
   to have asked for exactly that.

## Hit every surface

The usual defect is a change that works where it was tried and is missing everywhere
else. Before calling a change done, go through this list and say which entries applied.

- **Harnesses.** `apps/api/moonphase/harness/` has `claude_code.py`, `antigravity.py`,
  `opencode.py` and `pydantic_ai.py`. A harness-specific change needs an explicit
  decision for each of them, even if the decision is "not supported, and the UI says
  so".
- **Prompts.** Detecting, parsing or answering a prompt (`activity.py`) reaches four
  places: the Feed (`routers/feed.py`, `routers/feedsocket.py`, `Feed.tsx`), the
  Terminal (`Terminal.tsx`, including the phone's key row), Attention
  (`routers/review.py`, `Attention.tsx`) and push (`monitor.py`, `push.py`,
  `apps/web/public/sw.js`). Change one and check the other three.
- **Clients.** The web app in a desktop browser; the same app installed as a PWA on a
  phone, with a service worker, push, a narrow screen and a browser that suspends it;
  the Electron shell in `apps/desktop`, which loads the app from `file://` (so its
  WebSocket `Origin` is `file://`) and carries previews over its SOCKS relay; and a
  session opened in a window of its own (`SessionWindow.tsx`).
- **People.** The owner, a collaborator who drives their own sessions but only watches
  others', a viewer who only watches, and a `host` who owns the machine but must not
  read the project. Access checks use `CAN_CONTROL` and `CAN_OBSERVE` from
  `runtime.py` and the session's `is_mine`.
- **Docs.** If a user would now see something the docs do not describe, or the docs
  describe something that is no longer true, change the docs in the same commit.

## Checks

From [docs/contributing.md](docs/contributing.md). Everything must pass before a change
is worth reviewing.

```bash
cd apps/api
.venv/bin/ruff check moonphase/ tests/
.venv/bin/python -m pytest tests/ -q
# or, without a venv: uv run --extra dev ruff check . && uv run --extra dev pytest -q
```

```bash
cd apps/web
npx tsc --noEmit
npx eslint src --max-warnings=0
npx vitest run
npx vite build
```

```bash
pip install -r docs/requirements.txt
mkdocs build --strict   # CI does this, so a broken internal link fails the build
```

`test_rls.py` and the other database tests need Supabase running, and
`test_end_to_end.py` needs Docker; CI runs them. Without those they skip or fail for
reasons that have nothing to do with your change, so say which ones you could not run.

Prefer tests against real things. Mocks of SSH, Docker and tmux agree with your
assumptions by construction, and several of the worst bugs here were ones a mock was
happy with.

## Style

- Comments explain **why**, in plain sentences, especially where the reason is a bug
  that already happened once. Match the density and idiom of the file you are in.
- Python: ruff with line length 100. Tests have sentence names that state the behaviour
  (`test_a_ticket_cannot_be_replayed`) and a docstring when the reason is not obvious.
  Web tests are vitest, in `__tests__` next to the code.
- No new dependencies unless the task needs one and says why.
- Commit titles follow the log: `fix(desktop): ask for the address on first launch
  instead of waiting`. Do not commit plans, notes or scratch files, and do not push or
  open a pull request unless asked.

## Where code lives

```text
apps/api/moonphase   FastAPI backend: routers/, harness/, monitor, SSH, Docker, tmux
apps/api/tests       pytest; fixtures/ holds captured panes per harness
apps/web/src         React + Vite app (App.tsx, components/, routes/, lib/api.ts)
apps/web/public      PWA manifest and service worker (sw.js)
apps/desktop/src     Electron shell: main.ts, socksrelay.ts, updates.ts
infra/images         The image project containers run
supabase/migrations  Schema, RLS policies and SQL access functions
docs                 The user documentation site (mkdocs)
scripts              dev.sh, installers, smoke.py
```

## Docs by area

Read the matching page before changing code in that area.

| Area | Read first |
| ---- | ---------- |
| How the pieces fit | [architecture](docs/concepts/architecture.md) |
| tmux, sessions, `HOME`, worktrees | [sessions](docs/concepts/sessions.md) |
| Auth, RLS, secrets, sharing levels, trust inside a container | [security](docs/concepts/security.md), [sharing](docs/guides/sharing.md) |
| Routes, WebSocket tickets | [HTTP API](docs/reference/api.md) |
| Environment variables | [configuration](docs/reference/configuration.md) |
| Prompts, Feed, push, the phone | [from your phone](docs/guides/from-your-phone.md) |
| Claude Code settings, MCP, sign-in | [configuring Claude](docs/guides/configuring-claude.md) |
| Antigravity | [Antigravity](docs/guides/antigravity.md) |
| Images and setup commands | [environments](docs/guides/environments.md) |
| Docker inside a project, Sysbox | [Docker access](docs/guides/docker-access.md) |
| Previews and the desktop relay | [previews](docs/guides/previews.md), [the app](docs/getting-started/app.md) |
| Changes view, save points | [reviewing changes](docs/guides/reviewing-changes.md), [save points](docs/guides/save-points.md) |
| Search, usage and plan limits | [search](docs/guides/search.md), [usage and limits](docs/guides/usage-and-limits.md) |
| GitHub token and git identity | [GitHub](docs/guides/github.md) |
| Accounts and instance administration | [people](docs/guides/people.md) |
| Installing, updating, self-hosting | [Docker install](docs/getting-started/docker.md), [updating](docs/guides/updating.md), [self-hosting](docs/guides/self-hosting.md) |
| Migrations, tests, style | [contributing](docs/contributing.md) |
| Known issues and what is next | [roadmap](docs/roadmap.md), [troubleshooting](docs/reference/troubleshooting.md) |
