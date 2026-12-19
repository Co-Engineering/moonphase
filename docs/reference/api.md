# HTTP API

The backend is a plain FastAPI application. Everything the clients do goes through
these routes.

The desktop app has exactly one capability the web client lacks, and it is a
browser capability rather than an API one: it can set a window's proxy, which is
what makes [previews](../guides/previews.md) work. Every route below is open to
both.

## Interactive reference

The API serves its own OpenAPI schema, which is always correct for the version you are
running:

| Path            | What                        |
| --------------- | --------------------------- |
| `/docs`         | Swagger UI                  |
| `/redoc`        | ReDoc                       |
| `/openapi.json` | The schema itself           |

The tables below are a map, not a substitute.

## Authentication

Every route requires a GoTrue access token:

```bash
curl -H "Authorization: Bearer $TOKEN" https://moonphase.example/api/servers
```

The exceptions are what a client or the proxy needs before anyone has signed in:
`/api/health`, `/api/config`, `GET /api/setup`, `/api/setup/signup-allowed`,
`/api/setup/tls-allowed`, `GET /api/setup/methods`, the OpenAPI schema and its
viewers, and the web app's own files. `/api/profile/github/available` is open too; it
says only whether GitHub's device flow is configured. WebSockets take a single-use
ticket instead of the token ([below](#sessions)). The test suite walks every route
and fails on any that is not on that list and asks for neither, so a new route
cannot become public by accident.

!!! warning "`GET /api/setup/methods` says more than the sign-in screen needs"
    Besides which sign-in methods work, it returns the non-secret half of their
    configuration to anyone: the SMTP host, user and sender, the Google and
    Microsoft client IDs and tenant, and any setup problems. Passwords and client
    secrets are never returned. The extra is there because the admin settings screen
    reads the same answer, and it stays until that screen, including the copy inside
    older desktop apps, reads from a route only administrators can call. If
    your SMTP user is an access key ID, as it is with Amazon SES, assume anyone can
    read it.

The token's claims are pushed into Postgres for the duration of the request, and
row-level security decides what you can see. A route that forgets to filter returns an
empty set rather than someone else's data — see [the security model](../concepts/security.md).
A route that changes something outside the database, such as a preview tunnel, has no
row for those rules to protect, so it checks your access to the project itself.

## Discovery

| Method | Path           | Purpose |
| ------ | -------------- | ------- |
| `GET`  | `/api/health`  | Liveness |
| `GET`  | `/api/config`  | Auth URL, anon key, VAPID public key, and whether signup is open — public by design |

`/api/config` is what lets a phone connect by typing one address: the client fetches its
own configuration at runtime rather than having it baked into the bundle.

## Servers

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `GET`, `POST` | `/api/servers` | List, add |
| `GET`, `PATCH`, `DELETE` | `/api/servers/{server_id}` | Read, rename, remove. `PATCH` takes the name only — the address and key are what it authenticated against |
| `POST` | `/api/servers/{server_id}/bootstrap` | Install a key, probe or install Docker |
| `POST` | `/api/servers/{server_id}/test` | Reconnect and re-probe |
| `GET`, `POST` | `/api/servers/{server_id}/shares` | List, grant |
| `PATCH`, `DELETE` | `/api/servers/{server_id}/shares/{share_id}` | Change role, revoke |

## Projects

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `GET`, `POST` | `/api/projects` | List, create |
| `GET`, `PATCH`, `DELETE` | `/api/projects/{project_id}` | Read, rename, remove. `PATCH` takes the display name only; the container keeps the name it was created with |
| `POST` | `/api/projects/{project_id}/start` | Start the container |
| `POST` | `/api/projects/{project_id}/stop` | Stop it |
| `GET` | `/api/projects/{project_id}/logs` | Container logs |
| `GET`, `POST` | `/api/projects/{project_id}/shares` | List, grant |
| `PATCH`, `DELETE` | `/api/projects/{project_id}/shares/{share_id}` | Change role, revoke |
| `GET`, `PUT` | `/api/projects/{project_id}/config` | Claude settings, MCP, CLAUDE.md, skills, env vars — applies to every session in this project |

## Sessions

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `GET` | `/api/sessions` | Every session you can see, across all projects |
| `GET`, `POST` | `/api/projects/{project_id}/sessions` | List, create |
| `POST` | `/api/projects/{project_id}/sessions/start` | Start the harness |
| `DELETE` | `/api/projects/{project_id}/sessions/{name}` | Remove, keeping its uncommitted work in a hidden snapshot first. `409` with a `code` (`uncommitted_too_big`, `nested_repos`, `uncommitted_not_saved`) when that work cannot be kept; `?force=true` removes it anyway. With the project stopped, forgets the session and touches nothing on disk |
| `GET` | `/api/projects/{project_id}/sessions/{name}/uncommitted` | How many uncommitted files closing it would keep, whether they are over the snapshot limit, which are git repositories of their own (`nested`), and whether the project is `stopped` |
| `PATCH` | `/api/projects/{project_id}/sessions/{name}/rename` | Display name only — see [sessions](../concepts/sessions.md) |
| `PUT` | `/api/projects/{project_id}/sessions/{name}/account` | Move one of your sessions to another of your accounts; restarts and resumes it |
| `PUT` | `/api/projects/{project_id}/account` | Which of the owner's accounts their sessions here run on |
| `POST` | `/api/projects/{project_id}/sessions/keys` | Type into a session |
| `GET` | `/api/projects/{project_id}/sessions/snapshot` | Plain-text pane capture |
| `POST` | `/api/projects/{project_id}/sessions/{name}/detach-clients` | Drop stale tmux clients |
| `POST` | `/api/projects/{project_id}/sessions/ticket` | Mint a WebSocket ticket (below) |
| `GET`, `PUT` | `/api/projects/{project_id}/sessions/{name}/config` | Same, scoped to one session — its owner, or a project admin, only |

The live terminal is a WebSocket, not one of these. A browser cannot set
headers on the handshake, so proof of identity travels in the query string —
as a short-lived, single-use ticket rather than the bearer token itself,
since query parameters land in proxy access logs. Mint one first with
`POST …/sessions/ticket`, scoped to the project it names:

```text
ws(s)://<host>/ws/projects/{project_id}/terminal?session=<name>&ticket=<ticket>
```

The feed and preview sockets take a ticket the same way. A raw `token=<jwt>` is
no longer accepted on any socket:

```text
ws(s)://<host>/ws/projects/{project_id}/feed?session=<name>&ticket=<ticket>
```

The feed's first frame is a `page` of history. When that page carries
`"heartbeat": true`, the client may send `{"type": "ping"}` and gets
`{"type": "pong"}` back. Servers from before the heartbeat leave the flag out and
end the feed on anything the client sends, so a client should only ping once it
has seen the flag. The page also carries `can_interrupt`: whether the session's
harness has a key that stops it (see `feed/interrupt` below).

After the page, a `prompt` frame comes whenever the question on screen or the
agent's state changes: `{"type": "prompt", "prompt": …, "activity": …,
"pane_changed": …}`. `pane_changed` is false when only the state moved (an agent
that finished, judged idle once its screen has stayed still). Servers from before
this field sent a frame only when the screen changed.

## MCP server OAuth

Relays an MCP server's own OAuth flow through a running session — see
[Connecting a server that needs OAuth](../guides/configuring-claude.md). The three
`start` variants differ only in how the session that carries the relay is chosen; every
other call is identical regardless of which one kicked things off, keyed by
`session_id` from the start response.

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `POST` | `/api/projects/{project_id}/sessions/{name}/mcp-oauth/start` | Begin, through that specific session |
| `POST` | `/api/projects/{project_id}/mcp-oauth/start` | Begin, through any of your own running sessions in this project |
| `POST` | `/api/profile/mcp-oauth/start` | Begin, through any of your own running sessions anywhere |
| `GET` | `/api/projects/{project_id}/mcp-oauth/{session_id}` | Poll for the authorization URL, then for completion |
| `POST` | `/api/projects/{project_id}/mcp-oauth/{session_id}/paste` | Hand back the redirect URL your browser landed on |
| `GET`, `DELETE` | `/api/profile/mcp-oauth`, `/api/profile/mcp-oauth/{server_name}` | List, disconnect — org-wide, same as the credential |

## Reading a session

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `GET` | `/api/projects/{project_id}/feed` | Paged transcript |
| `POST` | `/api/projects/{project_id}/feed/answer` | Answer the current prompt |
| `POST` | `/api/projects/{project_id}/feed/interrupt` | Stop your agent mid-turn (Esc). Answers `stopped`: whether the terminal went still after. 409 while it asks something or is not working, 429 while another is on its way or within 3 s of the last |
| `POST` | `/api/projects/{project_id}/feed/upload` | Upload an image, get back a path to send |
| `GET` | `/api/projects/{project_id}/sessions/{name}/summary` | Counted plain-English digest |
| `GET` | `/api/projects/{project_id}/sessions/{name}/changes?since=` | Branch diff, committed or not, new files included. Pass the last `version` as `since` to get `unchanged: true` and nothing else when it is the same |
| `GET` | `/api/attention` | Every question waiting on you, options parsed |
| `POST` | `/api/projects/{project_id}/sessions/{name}/answer` | Answer a named session |
| `GET` | `/api/search?q=` | Search every transcript you own |

## Save points

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `GET`, `POST` | `/api/projects/{project_id}/sessions/{name}/checkpoints` | List, save |
| `POST` | `…/checkpoints/{checkpoint}/restore` | Go back to one. `409` with code `agent_working` while the agent is working; `?force=true` goes back anyway |

Only in sessions you own — they commit as the session's git identity.

A refusal the caller can overrule comes back with `detail` as an object rather
than a string — `{"code": "…", "message": "…"}`, plus whatever the question
needs, such as `files` and `bytes`, or the `nested` repositories — so a client
can ask the person and retry with `force`.

## Previews

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `GET` | `/api/projects/{project_id}/ports` | What the container is listening on |
| `POST`, `DELETE` | `/api/projects/{project_id}/preview` | Which ports are worth opening; close a public link |
| `POST`, `DELETE` | `/api/projects/{project_id}/ports/{port}/share` | Public link on, off |

The proxy itself is a WebSocket, one per connection the app accepts:

```text
ws(s)://<host>/ws/projects/{project_id}/preview/socks?ticket=<ticket>
```

It carries a SOCKS5 conversation that terminates inside the container. The app
listens on its own loopback and pipes each connection here, which is what lets a
preview work against an instance running somewhere else — see
[previews](../guides/previews.md).

## Usage

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `GET` | `/api/usage?hours=` | Windows, models, projects, series |
| `GET`, `PUT` | `/api/usage/limits` | Plan allowance and alert threshold |
| `GET`, `PUT` | `/api/usage/prices` | Model rates |
| `DELETE` | `/api/usage/prices/{model}` | Remove an override |

## Settings

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `GET`, `PUT` | `/api/profile` | Claude settings, MCP, CLAUDE.md, skills, env vars, git identity |
| `PUT` | `/api/profile/continue-after-restart` | `{"enabled": true}` to have a Claude Code session cut off by a server restart told to carry on |
| `POST` | `/api/profile/harness/api-key` | Store an API key. `harness` in the body says which agent it is for |
| `POST` | `/api/profile/harness/login/start` | Begin subscription sign-in for the body's `harness`. `label` adds an account, `account_id` signs one in again; neither replaces the default |
| `GET` | `/api/profile/harness/login/{session_id}` | Poll it |
| `POST` | `/api/profile/harness/login/code` | Submit the code |
| `DELETE` | `/api/profile/harness?harness=` | Disconnect every account on that harness |
| `GET` | `/api/profile/harness/accounts?harness=` | Your accounts on that harness, default first |
| `PATCH` | `/api/profile/harness/accounts/{id}` | Rename, or make it the default |
| `DELETE` | `/api/profile/harness/accounts/{id}` | Remove one; what used it falls back to the default |
| `POST` | `/api/profile/github/device/start` | Begin GitHub device flow |
| `GET` | `/api/profile/github/device/{session_id}` | Poll it |
| `POST` | `/api/profile/github/token` | Store a personal access token |
| `DELETE` | `/api/profile/github` | Disconnect |
| `GET`, `PUT` | `/api/environments` | List, create or update |
| `DELETE` | `/api/environments/{key}` | Remove |
| `GET` | `/api/harnesses` | Which harnesses are available and configured |
| `GET` | `/api/organizations` | Your organizations |

Accounts belong to one harness. The four routes that create, list or remove them take a
`harness` — `claude_code`, `antigravity`, and so on — in the body for the two `POST`s and
in the query string for the rest, and all four default to `claude_code`, which is what
every client sent before there was a second harness to connect. Polling a sign-in,
submitting its code, and renaming or removing one account take none: the sign-in or the
account already knows whose it is. For Antigravity, `api-key` takes a Gemini API key and
the sign-in is a Google account — see [Antigravity](../guides/antigravity.md#connect-it).

## The instance

Administering the instance rather than your own account. Every route here refuses
anyone who is not in `instance_admins` — which is not the same as owning an
organization, since every account owns one. See
[people and access](../guides/people.md).

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `GET` | `/api/instance/me` | Whether the caller administers this instance |
| `GET` | `/api/instance/people` | Every account here |
| `POST` | `/api/instance/people` | Create one; returns a password, shown once |
| `DELETE` | `/api/instance/people/{user_id}` | Remove one. Refused while it owns projects |
| `PUT` | `/api/instance/people/{user_id}/admin` | Grant or revoke administration |
| `GET`, `PUT` | `/api/instance/settings` | The domain, and whether signup is open |
| `GET` | `/api/setup` | Whether setup is needed — unauthenticated |
| `POST` | `/api/setup` | Complete setup. The first caller claims the instance |
| `GET`, `PUT` | `/api/setup/methods` | Which ways of signing in are offered. `GET` is unauthenticated ([what it returns](#authentication)) |

Two of those are asked by the proxy rather than by a client, and answer with a
status rather than a body: `/api/setup/signup-allowed` gates registration per
request, and `/api/setup/tls-allowed` decides which hostnames may be issued a
certificate.

## Notifications

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `GET` | `/api/notifications` | Whether push is configured, and the key a browser subscribes with |
| `POST` | `/api/notifications/status` | Whether one device is subscribed, named by its push endpoint |
| `POST` | `/api/notifications/subscribe` | Register a device |
| `POST` | `/api/notifications/unsubscribe` | Remove one |
| `POST` | `/api/notifications/renew` | Swap in a subscription the browser replaced — unauthenticated |
| `POST` | `/api/notifications/test` | Send yourself one |

Push is per device, so the status names one: `{"endpoint": …}` with that browser's
own push endpoint, or `null` when it holds no subscription. The plain `GET` names no
device and always reports `subscribed: false`.

`/renew` is for the service worker, which has no sign-in to send. It proves itself
with the old subscription's endpoint and auth secret (`old_endpoint`, `old_auth`),
which only that browser and the server know, and the renewed subscription stays
with whoever owned the old one. A renewal onto an endpoint that is already someone
else's is refused, with the same `404` as a wrong secret, and changes nothing.
