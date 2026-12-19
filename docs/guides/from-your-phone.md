# Working from your phone

The point of moving a session onto a server is that you can stop watching it. The point
of the notification is that you find out when that stops being safe.

This page is about what a phone is *for* here. Getting the app onto one is
[installing the app](../getting-started/app.md#on-a-phone) — two taps, no store
download.

Two things have to be true before any of the below works, and both are covered
there: the app is on your **home screen**, and your instance is on **HTTPS**.
iOS will not deliver a push to a Safari tab, and no browser will deliver one over
plain HTTP.

## Turn on notifications

**Settings → Notifications → Enable.**

You get a push whenever one of your sessions starts waiting for you.

Notifications go to the person who owns the session and nobody else. Someone watching a
colleague's agent cannot answer its questions — it runs on the colleague's account — so
waking them would be noise, and the useful signal drowns quickly.

## Answer without opening anything

Tapping the notification lands you on the home screen, where the waiting question is
already parsed into buttons:

> **fresh-demo** · oliver-test
>
> Do you want to proceed?
>
> `1` Yes    `2` No, tell Claude what to do differently
>
> *Show the last few lines*

Tap an option and it goes straight into the same `tmux` session your desktop is attached
to. If the prompt could not be parsed into options you get a text box instead.

!!! tip "Look before you approve"
    **Show the last few lines** expands the terminal output that led to the question.
    Approving a permission prompt without seeing what it is about is how you approve the
    wrong thing, and a phone makes that easier, not harder.

## What the badge means

The home-screen icon carries a count of how many notifications are still unread. It is
derived from the notification shade rather than counted in the service worker, because a
service worker is stopped and restarted at the browser's discretion and any total it kept
would be wrong by morning.

## The feed, not the terminal

On a narrow screen Moonphase defaults to the **Feed** rather than the terminal. That is
not only about readability: attaching a terminal would drag the shared `tmux` window down
to phone width, and your desktop would find its session had shrunk.

The feed writes back into the same session, so you lose nothing but the ability to do
something unusual.

### What you see in it

- **Plans.** When Claude Code finishes planning and asks to start, the plan appears as a
  card: its first lines, **Expand plan** for the rest, and **Copy** to take the whole
  plan as markdown. Approve or reject it with the buttons under the question, as before.
- **Questions with options.** When Claude asks you to pick between options, the feed shows
  each question with every option and the explanation under it. The buttons under the
  question still do the answering; the card is there so you can read first. Once you
  have answered, the card marks what you picked.
- **Edits waiting for approval.** Under *Do you want to make this edit to auth.py?* you
  see that edit's change, and under Antigravity's *Accept this file edit?* or *Allow
  creation of this file?* the change it asks about. A diff appears only under a question
  about an edit, so a question about a command never carries an unrelated, older edit.
- **Commands you typed in the terminal** (`/compact`, `/model`, `! git status`) show as
  small chips, and what they printed is left out. **A compaction** shows as a line across
  the feed: above it, Claude has only a summary of the conversation to go on. Notes from
  Claude Code itself, like a background task finishing or *Interrupted*, appear in small
  italics.
- **Last asked**, pinned at the top, is the last thing you asked for, including a message
  you sent while Claude was still working. A command takes its place only when it carries
  a request Claude goes to work on, like `/goal fix the failing tests`. One that changes a
  setting (`/model opus`) or compacts the conversation does not, and neither do notes.

## Send a photo

The **+** button next to the message box opens your photo library or camera. Pick or take
a picture and it uploads straight into the session — a screenshot of an error, a photo of
a whiteboard, a screen you cannot easily copy text from.

The image lands with your next message, so Claude sees it exactly as if you had dropped
the file into the terminal yourself and typed a note alongside it.
