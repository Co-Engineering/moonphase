# Sharing

Two ways to give someone access, both from the **Share** button on a server or a project.

|                  | `Can view`                             | `Can use`                                        |
| ---------------- | -------------------------------------- | ------------------------------------------------ |
| **on a server**  | see the machine and how it is doing    | also create their own projects on it              |
| **on a project** | watch the feed and terminal, read-only | also type into it, answer prompts, start and stop |

Share by email. If they have not signed up yet the grant waits for them, so *"share it
and tell them to register"* works in that order.

## Sessions stay individual

This is the part people expect to work differently, so it is worth stating plainly:

**Moonphase never starts your session on somebody else's Claude subscription.**

A session belongs to one person. A project can hold several. You drive your own and may
watch anyone's.

Each session gets:

- its own `HOME` inside the container — credentials, settings, history, git identity
- its own **git worktree**, on branch `moonphase/<session>`

So two people work the same repository without their agents overwriting each other,
merging is ordinary git, and commits carry the right author. Moonphase never runs anyone's
work on somebody else's account.

In Moonphase, someone else's session is read-only for you, and the interface says so
rather than swallowing your keystrokes:

> **Read-only** — this is *alice*'s session. It runs on their Claude account, so only
> they can type into it. You can watch it live.
>
> **[Start my own session]**

That refusal comes from Moonphase. Inside the container there is no wall that enforces
it, as the next section explains.

## What a shared project does not separate

!!! danger "Everyone who can use a project can reach every session in it"
    All sessions in a project run in one container as the same Linux user, `dev`, and
    that user has passwordless `sudo`. They also share one tmux server and one network.

    So anyone who can use the project (its owner, a member of the organization it
    belongs to, or someone given **Can use**), and any agent running in it, can:

    - read every other session's `HOME`, including the Claude or Google sign-in, the
      API keys and the GitHub token stored there
    - type into another person's session with `tmux send-keys`. Their agent receives it
      as if they had typed it, and acts on their account.
    - reach anything another session is serving, such as a dev server or a database on
      `localhost`

    The separate `HOME`s stop sessions from overwriting each other's settings, history
    and git identity. They do not stop anyone from reading them, and file permissions
    cannot change that while every session is the same user with `sudo`.

**Put people who must not share credentials in separate projects.** Each project is a
container of its own, with its own files, processes and tmux server. Share a project
only with people you would trust with your Claude account, and keep in mind that
anything you give one session, every session in that project can read.

People with **Can view** only watch. Moonphase gives them no way to type into the
container, so this does not apply to them.

Separate projects on the same server still share a network. Moonphase starts every
project's container on Docker's default network, where containers on one machine can
reach each other, so a dev server, a database or an agent's own server that listens on
all addresses in your project can be reached from every other project on that server.
People who must not reach each other's services need different servers, and neither
should have a shell on the other's: whoever does can look inside every container on it.

## A project on a lent server is theirs

If you lend someone a server and they create a project on it, that project is **theirs** —
their organization, their Claude account, their transcript.

You see that it exists and can reclaim the resources. You do not get to read it.

## Shares never grant administration

Only the owner can bootstrap a server, test it, delete it, or decide who else gets in.
There is no share level that lets someone hand out further access.

## Access levels

What the UI calls *Can view* and *Can use* resolves in the database to one of four levels,
computed in SQL rather than in application code:

| Level   | Means                                                            |
| ------- | ---------------------------------------------------------------- |
| `admin` | Everything, including deleting it and managing its shares         |
| `write` | Use it: start, stop, type into it, create projects on it          |
| `read`  | Watch it                                                         |
| `host`  | You own the machine a project runs on, but not the project        |

`host` is deliberately not on the same scale as the others. Owning the metal gets you the
right to reclaim resources and nothing else.

Every one of these is enforced by row-level security policies, not by the API. A bug in a
route handler cannot widen them — see [the security model](../concepts/security.md).
