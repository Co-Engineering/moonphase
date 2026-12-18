# Moonphase

<p class="moonphase-lede">
Your coding agents live on servers you own, not on the laptop you need to close.
</p>

Moonphase is a self-hosted control plane for remote AI coding sessions. You add a server
over SSH, create a project, and Moonphase provisions an isolated Docker container with a
coding harness running inside a persistent `tmux` session.

Attach from your desktop. Detach by shutting the lid. Reattach from your phone on the
train. The session never noticed.

Installing it onto a server, from your own machine — it asks for the address and
a way in, and does the rest over SSH:

```bash
curl -fsSL https://raw.githubusercontent.com/Co-Engineering/moonphase/main/scripts/install-server.sh -o install-server.sh
sh install-server.sh
```

Or, run this **on** the machine itself:

```bash
curl -fsSL https://raw.githubusercontent.com/Co-Engineering/moonphase/main/scripts/install.sh | sh
```

Either way there is nothing to configure. Docker is installed if the machine has
none, every secret is generated, and the address, HTTPS and your first account
are set up in the browser afterwards.

[Installing on a server →](getting-started/server.md){ .md-button .md-button--primary }
[More ways to install →](getting-started/docker.md){ .md-button }

## Why

An agent that can work for an hour is only useful if you can leave it for an hour. On a
laptop you cannot: closing the lid kills the process, the SSH session, and the context it
had built up. So you sit and watch it, which is the thing it was supposed to save you.

Moving the session onto a server you own fixes that, and creates three new problems that
Moonphase is mostly about solving:

- **You stop knowing when it needs you.** So Moonphase watches every session and pushes a
  notification the moment one starts waiting — and lets you answer from the notification.
- **You stop knowing what it did.** So there is a plain-English summary, a diff of the
  branch, and a search across every transcript you own.
- **You lose your undo.** So there are save points: a button that saves where you are and
  a button that puts you back, where going back never destroys anything.

## What you get

<div class="moonphase-cards" markdown>

[<strong>Sessions that survive</strong><span>A detached tmux session per project. Attach, detach and reattach from anywhere; nothing restarts.</span>](concepts/sessions.md)

[<strong>Notifications that mean something</strong><span>Push when an agent starts waiting, answerable in one tap from your phone.</span>](guides/from-your-phone.md)

[<strong>Save points</strong><span>An undo button for people who do not use git. Going back never destroys anything.</span>](guides/save-points.md)

[<strong>Previews that actually work</strong><span>A window whose network is inside the container, so an app calling its own API just works.</span>](guides/previews.md)

[<strong>Real sharing</strong><span>Lend a server or a project. Each session runs on its own person's account, in a container everyone in the project shares.</span>](guides/sharing.md)

[<strong>Usage you can act on</strong><span>Tokens and spend counted from the harness's own transcripts, with limits and alerts.</span>](guides/usage-and-limits.md)

</div>

## How it fits together

```mermaid
flowchart TB
    phone["📱 Phone"] --> backend
    laptop["💻 Laptop"] --> backend
    desktop["🖥️ Desktop app"] --> backend

    backend["<b>Moonphase</b><br/>FastAPI · Postgres · GoTrue<br/><i>always on</i>"]

    backend -- ssh --> a["<b>srv-a</b><br/>docker · 3 projects"]
    backend -- ssh --> b["<b>srv-b</b><br/>docker · 1 project"]
    backend -- ssh --> c["<b>srv-c</b><br/>docker · 2 projects"]
```

The backend is the only component that holds SSH credentials and the only one that talks
to your servers. Clients are thin: they authenticate against GoTrue and stream terminals
over a WebSocket.

[Read the architecture →](concepts/architecture.md){ .md-button }

## Self-hosted first

You run the backend, you point it at machines you control, and your agents run on your
own Claude or Google account, or your own API key. Nothing about your code, your
transcripts or your credentials passes through anyone else — not because there is no
alternative, but because this is the arrangement Moonphase is built around.

That also means the security decisions are yours, and the
[security model](concepts/security.md) documents exactly where the boundaries are.

## Status

**v0.1** — the full chain works end to end, verified against real infrastructure rather
than mocks. See the [roadmap](roadmap.md) for what has landed and what is next.

---

<div class="moonphase-cards" markdown>

[<strong>Install it →</strong><span>One command, and Docker is the only requirement.</span>](getting-started/docker.md)

[<strong>Take the tour →</strong><span>Every screen, and what it is for.</span>](getting-started/tour.md)

[<strong>Configuration reference →</strong><span>Every environment variable, and what happens if you get it wrong.</span>](reference/configuration.md)

</div>
