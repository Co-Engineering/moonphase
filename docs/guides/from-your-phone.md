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

## Send a photo

The **+** button next to the message box opens your photo library or camera. Pick or take
a picture and it uploads straight into the session — a screenshot of an error, a photo of
a whiteboard, a screen you cannot easily copy text from.

The image lands with your next message, so Claude sees it exactly as if you had dropped
the file into the terminal yourself and typed a note alongside it.
