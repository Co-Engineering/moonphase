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
"""

from __future__ import annotations

import asyncio
import contextlib
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pytest
from fastapi import HTTPException

from moonphase import activity, docker_remote, queries, runtime, sessions, ssh
from moonphase import transcript as transcript_reader
from moonphase.auth import Principal
from moonphase.harness import available
from moonphase.harness import get as get_harness
from moonphase.routers import feed
from moonphase.runtime import Forbidden

AGY = get_harness("antigravity")
CLAUDE = get_harness("claude_code")
SESSION = sessions.DEFAULT_SESSION
PANES = Path(__file__).parent / "fixtures" / "antigravity" / "panes"

CAPTURE = ["tmux", "capture-pane", "-p", "-t", SESSION, "-S", "-80"]
ESCAPE = ["tmux", "send-keys", "-t", SESSION, "Escape"]


def _pane(name: str) -> str:
    return (PANES / f"{name}.txt").read_text()


# Two reads of a working agy a second apart: only the spinner frame differs.
AGY_BUSY = [_pane("busy-120"), _pane("busy2-120")]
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
]


class _Container:
    """Stands in for `docker exec`. Each pane read gets the next of `panes`,
    the last one for as long as it keeps being asked; every command is
    recorded."""

    def __init__(self, panes: list[str]) -> None:
        self.panes = list(panes)
        self.calls: list[list[str]] = []

    async def exec_capture(
        self, _conn: Any, _container: str, command: list[str], **_: Any
    ) -> ssh.CommandResult:
        self.calls.append(list(command))
        stdout = ""
        if command[:2] == ["tmux", "capture-pane"]:
            stdout = self.panes.pop(0) if len(self.panes) > 1 else self.panes[0]
        return ssh.CommandResult(exit_status=0, stdout=stdout, stderr="")

    @property
    def escapes(self) -> int:
        return sum(1 for call in self.calls if call == ESCAPE)


@pytest.fixture
def container(monkeypatch: pytest.MonkeyPatch):
    # The watch is about whether a pane changes between reads, not how long it
    # waits between them.
    monkeypatch.setattr(activity, "INTERRUPT_LOOK_SECONDS", 0)

    def showing(*panes: str) -> _Container:
        fake = _Container(list(panes))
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
    ("harness", "panes"), [(AGY, AGY_BUSY), (CLAUDE, CLAUDE_WORKING)]
)
async def test_a_working_agent_is_sent_one_escape(container, harness, panes) -> None:
    fake = container(*panes)

    await activity.send_interrupt(None, "c", harness, session=SESSION)

    assert fake.calls == [CAPTURE, CAPTURE, ESCAPE]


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


async def _stop() -> None:
    await feed.interrupt(PROJECT, session=None, principal=PRINCIPAL)


async def test_the_owner_stops_their_working_session(project, container) -> None:
    project("claude_code")
    fake = container(*CLAUDE_WORKING)

    await _stop()

    assert fake.escapes == 1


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
    fake = container(*CLAUDE_WORKING, CLAUDE_WORKING[0], CLAUDE_WORKING[1])

    await _stop()
    with pytest.raises(HTTPException) as caught:
        await _stop()

    assert caught.value.status_code == 429
    assert "Retry-After" in (caught.value.headers or {})
    assert fake.escapes == 1


async def test_a_stop_is_allowed_again_once_the_interval_has_passed(project, container) -> None:
    project("claude_code")
    fake = container(*CLAUDE_WORKING, CLAUDE_WORKING[0], CLAUDE_WORKING[1])

    await _stop()
    key = (PROJECT, SESSION)
    feed._interrupted_at[key] -= feed.INTERRUPT_INTERVAL_SECONDS
    await _stop()

    assert fake.escapes == 2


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
