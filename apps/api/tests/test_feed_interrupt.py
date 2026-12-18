"""Stopping an agent from the feed, without pressing Esc where it means something else.

Esc is how a person stops Claude Code or agy mid-turn, and the feed's Stop
button presses it for them. But the same key answers "No" to a permission
prompt, and two of them close together on an idle Claude Code open its rewind
menu. So a Stop goes only to a session that is working and asking nothing,
one every few seconds at most, and only from the person whose session it is.

No container here: a fake stands in for `docker exec`, shows a pane (or a
series of them, one per read) and records each tmux command — which is what
is under test: whether an Escape is sent. The agy panes are the captures from
the shipped 1.4.3 under fixtures/antigravity/panes.

The tests turn the waits between reads down to nothing, so a "1.5 s" watch
here is a number of reads, not a time.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import HTTPException, WebSocketDisconnect

from moonphase import activity, docker_remote, queries, runtime, sessions, ssh
from moonphase import transcript as transcript_reader
from moonphase.auth import Principal
from moonphase.harness import available
from moonphase.harness import get as get_harness
from moonphase.routers import feed, feedsocket
from moonphase.runtime import Forbidden

AGY = get_harness("antigravity")
CLAUDE = get_harness("claude_code")
SESSION = sessions.DEFAULT_SESSION
PANES = Path(__file__).parent / "fixtures" / "antigravity" / "panes"

CAPTURE = ["tmux", "capture-pane", "-p", "-t", SESSION, "-S", "-80"]
ESCAPE = ["tmux", "send-keys", "-t", SESSION, "Escape"]


def _pane(name: str) -> str:
    return (PANES / f"{name}.txt").read_text()


# A working agy read three times: only the spinner frame differs, and it
# comes round again.
AGY_BUSY = [_pane("busy-120"), _pane("busy2-120"), _pane("busy-120")]
AGY_IDLE = _pane("idle-120")
AGY_PERMISSION = _pane("permission-120")

CLAUDE_PERMISSION = """
⏺ Bash(rm -rf build)

 Do you want to proceed?
 ❯ 1. Yes
   2. No, tell Claude what to do differently

 Esc to cancel
"""

# Claude Code at work: the spinner's glyph and its clock move on every redraw.
CLAUDE_WORKING = [
    "⏺ Reading the tests\n\n✻ Pondering… (3s · esc to interrupt)\n\n> \n",
    "⏺ Reading the tests\n\n✶ Pondering… (4s · esc to interrupt)\n\n> \n",
    "⏺ Reading the tests\n\n✳ Pondering… (5s · esc to interrupt)\n\n> \n",
]
# The same turn once an Escape has stopped it, and once it has ended by itself.
CLAUDE_STOPPED = (
    "⏺ Reading the tests\n  ⎿  Interrupted · What should Claude do instead?\n\n> \n"
)
CLAUDE_FINISHED = "⏺ Reading the tests\n\n⏺ All 41 tests pass.\n\n> \n"


class _Container:
    """Stands in for `docker exec`. Each pane read gets the next of `panes`,
    the last one for as long as it keeps being asked; once an Escape has gone,
    the next of `after` instead, when there is one. Every command is recorded.

    `hold`, when set, keeps the Escape from finishing until it is released: a
    docker exec that takes its time.
    """

    def __init__(self, panes: list[str], after: list[str] | None = None) -> None:
        self.panes = list(panes)
        self.after = list(after) if after else None
        self.calls: list[list[str]] = []
        self.hold: asyncio.Event | None = None

    async def exec_capture(
        self, _conn: Any, _container: str, command: list[str], **_: Any
    ) -> ssh.CommandResult:
        self.calls.append(list(command))
        if command == ESCAPE and self.hold is not None:
            await self.hold.wait()
        stdout = ""
        if command[:2] == ["tmux", "capture-pane"]:
            shown = self.after if self.after is not None and self.escapes else self.panes
            stdout = shown.pop(0) if len(shown) > 1 else shown[0]
        return ssh.CommandResult(exit_status=0, stdout=stdout, stderr="")

    @property
    def escapes(self) -> int:
        return sum(1 for call in self.calls if call == ESCAPE)


@pytest.fixture
def container(monkeypatch: pytest.MonkeyPatch):
    # The watch is about whether a pane changes between reads, not how long it
    # waits between them.
    monkeypatch.setattr(activity, "INTERRUPT_LOOK_SECONDS", 0)

    def showing(*panes: str, after: list[str] | None = None) -> _Container:
        fake = _Container(list(panes), after)
        monkeypatch.setattr(docker_remote, "exec_capture", fake.exec_capture)
        return fake

    return showing


# --- which harnesses offer a Stop -----------------------------------------------


def test_only_harnesses_whose_stop_key_is_known_offer_one() -> None:
    """Claude Code and agy are stopped with Escape. Nothing in this repository
    says what stops OpenCode or Pydantic AI's clai, and a guessed key lands in
    a working agent as input, so they offer no button."""
    keys = {harness.kind.value: harness.interrupt_keys() for harness in available()}

    assert keys == {
        "claude_code": ("Escape",),
        "opencode": (),
        "pydantic_ai": (),
        "antigravity": ("Escape",),
    }


def test_every_stop_key_is_one_moonphase_sends_by_name() -> None:
    """`send_key_names` refuses anything else, so a key outside its list
    would make every Stop fail."""
    for harness in available():
        assert set(harness.interrupt_keys()) <= sessions.KEY_NAMES, harness.kind


@pytest.mark.parametrize("name", ["busy-120", "busy2-120", "busy-80"])
def test_agy_says_esc_cancels_while_it_works(name: str) -> None:
    """The evidence for agy's key, pinned: its own footer under the spinner."""
    footer = [line for line in _pane(name).splitlines() if line.strip()][-1]
    assert footer.startswith("esc to cancel")


@pytest.mark.parametrize("name", ["idle-120", "idle-80", "idle-after-turns-120"])
def test_agy_says_nothing_about_esc_once_it_is_done(name: str) -> None:
    footer = [line for line in _pane(name).splitlines() if line.strip()][-1]
    assert footer.startswith("? for shortcuts")


# --- when a Stop is sent ----------------------------------------------------------


@pytest.mark.parametrize(
    ("harness", "panes", "stopped"),
    [(AGY, AGY_BUSY, AGY_IDLE), (CLAUDE, CLAUDE_WORKING, CLAUDE_STOPPED)],
)
async def test_a_working_agent_is_sent_one_escape(container, harness, panes, stopped) -> None:
    """Two changes in a row, then the key; then two reads the same, the
    stopped agent's screen holding still."""
    fake = container(*panes, after=[stopped])

    landed = await activity.send_interrupt(None, "c", harness, session=SESSION)

    assert fake.calls == [CAPTURE, CAPTURE, CAPTURE, ESCAPE, CAPTURE, CAPTURE]
    assert landed is True


async def test_a_turn_that_ends_while_watched_is_not_sent_an_escape(container) -> None:
    """The spinner giving way to the final reply is a change too, but the
    last one: the pane holds still after it. An Escape sent on that change
    would reach an agent that had just stopped, and with an Esc of the
    person's own close by, open Claude Code's rewind menu."""
    fake = container(CLAUDE_WORKING[0], CLAUDE_FINISHED)

    with pytest.raises(activity.NotWorking):
        await activity.send_interrupt(None, "c", CLAUDE, session=SESSION)

    assert fake.escapes == 0


async def test_a_pane_that_moves_again_after_a_pause_is_working(container) -> None:
    """Only the latest changes count, so a redraw that paused for a read
    still gets its Stop once it is moving again."""
    w0, w1, w2 = CLAUDE_WORKING
    fake = container(w0, w1, w1, w2, w0)

    await activity.send_interrupt(None, "c", CLAUDE, session=SESSION)

    assert fake.escapes == 1


async def test_an_agent_still_moving_after_the_escape_is_not_said_to_have_stopped(
    container,
) -> None:
    """The key went, so nothing is raised; but the feed is not told the work
    is over while the screen says otherwise."""
    still_going = (CLAUDE_WORKING * activity.INTERRUPT_SETTLE_LOOKS)[
        : activity.INTERRUPT_SETTLE_LOOKS + 1
    ]
    fake = container(*CLAUDE_WORKING, after=still_going)

    landed = await activity.send_interrupt(None, "c", CLAUDE, session=SESSION)

    assert landed is False
    assert fake.escapes == 1


async def test_a_pane_that_cannot_be_read_after_the_escape_is_not_said_to_have_stopped(
    container, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The key has gone by then. A lost connection leaves only whether it
    landed unknown, so it is not an error for the Stop."""
    fake = container(*CLAUDE_WORKING)
    exec_capture = fake.exec_capture

    async def failing_after_the_escape(*args: Any, **kwargs: Any) -> ssh.CommandResult:
        if fake.escapes:
            raise ssh.SSHError("connection lost")
        return await exec_capture(*args, **kwargs)

    monkeypatch.setattr(docker_remote, "exec_capture", failing_after_the_escape)

    landed = await activity.send_interrupt(None, "c", CLAUDE, session=SESSION)

    assert landed is False
    assert fake.escapes == 1


async def test_an_agent_that_has_stopped_changing_is_not_sent_one(container) -> None:
    """A still pane is an agent that has finished, whatever the monitor's last
    sweep said. On Claude Code a stray Escape there is one half of the
    double Escape that opens the rewind menu."""
    fake = container(AGY_IDLE)

    with pytest.raises(activity.NotWorking):
        await activity.send_interrupt(None, "c", AGY, session=SESSION)

    assert fake.calls == [CAPTURE] * (1 + activity.INTERRUPT_LOOKS)


@pytest.mark.parametrize(
    ("harness", "pane"), [(AGY, AGY_PERMISSION), (CLAUDE, CLAUDE_PERMISSION)]
)
async def test_nothing_is_sent_while_a_question_is_showing(container, harness, pane) -> None:
    """Esc at a permission prompt is "No": stopping is not the person's
    answer to a question they have not been shown."""
    fake = container(pane)

    with pytest.raises(activity.AskingSomething):
        await activity.send_interrupt(None, "c", harness, session=SESSION)

    assert fake.calls == [CAPTURE]


async def test_a_question_that_appears_while_watching_stops_the_stop(container) -> None:
    """The pane changed, which would otherwise read as working — but what it
    changed to is a question."""
    fake = container(AGY_BUSY[0], AGY_PERMISSION)

    with pytest.raises(activity.AskingSomething):
        await activity.send_interrupt(None, "c", AGY, session=SESSION)

    assert fake.escapes == 0


async def test_a_pane_that_could_not_be_read_is_not_a_change(container) -> None:
    """A failed capture comes back empty. Taken for a change, it would send an
    Escape to an idle agent."""
    fake = container(AGY_IDLE, "", AGY_IDLE)

    with pytest.raises(activity.NotWorking):
        await activity.send_interrupt(None, "c", AGY, session=SESSION)

    assert fake.escapes == 0


async def test_a_session_with_nothing_on_screen_is_not_watched(container) -> None:
    fake = container("")

    with pytest.raises(activity.NotWorking):
        await activity.send_interrupt(None, "c", AGY, session=SESSION)

    assert fake.calls == [CAPTURE]


async def test_a_harness_without_a_known_key_is_never_sent_anything(container) -> None:
    fake = container(AGY_BUSY[0])

    with pytest.raises(activity.CannotInterrupt):
        await activity.send_interrupt(None, "c", get_harness("opencode"), session=SESSION)

    assert fake.calls == []


# --- through the route ------------------------------------------------------------


@dataclass
class _Context:
    harness: str
    container: str = "mp-stop"
    target: object = None
    project: dict[str, Any] = field(default_factory=lambda: {"status": "running"})


PRINCIPAL = Principal(user_id="u1", email=None, claims={"sub": "u1"})
PROJECT = uuid.uuid4()


@pytest.fixture(autouse=True)
def _no_earlier_stops():
    feed._interrupted_at.clear()
    yield
    feed._interrupted_at.clear()


@pytest.fixture
def project(monkeypatch: pytest.MonkeyPatch):
    """A session of the given harness, reachable without a database or SSH."""

    def of(kind: str, *, mine: bool = True) -> None:
        async def load_project_context(_claims: Any, _project_id: Any, **_: Any) -> _Context:
            return _Context(harness=kind)

        async def load_session_space(
            _claims: Any, _project_id: Any, _name: str
        ) -> tuple[Any, dict[str, Any]]:
            return (None, {"harness": kind, "is_mine": mine})

        async def get_pool(_target: Any) -> object:
            return object()

        monkeypatch.setattr(runtime, "load_project_context", load_project_context)
        monkeypatch.setattr(runtime, "load_session_space", load_session_space)
        monkeypatch.setattr(ssh.pool, "get", get_pool)

    return of


async def _stop() -> Any:
    return await feed.interrupt(PROJECT, session=None, principal=PRINCIPAL)


async def _until(condition: Callable[[], bool]) -> None:
    for _ in range(1000):
        if condition():
            return
        await asyncio.sleep(0)
    raise AssertionError("never happened")


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """The route's `time.monotonic()`, set by hand. Only the route's: the
    event loop keeps its own clock."""
    now = [1_000.0]
    monkeypatch.setattr(feed, "time", SimpleNamespace(monotonic=lambda: now[0]))
    return now


async def test_the_owner_stops_their_working_session(project, container) -> None:
    """And is told it stopped, which the feed needs to know sooner than the
    activity can say it."""
    project("claude_code")
    fake = container(*CLAUDE_WORKING, after=[CLAUDE_STOPPED])

    answer = await _stop()

    assert fake.escapes == 1
    assert answer.stopped is True


async def test_someone_elses_session_is_not_theirs_to_stop(project, container) -> None:
    """Watching a colleague's agent does not make it yours: it runs on their
    account, and a Stop is input as much as a typed message is."""
    project("claude_code", mine=False)
    fake = container(*CLAUDE_WORKING)

    with pytest.raises(Forbidden):
        await _stop()

    assert fake.calls == []


async def test_a_harness_without_a_stop_key_is_refused_before_anything_runs(
    project, container
) -> None:
    project("opencode")
    fake = container(*CLAUDE_WORKING)

    with pytest.raises(HTTPException) as caught:
        await _stop()

    assert caught.value.status_code == 409
    assert fake.calls == []


async def test_a_stop_while_a_question_shows_is_refused_as_a_conflict(project, container) -> None:
    project("claude_code")
    fake = container(CLAUDE_PERMISSION)

    with pytest.raises(HTTPException) as caught:
        await _stop()

    assert caught.value.status_code == 409
    assert "Do you want to proceed?" in caught.value.detail
    assert fake.escapes == 0


async def test_a_second_stop_within_seconds_is_refused(project, container) -> None:
    """A double tap, or the phone and the desktop both, must not become a
    double Escape: on an idle Claude Code that opens the rewind menu."""
    project("claude_code")
    fake = container(*CLAUDE_WORKING)

    await _stop()
    with pytest.raises(HTTPException) as caught:
        await _stop()

    assert caught.value.status_code == 429
    assert "Retry-After" in (caught.value.headers or {})
    assert fake.escapes == 1


async def test_a_stop_is_allowed_again_once_the_interval_has_passed(
    project, container, clock
) -> None:
    project("claude_code")
    # Each Stop reads the agent at work, then stopped and still.
    one_stop = [*CLAUDE_WORKING, CLAUDE_STOPPED, CLAUDE_STOPPED]
    fake = container(*one_stop, *one_stop)

    await _stop()
    clock[0] += feed.INTERRUPT_INTERVAL_SECONDS
    await _stop()

    assert fake.escapes == 2


async def test_a_stop_still_on_its_way_holds_off_the_next_however_long_it_takes(
    project, container, clock
) -> None:
    """The interval is counted from the key. A Stop held up on its way — a
    loaded host, an SSH reconnect — keeps the session until its key has gone;
    otherwise a second one, from the desktop or from a phone whose "Stopping…"
    gave up waiting, would arrive an interval after the first began, find no
    recent Stop and send its own Escape close behind."""
    project("claude_code")
    # Still at work throughout: the first Escape has not got there yet.
    fake = container(*CLAUDE_WORKING * 4)
    fake.hold = asyncio.Event()

    first = asyncio.create_task(_stop())
    await _until(lambda: fake.escapes == 1)
    clock[0] += feed.INTERRUPT_INTERVAL_SECONDS + 5

    with pytest.raises(HTTPException) as caught:
        await asyncio.wait_for(_stop(), timeout=5)
    assert caught.value.status_code == 429

    fake.hold.set()
    await first
    assert fake.escapes == 1


async def test_the_interval_is_counted_from_when_the_key_went(
    project, container, clock
) -> None:
    """Not from when it was asked for: two Escapes are close together by when
    they land, however long the first took to get there."""
    project("claude_code")
    fake = container(*CLAUDE_WORKING, after=[CLAUDE_STOPPED])
    fake.hold = asyncio.Event()

    first = asyncio.create_task(_stop())
    await _until(lambda: fake.escapes == 1)
    clock[0] += 10
    fake.hold.set()
    await first
    clock[0] += feed.INTERRUPT_INTERVAL_SECONDS - 1

    with pytest.raises(HTTPException) as caught:
        await _stop()

    assert caught.value.status_code == 429


async def test_a_stop_that_failed_on_its_way_still_holds_off_the_next(
    project, container, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When the connection drops, whether the Escape got there is unknown, so
    it is counted as sent."""
    project("claude_code")
    fake = container(*CLAUDE_WORKING)
    exec_capture = fake.exec_capture

    async def failing_on_the_escape(
        conn: Any, container_name: str, command: list[str], **kwargs: Any
    ) -> ssh.CommandResult:
        if command == ESCAPE:
            raise ssh.SSHError("connection lost")
        return await exec_capture(conn, container_name, command, **kwargs)

    monkeypatch.setattr(docker_remote, "exec_capture", failing_on_the_escape)

    with pytest.raises(HTTPException) as failed:
        await _stop()
    with pytest.raises(HTTPException) as next_one:
        await _stop()

    assert failed.value.status_code == 502
    assert next_one.value.status_code == 429


async def test_a_refused_stop_does_not_hold_up_the_next(project, container) -> None:
    """Nothing was pressed, so there is no Escape for a second one to pair
    with: a tap a moment later, once the agent is visibly working, goes."""
    project("claude_code")
    fake = container(CLAUDE_PERMISSION, *CLAUDE_WORKING)

    with pytest.raises(HTTPException) as caught:
        await _stop()
    assert caught.value.status_code == 409

    await _stop()

    assert fake.escapes == 1


async def test_two_stops_arriving_together_send_one_escape(project, container) -> None:
    """The second is refused while the first is still watching the pane,
    rather than both passing the checks and pressing Escape back to back."""
    project("claude_code")
    fake = container(*CLAUDE_WORKING)

    results = await asyncio.gather(_stop(), _stop(), return_exceptions=True)

    refused = [r for r in results if isinstance(r, HTTPException)]
    assert [r.status_code for r in refused] == [429]
    assert fake.escapes == 1


async def test_the_feed_says_whether_a_stop_can_be_offered(
    project, container, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The client shows the button only where the route could ever send it."""

    @dataclass
    class _Page:
        events: list[Any]
        cursor: str = ""
        available: bool = True

    async def read(*_: Any, **__: Any) -> _Page:
        return _Page(events=[])

    async def get_sessions(_conn: Any, _project_id: Any) -> list[dict[str, Any]]:
        return [{"tmux_session": SESSION, "activity": "working"}]

    @contextlib.asynccontextmanager
    async def user_session(_claims: Any):
        yield None

    monkeypatch.setattr(transcript_reader, "read", read)
    monkeypatch.setattr(queries, "get_sessions", get_sessions)
    monkeypatch.setattr(feed, "user_session", user_session)
    container(*CLAUDE_WORKING)

    offered = {}
    for kind in ("claude_code", "opencode"):
        project(kind)
        page = await feed.get_feed(PROJECT, session=None, cursor=None, principal=PRINCIPAL)
        offered[kind] = page.can_interrupt

    assert offered == {"claude_code": True, "opencode": False}


class _Socket:
    """Just enough of a WebSocket for the feed socket to open and close on."""

    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []

    async def accept(self) -> None:
        pass

    async def send_text(self, text: str) -> None:
        self.sent.append(json.loads(text))

    async def receive_text(self) -> str:
        raise WebSocketDisconnect()

    async def receive(self) -> dict[str, Any]:
        return {"type": "websocket.disconnect"}

    async def close(self, code: int = 1000) -> None:
        pass


async def test_the_live_feed_says_whether_a_stop_can_be_offered(
    project, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The socket is how the feed normally opens, so its first page has to
    carry the same answer as the polled one; without it the button never
    shows on the live feed at all."""

    @dataclass
    class _Page:
        events: list[Any]
        cursor: str = ""
        available: bool = True

    async def read(*_: Any, **__: Any) -> _Page:
        return _Page(events=[])

    async def streaming(*_: Any, **__: Any) -> None:
        await asyncio.Event().wait()

    monkeypatch.setattr(transcript_reader, "read", read)
    monkeypatch.setattr(feedsocket, "_stream_transcript", streaming)
    monkeypatch.setattr(feedsocket, "_stream_prompt", streaming)

    offered = {}
    for kind in ("claude_code", "opencode"):
        project(kind)
        socket = _Socket()
        await feedsocket.project_feed(
            socket,  # type: ignore[arg-type]
            PROJECT,
            session=SESSION,
            principal=PRINCIPAL,
        )
        page = next(message for message in socket.sent if message["type"] == "page")
        offered[kind] = page["can_interrupt"]

    assert offered == {"claude_code": True, "opencode": False}
