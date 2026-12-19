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
