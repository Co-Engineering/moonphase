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
