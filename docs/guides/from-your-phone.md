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

Turn it on **on each device** you want notified: a phone and a tablet are separate, and
the switch in Settings shows only the device you are holding. Signing out takes that
device off the list, so a phone you hand back stops showing your questions. Sign back
in on it and notifications come back on their own. Turning them off in Settings is the
one way to keep them off.

If you left without signing out (your sign-in ran out, say) and someone else signs in on
that device, your notifications there end as soon as they open the app. They do not get
notifications in your place: each person turns them on for themselves.

### What a notification says

Each session gets its own notification, titled with the project and the session, such
as **landing-page · fix-login needs you**. A newer one about the same session replaces
the older one, and never another session's.

| Kind | Buzzes again when it replaces an older one | Delivered to a phone that was offline for up to |
| ---- | ---- | ---- |
| Needs you (a question) | Yes | 4 hours |
| Finished | No | 15 minutes |
| Plan limit warning | Yes | Until the limit resets, at most 12 hours |

A question that reaches you late says so: **Was waiting 3h ago.** in front of the
question, because the session may well still be waiting. A "finished" older than a
quarter of an hour is dropped, since by then you would rather open the app than be
told.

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

The home-screen icon carries a count of the notifications about your sessions that are
still in the shade. It is derived from the notification shade rather than counted in the
service worker, because a service worker is stopped and restarted at the browser's
discretion and any total it kept would be wrong by morning. A plan limit warning is not
counted: it is not something waiting for you.

Opening the app, or switching back to it, tidies the shade first. A question you have
already answered, a "finished" you can now see in the sidebar, anything about a session
that has since been closed or stopped, and the test notification from Settings are
cleared, and the count is what is left: the questions that are still waiting. A plan
limit warning stays until you dismiss it.

## The feed, not the terminal

On a narrow screen Moonphase defaults to the **Feed** rather than the terminal. That is
not only about readability: attaching a terminal would drag the shared `tmux` window down
to phone width, and your desktop would find its session had shrunk.

The feed writes back into the same session, so you lose nothing but the ability to do
something unusual.

While the agent works, the message box says *Claude is working…*. When its screen has
stayed still for about 45 seconds with no question on it, the session counts as finished
and the box goes back to *Send a message*. That is the same rule that turns the
sidebar's dot grey and sends the "finished" notification.

### Staying live

The dot beside **Send** is lit while the feed is streaming. When the connection drops,
because the phone slept or moved from Wi-Fi to mobile data, the feed reconnects on its
own. It does so at once when you come back to the app or the network returns, and it
checks every ten seconds that the connection is still answering, so one that died
silently while the phone was locked is replaced rather than trusted. If the connection
stays down for more than a moment, the feed checks for updates every few seconds and
says *Live updates unavailable*. It goes live again as soon as the connection is back.

If Moonphase itself cannot reach the project's server, the feed waits a little longer
between each try, up to half a minute, rather than asking every second. A desktop app
connected to a Moonphase server older than the app does not run the ten-second check,
because those servers end the feed when asked; it still reconnects when the connection
drops or you come back to the app.

### Drafts

A message you have started but not sent stays in the box. Each session keeps its own, on
that device, so switching sessions, flipping to the Terminal or the phone closing the app
in the background does not lose it. Sending it clears it. Tapping an answer to a question
does not.

Signing out forgets every draft on the device, so the next person to sign in on a shared
computer does not find yours. A session shared with you to watch never shows a draft.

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

## Stop the agent

While your agent is working, a **Stop** button sits next to **Send**. It does what
pressing Esc in the terminal does: Claude Code or Antigravity stops what it is doing
and waits for your next message. It says **Stopping…** until Moonphase sees the
terminal go still, and then goes. It comes back when the agent starts working again.
If the agent is still going ten seconds later, you can press it again.

Stop is only there when Esc would really stop something:

- **Not while a question is showing.** Esc there is an answer ("No"), so answer the
  question instead.
- **Not once the agent has finished.** Stop shows only while the terminal is changing,
  and goes a few seconds after it stops. Moonphase also checks that the terminal is
  still changing right before it presses anything, so a turn that ends as you tap is
  left alone.
- **Once every few seconds.** Two presses of Esc close together on an idle Claude Code
  open its rewind menu, so a second Stop is refused while the first is on its way, and
  for three seconds after it.
- **Only on your own sessions**, like everything else that types into one.
- **Not for OpenCode or Pydantic AI.** Moonphase does not know which key stops them,
  so it shows no button. Open the terminal to stop those.

When the feed says **Not live** and checks for updates every few seconds instead, it
cannot see the terminal change, so Stop follows the session's status. That can show
it for up to a minute after the agent finishes; pressing it then does nothing but
say there is nothing to stop.

## Send a photo

The **+** button next to the message box opens your photo library or camera. Pick or take
a picture and it uploads straight into the session — a screenshot of an error, a photo of
a whiteboard, a screen you cannot easily copy text from.

The image lands with your next message, so Claude sees it exactly as if you had dropped
the file into the terminal yourself and typed a note alongside it.

## In your pocket

While the app is in the background, or its tab is hidden, it stops asking the server for
updates — the session list, the diff, usage — and asks once as soon as you come back, so
what you see is current rather than as old as the time you were away. Notifications still
arrive in the meantime, because they are pushed to the phone rather than fetched by the
app.

The one exception is the sound alert. With it turned on in Settings, the session list
keeps refreshing while the window is hidden, since the sound is how you hear that a
session is waiting when you are not looking, and in the desktop app, which has no push
notifications, it is the only thing that tells you.

What the server does send is compressed, and a [Changes](reviewing-changes.md) view left
open while the agent sits idle sends a few bytes per refresh rather than the whole diff
again.
