# Moonphase

Your coding agents live on servers you own, not on the laptop you need to close.

Moonphase is a self-hosted control plane for remote AI coding sessions. Add a server over
SSH, create a project, and Moonphase provisions an isolated Docker container with a coding
harness running inside a persistent `tmux` session. Attach from your desktop, detach by
shutting the lid, reattach from your phone on the train. The session never noticed.

## Status

**v0.10 — shipping regularly.** The full chain works end to end:

```
add server → SSH bootstrap → docker container → tmux + claude → live terminal
```

Implemented:

- Self-hosted Supabase (GoTrue auth + Postgres with RLS from the first migration)
- Organizations, memberships and roles in the schema; personal org auto-created on signup
- Add a server with three SSH trust modes (password bootstrap, Moonphase-managed key,
  bring-your-own key), Docker probe and optional install
- Create a project → dedicated container + named volumes, optional `git clone`
- Claude Code, OpenCode, Pydantic AI or Google's Antigravity (`agy`) launched in `tmux`,
  attached over a WebSocket PTY bridge into xterm.js
- Global sign-in and settings: connect Claude Code or Antigravity, and GitHub, once —
  every project uses it
- User-definable environments — base image plus setup commands, built on the server
- Automatic port detection and preview tunnels; nothing is ever declared
- Previews that run inside the container's network, so an app calling its own
  API at `http://localhost:8000` works without being written any particular way
- A readable transcript feed for phones, streaming, that writes back into the same session
- Activity detection and Web Push, so you learn the agent is waiting without a client open
- Share a server or a project with one person, by email, as a viewer or a collaborator
- Desktop app for Linux, macOS and Windows, installed with one command

Not yet: zrok tunnels (previews are reachable from the backend host today), a
transcript feed for OpenCode or Pydantic AI (neither writes a transcript Moonphase can
read, so those sessions show the terminal and nothing else; Claude Code and Antigravity
both have one), usage, plan limits, search and summaries for Antigravity sessions
(Claude Code's only, so far), organization invites and role management UI.

## Installing it on a server

One command on your own machine, which does the rest over SSH — it asks for the
address, a username, and a key or password, and installs Docker on the way if
the machine has none:

```bash
curl -fsSL https://raw.githubusercontent.com/Co-Engineering/moonphase/main/scripts/install-server.sh -o install-server.sh
sh install-server.sh
```

Or, on the server itself:

```bash
curl -fsSL https://raw.githubusercontent.com/Co-Engineering/moonphase/main/scripts/install.sh | sh
```

Either way there is nothing to configure: every secret is generated, and the
address, HTTPS and your first account are set up in the browser afterwards.

## Installing the app

One command on a computer:

```bash
# Linux and macOS
curl -fsSL https://raw.githubusercontent.com/Co-Engineering/moonphase/main/scripts/install-app.sh | sh
```

```powershell
# Windows, in PowerShell
irm https://raw.githubusercontent.com/Co-Engineering/moonphase/main/scripts/install-app.ps1 | iex
```

On a phone there is no store download: open your Moonphase address and add it to
the home screen — Share → **Add to Home Screen** on iOS, ⋮ → **Install app** on
Android. The app is served by your own instance, so it is always the same
version as the server it talks to.

Full instructions, including what to do about the unsigned builds on macOS and
Windows, are in [installing the app](https://co-engineering.github.io/moonphase/getting-started/app/).

Then **Settings → Notifications → Enable**, and you get a push whenever one of
your sessions starts waiting for you. Notifications go to the person who owns
the session and nobody else — someone watching a colleague's agent cannot
answer its questions, so waking them would be noise.

**Phones need HTTPS.** Service workers and push are only available in a secure
context, so a phone pointed at `http://192.168.1.x:8471` will not be able to
install the app or receive anything, and browsers say very little about why.
Give the instance a domain during setup and the certificate arrives on its own;
a Tailscale HTTPS address or a Cloudflare tunnel work too. `localhost` is
exempt, which is why it works on the machine running it.

## Sharing

Two ways to give someone access, both from the **Share** button on a server or a project:

|                   | `Can view`                              | `Can use`                                        |
| ----------------- | --------------------------------------- | ------------------------------------------------ |
| **on a server**   | see the machine and how it is doing     | also create their own projects on it              |
| **on a project**  | watch the feed and terminal, read-only  | also type into it, answer prompts, start and stop |

Share by email. If they have not signed up yet the grant waits for them, so "share it and
tell them to register" works in that order.

A project someone creates on a server you lent them is **theirs** — their organization,
their Claude account, their transcript. You see that it exists and can reclaim the
resources; you do not get to read it. Shares never grant administration: only the owner
can bootstrap, test, delete, or decide who else gets in.

### Sessions are individual

Moonphase never starts your session on somebody else's Claude subscription. A session
belongs to one person, a project can hold several, and **you drive your own and may watch
anyone's**.

Each session gets its own `HOME` inside the container — its own credentials, settings,
history and git identity — and its own **git worktree** on branch `moonphase/<session>`.
So two people work the same repository without their agents overwriting each other, and
merging is ordinary git. Commits carry the right author. Moonphase never runs anyone's
work on somebody else's account.

Separate is not private. Every session in a project runs as the same Linux user, `dev`,
with passwordless `sudo`, on one tmux server and one network, so anyone who can use the
project, and any agent in it, can read the other sessions' credentials and type into
them. Share a project only with people you would trust with your account; see
[what a shared project does not separate](https://co-engineering.github.io/moonphase/guides/sharing/#what-a-shared-project-does-not-separate).

## Architecture

```
  phone ──┐
  laptop ──┼──►  ┌──────────────────────┐
  desktop ─┘     │  Moonphase backend   │ always on
                 │  FastAPI + Supabase  │
                 └──────────┬───────────┘
                            │ ssh (asyncssh)
              ┌─────────────┼─────────────┐
           srv-a          srv-b         srv-c
         ┌────────┐     ┌────────┐   ┌────────┐
         │ docker │     │ docker │   │ docker │
         │ proj×3 │     │ proj×1 │   │ proj×2 │
         └────────┘     └────────┘   └────────┘
```

The backend is the only component that holds SSH credentials and the only one that talks to
your servers. Clients are thin: they authenticate against GoTrue and stream terminals over
WebSocket.

Inside a project container, one long-lived `tmux` session is the single source of truth.
The desktop attaches to its real PTY; the (planned) phone client renders a readable feed
parsed from the harness's own session transcript and writes back with `tmux send-keys`, so
both surfaces drive the same session with no protocol drift.

**[Read the documentation →](https://co-engineering.github.io/moonphase/)**

Or locally:

```bash
pip install -r docs/requirements.txt
mkdocs serve
```

## Layout

```
apps/api        FastAPI backend — SSH, Docker orchestration, PTY bridge
apps/web        React + Vite + xterm.js frontend (also the future PWA)
apps/desktop    Electron shell around apps/web
infra/images    Container images projects run in
supabase        Migrations, RLS policies, local Supabase config
docker          Image, compose stack and schema bootstrap for self-hosting
docs            Documentation site (MkDocs Material)
```

## Quick start

Docker is the only requirement.

```bash
curl -fsSL https://raw.githubusercontent.com/Co-Engineering/moonphase/main/scripts/install.sh | sh
```

That generates every secret it needs and brings up four containers: Postgres, GoTrue for
sign-in, `ghcr.io/co-engineering/moonphase`, and Caddy putting all of it on one address. Open `http://127.0.0.1:8471` and create an account.

Set `MOONPHASE_BUILD=1` to build the image from source instead of pulling it.

To work on Moonphase itself — hot reload, the Electron shell, the test suites — you also
need Node 20+, pnpm, uv and the Supabase CLI:

```bash
cp .env.example .env
./scripts/dev.sh
```

That boots Supabase, applies migrations, starts the API on `:8471` and Vite on `:8472`,
then opens the Electron shell. Full instructions and the self-host path are in the
[documentation](https://co-engineering.github.io/moonphase/getting-started/installation/).

## License

See [LICENSE](LICENSE).
