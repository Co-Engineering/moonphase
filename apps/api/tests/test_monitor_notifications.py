"""The monitor names the agent a notification is about.

The wording itself is pinned in test_activity.py. This is the wiring: the
monitor knows each session's harness from its project, and a notification
about an Antigravity session that said "Claude stopped working" would send
someone to look for the wrong thing. Further down: which session a push is
about, and how long a push service may hold it. No database: the monitor's
writes go to a stand-in, and what it would push is captured instead of sent.
"""

from __future__ import annotations

import contextlib
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from moonphase import activity
from moonphase import monitor as monitor_module
from moonphase.activity import ActivityState


class _Connection:
    async def execute(self, *_: Any, **__: Any) -> None:
        return None


@contextlib.asynccontextmanager
async def _service_session():
    yield _Connection()


async def _record_activity(_conn: Any, **_: Any) -> None:
    return None


def _row(harness: str) -> dict[str, Any]:
    return {
        "id": "p1", "org_id": "o1", "name": "landing-page", "harness": harness,
        "session_id": "s1", "tmux_session": "moonphase", "user_id": "u1",
        "activity": "working", "pane_digest": "before", "notified_state": None,
    }


@pytest.mark.parametrize(
    ("harness", "state", "body"),
    [
        ("antigravity", ActivityState.IDLE, "Antigravity stopped working."),
        ("antigravity", ActivityState.AWAITING_INPUT, "Antigravity is waiting for an answer."),
        ("opencode", ActivityState.IDLE, "OpenCode stopped working."),
        # Unchanged, word for word.
        ("claude_code", ActivityState.IDLE, "Claude stopped working."),
        ("claude_code", ActivityState.AWAITING_INPUT, "Claude is waiting for an answer."),
    ],
)
async def test_a_notification_names_the_sessions_own_agent(
    monkeypatch: pytest.MonkeyPatch, harness: str, state: ActivityState, body: str
) -> None:
    monkeypatch.setattr(monitor_module, "service_session", _service_session)
    monkeypatch.setattr(monitor_module, "_record_activity", _record_activity)
    pushed: list[tuple[str, str]] = []

    async def notify(_row: Any, title: str, text: str, **_: Any) -> None:
        pushed.append((title, text))

    monitor = monitor_module.SessionMonitor()
    monitor._notify = notify  # type: ignore[method-assign]

    # No detail: the question could not be read off the screen, so the body
    # falls back to naming who is waiting.
    await monitor._settle(_row(harness), activity.Snapshot(state=state, digest="after"))

    assert len(pushed) == 1
    assert pushed[0][1] == body


# --- what is pushed, per session -------------------------------------------------


@pytest.fixture
def captured(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    """Every push.send the monitor makes, to one subscribed device."""
    monkeypatch.setattr(monitor_module, "service_session", _service_session)
    monkeypatch.setattr(monitor_module, "_record_activity", _record_activity)
    monkeypatch.setattr(monitor_module.push, "configured", lambda: True)

    async def subscriptions(_conn: Any, _user_id: Any) -> list[dict[str, str]]:
        return [{"endpoint": "https://fcm.googleapis.com/x", "p256dh": "p", "auth": "a"}]

    monkeypatch.setattr(monitor_module, "_subscriptions_for_session", subscriptions)
    calls: list[dict[str, Any]] = []

    async def send(_subscription: Any, **kwargs: Any) -> Any:
        calls.append(kwargs)
        return monitor_module.push.SendResult(delivered=True, alive=True)

    monkeypatch.setattr(monitor_module.push, "send", send)
    return calls


async def test_two_sessions_in_one_project_never_replace_each_others_notification(
    captured: list[dict[str, Any]],
) -> None:
    """The tag used to be the project's, so session B finishing replaced
    session A's question in the shade, and tapping it opened B while A sat
    waiting. A tag and a push topic per session keep them apart."""
    monitor = monitor_module.SessionMonitor()
    first = {**_row("claude_code"), "session_id": "s1", "tmux_session": "alice"}
    second = {**_row("claude_code"), "session_id": "s2", "tmux_session": "alice-2"}

    await monitor._settle(first, activity.Snapshot(state=ActivityState.AWAITING_INPUT, digest="a"))
    await monitor._settle(second, activity.Snapshot(state=ActivityState.IDLE, digest="b"))

    assert [c["tag"] for c in captured] == ["moonphase-session-s1", "moonphase-session-s2"]
    assert captured[0]["topic"] != captured[1]["topic"]
    assert [c["session"] for c in captured] == ["s1", "s2"]
    # Still the deep link to the right session.
    assert captured[0]["url"].endswith("session=alice")


async def test_a_sessions_newer_state_replaces_its_older_one(
    captured: list[dict[str, Any]],
) -> None:
    """Same session, same tag and topic: its "finished" replaces its own
    question rather than stacking under it."""
    monitor = monitor_module.SessionMonitor()
    row = _row("claude_code")

    await monitor._settle(row, activity.Snapshot(state=ActivityState.AWAITING_INPUT, digest="a"))
    await monitor._settle(row, activity.Snapshot(state=ActivityState.IDLE, digest="b"))

    assert captured[0]["tag"] == captured[1]["tag"]
    assert captured[0]["topic"] == captured[1]["topic"]
    assert [c["kind"] for c in captured] == ["awaiting_input", "idle"]


async def test_the_title_names_the_session_by_its_display_name(
    captured: list[dict[str, Any]],
) -> None:
    """The project alone does not say which of its sessions to open."""
    monitor = monitor_module.SessionMonitor()
    named = {**_row("claude_code"), "display_name": "Fix the login"}

    await monitor._settle(named, activity.Snapshot(state=ActivityState.AWAITING_INPUT, digest="a"))
    await monitor._settle(
        _row("claude_code"), activity.Snapshot(state=ActivityState.IDLE, digest="b")
    )

    assert captured[0]["title"] == "landing-page · Fix the login needs you"
    # Never renamed: the tmux name is what the app shows for it too.
    assert captured[1]["title"] == "landing-page · moonphase finished"


async def test_a_budget_warning_is_kept_until_the_window_resets(
    captured: list[dict[str, Any]],
) -> None:
    """A phone that is offline when the warning goes out should still get it
    while it is true, and not after."""
    monitor = monitor_module.SessionMonitor()
    resets_at = datetime.now(UTC) + timedelta(hours=2)

    await monitor._push_budget(_Connection(), "u1", 80.0, "5-hour", resets_at)

    delivery = captured[0]["delivery"]
    assert delivery.urgency == "normal"
    assert 2 * 3600 - 60 <= delivery.ttl <= 2 * 3600
