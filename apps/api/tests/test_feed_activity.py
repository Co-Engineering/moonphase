"""What the Feed's live socket says the agent is doing.

The socket used to report "awaiting input" when a question parsed and
"working" otherwise, so a session that had finished an hour ago read "Claude
is working…" on the phone for as long as anyone looked. These pin the real
state: a pane that has gone still long enough is idle, the monitor's recent
reading carries over to a socket that has only just opened, and a pane that
stops changing is reported idle even though nothing new was captured.

The socket's own reader is here too, because the client's heartbeat depends on
it: a ping must be answered, not taken as the client going away. So is the
first page's say-so that pinging is safe, because a client may meet a server
from before the heartbeat.
"""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import pytest

from moonphase import activity
from moonphase.activity import IDLE_AFTER_SECONDS, ActivityState
from moonphase.harness import get as get_harness
from moonphase.routers import feedsocket
from moonphase.routers.feedsocket import (
    MONITOR_TRUSTED_FOR_SECONDS,
    _ActivityWatch,
    _read_client,
    _still_for_at_open,
)
from moonphase.transcript import TranscriptPage

CLAUDE = get_harness("claude_code")

FINISHED_PANE = """
⏺ Done. The refresh logic now retries once before failing.

╭──────────────────────────────────────────╮
│ >                                        │
╰──────────────────────────────────────────╯
"""

PERMISSION_PANE = """
⏺ Edit(src/auth.py)

 Do you want to make this edit to auth.py?
 ❯ 1. Yes
   2. No, tell Claude what to do differently

 Enter to confirm · Esc to cancel
"""

NOW = datetime(2026, 12, 18, 12, 0, tzinfo=UTC)


class _Clock:
    """A monotonic clock the test moves by hand."""

    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def _row(state: str, *, changed_ago: float, checked_ago: float | None) -> dict[str, Any]:
    return {
        "activity": state,
        "activity_at": NOW - timedelta(seconds=changed_ago),
        "checked_at": None if checked_ago is None else NOW - timedelta(seconds=checked_ago),
    }


# --- the monitor's reading, when a socket opens --------------------------------


def test_a_session_the_monitor_saw_go_idle_opens_as_idle() -> None:
    """The monitor writes idle only after the pane was still for the full
    threshold, so the socket starts from at least that much stillness and
    does not spend the first 45 seconds of a visit claiming work."""
    still_for = _still_for_at_open(_row("idle", changed_ago=10, checked_ago=5), NOW)
    assert still_for >= IDLE_AFTER_SECONDS + 10


def test_a_session_the_monitor_saw_working_has_been_still_since_it_last_changed() -> None:
    """`activity_at` is rewritten every time the monitor sees the pane change,
    so a working session has been still since at least then."""
    assert _still_for_at_open(_row("working", changed_ago=30, checked_ago=5), NOW) == 30


def test_a_reading_the_monitor_has_not_confirmed_lately_is_not_trusted() -> None:
    """Past two sweeps the monitor has not been able to look, and its last
    word is a guess, so the socket times stillness from scratch instead."""
    stale = MONITOR_TRUSTED_FOR_SECONDS + 60
    assert _still_for_at_open(_row("idle", changed_ago=stale, checked_ago=stale), NOW) == 0
    assert _still_for_at_open(_row("idle", changed_ago=600, checked_ago=None), NOW) == 0


def test_a_stopped_or_unknown_session_carries_nothing_over() -> None:
    for state in ("stopped", "unknown"):
        assert _still_for_at_open(_row(state, changed_ago=600, checked_ago=5), NOW) == 0


# --- judging the pane while the socket is open --------------------------------


def test_a_finished_session_reads_idle_on_the_first_look() -> None:
    """The bug this fixes: a finished session read "working" on the phone."""
    watch = _ActivityWatch(
        CLAUDE.activity_signals(), still_for=IDLE_AFTER_SECONDS + 10, clock=_Clock()
    )
    assert watch.observe(FINISHED_PANE, prompt_showing=False) is ActivityState.IDLE


def test_a_still_pane_becomes_idle_once_it_has_been_still_long_enough() -> None:
    """With nothing to carry over, a still pane is working until it has been
    still for the same time the monitor waits, and idle after."""
    clock = _Clock()
    watch = _ActivityWatch(CLAUDE.activity_signals(), clock=clock)
    assert watch.observe(FINISHED_PANE, prompt_showing=False) is ActivityState.WORKING
    clock.now += IDLE_AFTER_SECONDS - 1
    assert watch.observe(FINISHED_PANE, prompt_showing=False) is ActivityState.WORKING
    clock.now += 2
    assert watch.observe(FINISHED_PANE, prompt_showing=False) is ActivityState.IDLE


def test_a_pane_that_changes_is_working_and_starts_the_clock_again() -> None:
    """An idle reading the monitor carried over is corrected by the next
    sample that shows the agent redrawing its screen."""
    clock = _Clock()
    watch = _ActivityWatch(
        CLAUDE.activity_signals(), still_for=IDLE_AFTER_SECONDS + 10, clock=clock
    )
    assert watch.observe(FINISHED_PANE, prompt_showing=False) is ActivityState.IDLE

    clock.now += 1.5
    redrawn = FINISHED_PANE + "\n⏺ Running the tests again…\n"
    assert watch.observe(redrawn, prompt_showing=False) is ActivityState.WORKING

    # Still again, but only just: not idle until the full wait has passed.
    clock.now += 5
    assert watch.observe(redrawn, prompt_showing=False) is ActivityState.WORKING
    clock.now += IDLE_AFTER_SECONDS
    assert watch.observe(redrawn, prompt_showing=False) is ActivityState.IDLE


def test_a_question_on_screen_is_awaiting_input() -> None:
    watch = _ActivityWatch(CLAUDE.activity_signals(), clock=_Clock())
    assert watch.observe(PERMISSION_PANE, prompt_showing=True) is ActivityState.AWAITING_INPUT


def test_a_blank_capture_is_unknown_and_does_not_restart_the_clock() -> None:
    """A capture that came back empty says nothing about the agent, so it is
    reported as unknown and the pane's stillness carries on through it."""
    clock = _Clock()
    watch = _ActivityWatch(
        CLAUDE.activity_signals(), still_for=IDLE_AFTER_SECONDS + 10, clock=clock
    )
    assert watch.observe(FINISHED_PANE, prompt_showing=False) is ActivityState.IDLE
    clock.now += 1.5
    assert watch.observe("", prompt_showing=False) is ActivityState.UNKNOWN
    clock.now += 1.5
    assert watch.observe(FINISHED_PANE, prompt_showing=False) is ActivityState.IDLE


# --- the stream ------------------------------------------------------------------


class _Socket:
    """Collects what the stream pushes."""

    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []

    async def send_text(self, text: str) -> None:
        self.sent.append(json.loads(text))


async def _until(condition: Callable[[], bool], what: str, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        if time.monotonic() > deadline:
            raise AssertionError(f"timed out waiting for {what}")
        await asyncio.sleep(0.01)


async def test_the_stream_reports_idle_when_the_pane_goes_still(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Nothing on screen changes when an agent finishes, so a stream that
    pushed only on a changed pane would never say so. The new state is pushed
    on its own, with the pane exactly as it was."""
    async def capture(*_args: Any, **_kwargs: Any) -> str:
        return FINISHED_PANE

    monkeypatch.setattr(feedsocket.sessions, "capture_pane", capture)
    monkeypatch.setattr(feedsocket, "PANE_INTERVAL_SECONDS", 0.01)
    monkeypatch.setattr(activity, "IDLE_AFTER_SECONDS", 0.1)

    socket = _Socket()
    stream = asyncio.create_task(
        feedsocket._stream_prompt(socket, None, "container", CLAUDE, "main")
    )
    try:
        await _until(lambda: len(socket.sent) >= 2, "the idle push")
    finally:
        stream.cancel()
        with pytest.raises(asyncio.CancelledError):
            await stream

    assert [m["activity"] for m in socket.sent] == ["working", "idle"]
    assert all(m["type"] == "prompt" and m["prompt"] is None for m in socket.sent)
    # The Feed's Stop button takes a frame for the screen moving unless told
    # otherwise, and this screen never moved after the first look.
    assert [m["pane_changed"] for m in socket.sent] == [True, False]


async def test_the_stream_opens_with_the_state_the_monitor_left_it_in(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A phone opening a finished session sees it as finished at once."""
    async def capture(*_args: Any, **_kwargs: Any) -> str:
        return FINISHED_PANE

    monkeypatch.setattr(feedsocket.sessions, "capture_pane", capture)
    monkeypatch.setattr(feedsocket, "PANE_INTERVAL_SECONDS", 0.01)

    socket = _Socket()
    stream = asyncio.create_task(
        feedsocket._stream_prompt(
            socket, None, "container", CLAUDE, "main",
            still_for=_still_for_at_open(_row("idle", changed_ago=10, checked_ago=5), NOW),
        )
    )
    try:
        await _until(lambda: len(socket.sent) >= 1, "the first push")
        # Same pane, same state: nothing more to say.
        await asyncio.sleep(0.05)
    finally:
        stream.cancel()
        with pytest.raises(asyncio.CancelledError):
            await stream

    assert socket.sent == [
        {"type": "prompt", "prompt": None, "activity": "idle", "pane_changed": True}
    ]


async def test_the_stream_reports_a_question_as_awaiting_input(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def capture(*_args: Any, **_kwargs: Any) -> str:
        return PERMISSION_PANE

    monkeypatch.setattr(feedsocket.sessions, "capture_pane", capture)
    monkeypatch.setattr(feedsocket, "PANE_INTERVAL_SECONDS", 0.01)

    socket = _Socket()
    stream = asyncio.create_task(
        feedsocket._stream_prompt(socket, None, "container", CLAUDE, "main")
    )
    try:
        await _until(lambda: len(socket.sent) >= 1, "the first push")
    finally:
        stream.cancel()
        with pytest.raises(asyncio.CancelledError):
            await stream

    assert socket.sent[0]["activity"] == "awaiting_input"
    assert socket.sent[0]["prompt"]["question"]


# --- the reader --------------------------------------------------------------------


class _ClientSocket(_Socket):
    """Plays back what a client sends, then hangs up."""

    def __init__(self, incoming: list[dict[str, Any]]) -> None:
        super().__init__()
        self._incoming = list(incoming)

    async def receive(self) -> dict[str, Any]:
        if self._incoming:
            return self._incoming.pop(0)
        return {"type": "websocket.disconnect", "code": 1000}


async def test_a_ping_is_answered_rather_than_ending_the_feed() -> None:
    """The reader used to end the feed on the first thing the client sent, so
    the heartbeat would have torn down a healthy socket every ten seconds.
    Pings get a pong; anything unrecognised is ignored; only a disconnect
    ends it."""
    socket = _ClientSocket(
        [
            {"type": "websocket.receive", "text": json.dumps({"type": "ping"})},
            {"type": "websocket.receive", "text": "not json"},
            {"type": "websocket.receive", "text": json.dumps({"type": "something-else"})},
            {"type": "websocket.receive", "bytes": b"\x00"},
            {"type": "websocket.receive", "text": json.dumps({"type": "ping"})},
        ]
    )
    await asyncio.wait_for(_read_client(socket), timeout=1)
    assert socket.sent == [{"type": "pong"}, {"type": "pong"}]


# --- the page ----------------------------------------------------------------------


class _FeedSocket(_ClientSocket):
    """A client that is accepted, and hangs up as soon as it is read from."""

    def __init__(self) -> None:
        super().__init__([])
        self.closed_with: int | None = None

    async def accept(self) -> None:
        pass

    async def close(self, code: int = 1000) -> None:
        self.closed_with = code


async def test_the_first_page_tells_the_client_it_may_ping(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A server from before the heartbeat ends the feed on the first thing the
    client sends, and the desktop app carries its own copy of the web app, so
    a newer client can meet one. The client pings only once the page says it
    may, so a server that answers pings has to say so."""
    async def context(*_args: Any, **_kwargs: Any) -> SimpleNamespace:
        return SimpleNamespace(
            project={"status": "running"},
            harness="claude_code",
            target=None,
            container="container",
        )

    async def session_space(*_args: Any, **_kwargs: Any) -> tuple[object, dict[str, Any]]:
        return object(), {"harness": "claude_code"}

    async def connection(*_args: Any, **_kwargs: Any) -> None:
        return None

    async def read(*_args: Any, **_kwargs: Any) -> TranscriptPage:
        return TranscriptPage(cursor="c1")

    async def forever(*_args: Any, **_kwargs: Any) -> None:
        await asyncio.Event().wait()

    monkeypatch.setattr(feedsocket.runtime, "load_project_context", context)
    monkeypatch.setattr(feedsocket.runtime, "load_session_space", session_space)
    monkeypatch.setattr(feedsocket.ssh.pool, "get", connection)
    monkeypatch.setattr(feedsocket.transcript_reader, "read", read)
    monkeypatch.setattr(feedsocket, "_stream_transcript", forever)
    monkeypatch.setattr(feedsocket, "_stream_prompt", forever)

    socket = _FeedSocket()
    await asyncio.wait_for(
        feedsocket.project_feed(
            socket, uuid4(), session="main", principal=SimpleNamespace(claims={})
        ),
        timeout=1,
    )

    page = socket.sent[0]
    assert page["type"] == "page"
    assert page["cursor"] == "c1"
    assert page["heartbeat"] is True
