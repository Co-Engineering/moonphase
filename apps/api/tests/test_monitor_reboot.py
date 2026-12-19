"""A container that comes back from a reboot with nothing running in it.

The restart policy brings the container itself back, but tmux — and every
agent's conversation with it — does not survive that. Previously this was
purely informational ("Resume a session to pick it back up"); the monitor now
attempts the same `--continue` resume the button would, one session at a
time, so a reboot is invisible rather than an errand per session.
"""

from __future__ import annotations

import time
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from moonphase import monitor as monitor_module
from moonphase.activity import ActivitySignals
from moonphase.monitor import SessionMonitor
from moonphase.profile import WorkspaceProfile


class _Harness:
    def activity_signals(self) -> ActivitySignals:
        return ActivitySignals(prompt_patterns=[], busy_patterns=[])


class _NullSession:
    async def __aenter__(self):
        class _Conn:
            async def execute(self, *args: Any, **kwargs: Any) -> None:
                return None

        return _Conn()

    async def __aexit__(self, *exc: Any) -> bool:
        return False


class _Running:
    state = "running"


def _row(session: str, *, user_id: str | None = "u1") -> dict[str, Any]:
    return {
        "id": "proj-1", "org_id": "o1", "name": "alpha", "server_id": "srv-1",
        "harness": "claude_code", "container_name": "c-alpha",
        "session_id": f"c-alpha:{session}", "tmux_session": session,
        "user_id": user_id, "home_dir": f"/home/dev/sessions/{session}",
        "workdir": f"/home/dev/sessions/{session}/work",
        "activity": "working", "pane_digest": "same", "notified_state": None,
    }


def _authed_profile() -> WorkspaceProfile:
    from moonphase.harness import HarnessAuthMode, HarnessCredential

    return WorkspaceProfile(
        org_id="o1",
        harness_credential=HarnessCredential(mode=HarnessAuthMode.API_KEY, api_key="sk-x"),
    )


@pytest.fixture
def monitor(monkeypatch):
    async def fake_inspect(_conn, _container):
        return _Running()

    async def empty_panes(_conn, _container, **kw):
        return {}

    monkeypatch.setattr("moonphase.monitor.service_session", lambda: _NullSession())
    monkeypatch.setattr("moonphase.monitor.docker_remote.inspect", fake_inspect)
    monkeypatch.setattr("moonphase.monitor.sessions.capture_all_panes", empty_panes)
    return SessionMonitor()


async def test_every_session_resumes_on_its_own(monitor, monkeypatch) -> None:
    resumed: list[dict[str, Any]] = []

    async def fake_org(_conn, _uid):
        return "o1"

    async def fake_project(_conn, _pid):
        return {"id": "proj-1"}

    async def fake_profile(*a, **k):
        return _authed_profile()

    async def fake_ensure(_conn, _container, **kwargs):
        resumed.append(kwargs)
        return False

    monkeypatch.setattr(
        "moonphase.monitor.queries.personal_org_id_for_user_privileged", fake_org
    )
    monkeypatch.setattr("moonphase.monitor.queries.get_project", fake_project)
    monkeypatch.setattr(
        "moonphase.monitor.runtime.load_session_profile_privileged", fake_profile
    )
    monkeypatch.setattr("moonphase.monitor.sessions.ensure_session", fake_ensure)

    group = [_row("one"), _row("two")]
    await monitor._check_container(object(), "c-alpha", group)

    assert {r["session"] for r in resumed} == {"one", "two"}
    assert all(r["resume"] is True for r in resumed)


async def test_a_session_that_already_has_a_pane_does_not_block_its_neighbour(
    monitor, monkeypatch
) -> None:
    """The exact bug this was fixed for.

    Auto-resume used to trigger only when *every* pane in the container was
    gone. Opening one session's terminal after a restart recreates that one
    tmux pane (with a fresh conversation, since a plain attach did not pass
    `resume`) — which was enough to make the container look already-resumed
    and permanently cancel auto-resume for every session someone had not
    opened yet.
    """

    async def one_pane_already_back(_conn, _container, **kw):
        return {"one": "a live pane"}

    monkeypatch.setattr(
        "moonphase.monitor.sessions.capture_all_panes", one_pane_already_back
    )
    monkeypatch.setattr(
        "moonphase.monitor.harness_registry.get", lambda kind: _Harness()
    )

    async def fake_org(_conn, _uid):
        return "o1"

    async def fake_project(_conn, _pid):
        return {"id": "proj-1"}

    async def fake_profile(*a, **k):
        return _authed_profile()

    resumed: list[str] = []

    async def fake_ensure(_conn, _container, *, session, **kwargs):
        resumed.append(session)
        return False

    monkeypatch.setattr(
        "moonphase.monitor.queries.personal_org_id_for_user_privileged", fake_org
    )
    monkeypatch.setattr("moonphase.monitor.queries.get_project", fake_project)
    monkeypatch.setattr(
        "moonphase.monitor.runtime.load_session_profile_privileged", fake_profile
    )
    monkeypatch.setattr("moonphase.monitor.sessions.ensure_session", fake_ensure)

    group = [_row("one"), _row("two")]
    await monitor._check_container(object(), "c-alpha", group)

    assert resumed == ["two"], (
        "the session that already has a pane must be left alone, and the one "
        "that is still missing must still be resumed"
    )


async def test_a_project_that_no_longer_exists_does_not_stop_its_neighbour(
    monitor, monkeypatch
) -> None:
    """One session's dangling reference must not sink the sweep for the rest."""

    async def fake_org(_conn, _uid):
        return "o1"

    async def fake_project(_conn, pid):
        return None if pid == "gone" else {"id": pid}

    async def fake_profile(*a, **k):
        return _authed_profile()

    resumed: list[str] = []

    async def fake_ensure(_conn, _container, *, session, **kwargs):
        resumed.append(session)
        return False

    monkeypatch.setattr(
        "moonphase.monitor.queries.personal_org_id_for_user_privileged", fake_org
    )
    monkeypatch.setattr("moonphase.monitor.queries.get_project", fake_project)
    monkeypatch.setattr(
        "moonphase.monitor.runtime.load_session_profile_privileged", fake_profile
    )
    monkeypatch.setattr("moonphase.monitor.sessions.ensure_session", fake_ensure)

    ok_row = _row("healthy")
    broken_row = _row("orphaned")
    broken_row["id"] = "gone"

    result = await monitor._auto_resume(object(), "c-alpha", [ok_row, broken_row])

    assert resumed == ["healthy"]
    assert result == (1, 1)


async def test_a_session_with_no_owner_is_left_for_a_person(monitor, monkeypatch) -> None:
    """Pre-ownership sessions (shared home, no user_id) have no account to
    resume on — this must not raise, just count it as needing a manual resume."""
    called = False

    async def fake_ensure(*a, **k):
        nonlocal called
        called = True

    monkeypatch.setattr("moonphase.monitor.sessions.ensure_session", fake_ensure)

    result = await monitor._auto_resume(
        object(), "c-alpha", [_row("legacy", user_id=None)]
    )

    assert result == (0, 1)
    assert not called


async def test_a_credential_that_no_longer_authenticates_counts_as_failed(
    monitor, monkeypatch
) -> None:
    async def fake_org(_conn, _uid):
        return "o1"

    async def fake_project(_conn, _pid):
        return {"id": "proj-1"}

    async def fake_profile(*a, **k):
        # No harness_credential set — has_harness_auth is False.
        return WorkspaceProfile(org_id="o1")

    async def fake_ensure(*a, **k):
        raise AssertionError("must not attempt to resume without a credential")

    monkeypatch.setattr(
        "moonphase.monitor.queries.personal_org_id_for_user_privileged", fake_org
    )
    monkeypatch.setattr("moonphase.monitor.queries.get_project", fake_project)
    monkeypatch.setattr(
        "moonphase.monitor.runtime.load_session_profile_privileged", fake_profile
    )
    monkeypatch.setattr("moonphase.monitor.sessions.ensure_session", fake_ensure)

    result = await monitor._auto_resume(object(), "c-alpha", [_row("one")])
    assert result == (0, 1)


async def test_partial_recovery_says_so_in_the_status_detail(monitor, monkeypatch) -> None:
    recorded: dict[str, Any] = {}

    async def fake_reconcile(_self, row, *, status, detail):
        recorded["status"] = status
        recorded["detail"] = detail

    async def fake_auto_resume(_self, _conn, _container, _group):
        return (1, 1)

    monkeypatch.setattr(SessionMonitor, "_reconcile_project", fake_reconcile)
    monkeypatch.setattr(SessionMonitor, "_auto_resume", fake_auto_resume)

    await monitor._check_container(object(), "c-alpha", [_row("one"), _row("two")])

    assert recorded["status"] == "running"
    assert "1 of 2" in recorded["detail"]


async def test_full_recovery_clears_the_status_detail(monitor, monkeypatch) -> None:
    recorded: dict[str, Any] = {}

    async def fake_reconcile(_self, row, *, status, detail):
        recorded["status"] = status
        recorded["detail"] = detail

    async def fake_auto_resume(_self, _conn, _container, _group):
        return (2, 0)

    monkeypatch.setattr(SessionMonitor, "_reconcile_project", fake_reconcile)
    monkeypatch.setattr(SessionMonitor, "_auto_resume", fake_auto_resume)

    await monitor._check_container(object(), "c-alpha", [_row("one"), _row("two")])

    assert recorded["status"] == "running"
    assert recorded["detail"] is None


# ---------------------------------------------------------------------------
# Not retrying forever
#
# The condition that triggers auto-resume — running container, session rows,
# no panes — stays true for precisely the sessions that failed to come back.
# Without a backoff the monitor retries them every sweep: at a 20-second
# interval, one session whose owner revoked their credential becomes a few
# thousand pointless SSH round-trips a day, each one logged as a fresh
# failure.
# ---------------------------------------------------------------------------


def test_a_failed_resume_is_not_retried_on_the_very_next_sweep(monitor) -> None:
    assert monitor._resume_due("c-alpha") is True

    monitor._resume_attempted["c-alpha"] = time.monotonic()
    assert monitor._resume_due("c-alpha") is False


def test_the_backoff_expires(monitor) -> None:
    monitor._resume_attempted["c-alpha"] = (
        time.monotonic() - monitor_module.RESUME_RETRY_INTERVAL_SECONDS - 1
    )
    assert monitor._resume_due("c-alpha") is True


def test_a_container_that_never_failed_resumes_immediately(monitor) -> None:
    """A reboot has to be invisible, so a first attempt never waits."""
    assert monitor._resume_due("never-seen-before") is True


async def test_a_clean_resume_leaves_the_next_reboot_immediate(
    monitor, monkeypatch
) -> None:
    """Backoff is earned by failure, and must not outlive it.

    A container that failed once, waited out the backoff, then came back
    cleanly must not carry the old failure's clock into the next reboot.
    """
    monitor._resume_attempted["c-alpha"] = (
        time.monotonic() - monitor_module.RESUME_RETRY_INTERVAL_SECONDS - 1
    )

    async def fake_reconcile(_self, _row, *, status, detail):
        return None

    async def fake_auto_resume(_self, _conn, _container, _group):
        return (2, 0)

    monkeypatch.setattr(SessionMonitor, "_reconcile_project", fake_reconcile)
    monkeypatch.setattr(SessionMonitor, "_auto_resume", fake_auto_resume)

    await monitor._check_container(object(), "c-alpha", [_row("one")])

    assert monitor._resume_due("c-alpha") is True


async def test_a_failed_resume_starts_the_clock_through_a_real_sweep(
    monitor, monkeypatch
) -> None:
    async def fake_reconcile(_self, _row, *, status, detail):
        return None

    async def fake_auto_resume(_self, _conn, _container, _group):
        return (0, 1)

    monkeypatch.setattr(SessionMonitor, "_reconcile_project", fake_reconcile)
    monkeypatch.setattr(SessionMonitor, "_auto_resume", fake_auto_resume)

    await monitor._check_container(object(), "c-alpha", [_row("one")])

    assert monitor._resume_due("c-alpha") is False


async def test_each_session_resumes_on_its_own_harness(monitor, monkeypatch) -> None:
    """A project can run sessions on more than one harness. Resumed as the
    project's, an Antigravity session in a Claude Code project would come
    back as Claude Code, on a Claude account, in agy's HOME."""
    resumed: list[dict[str, Any]] = []
    profiled: list[str] = []

    async def fake_org(_conn, _uid):
        return "o1"

    async def fake_project(_conn, _pid):
        return {"id": "proj-1"}

    async def fake_profile(_org, _project, harness_kind, _session):
        profiled.append(harness_kind)
        return _authed_profile()

    async def fake_ensure(_conn, _container, **kwargs):
        resumed.append(kwargs)
        return False

    monkeypatch.setattr(
        "moonphase.monitor.queries.personal_org_id_for_user_privileged", fake_org
    )
    monkeypatch.setattr("moonphase.monitor.queries.get_project", fake_project)
    monkeypatch.setattr(
        "moonphase.monitor.runtime.load_session_profile_privileged", fake_profile
    )
    monkeypatch.setattr("moonphase.monitor.sessions.ensure_session", fake_ensure)

    group = [_row("claude"), {**_row("gravity"), "harness": "antigravity"}]
    await monitor._check_container(object(), "c-alpha", group)

    assert {r["session"]: r["harness_kind"] for r in resumed} == {
        "claude": "claude_code",
        "gravity": "antigravity",
    }
    assert sorted(profiled) == ["antigravity", "claude_code"]


def test_the_sweep_reads_each_sessions_own_harness() -> None:
    """Every per-session use above reads `harness` off these rows."""
    import inspect

    source = inspect.getsource(monitor_module._running_projects)
    assert "s.harness" in source
    assert "p.harness" not in source


# ---------------------------------------------------------------------------
# Carrying on after the restart
#
# `--continue` reopens the conversation and then waits, so an agent that was
# halfway through something sits idle until someone notices. A person can ask
# for it to be told to carry on instead: once, when it was working as it went
# away not long ago, and only when its input box is back, empty, and still the
# same a sweep later, so the words reach the agent and nobody else is there.
# ---------------------------------------------------------------------------

READY = """\
⏺ Reading the migration again.
────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────
  ? for shortcuts
"""

STARTING = """\
 ▐▛███▜▌   Claude Code
 Resuming conversation…
"""

DRAFTED = """\
⏺ Reading the migration again.
────────────────────────────────────────────────────────────
❯ don't push yet
────────────────────────────────────────────────────────────
  ? for shortcuts
"""

ANSWERED = """\
⏺ Reading the migration again.

> what's left?

⏺ Only the push.
────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────
  ? for shortcuts
"""

ASKING = """\
 This session is 2h old and 140k tokens.

 ❯ 1. Resume from summary
   2. Resume full session

 Enter to confirm · Esc to cancel
"""


def _continuing_profile(enabled: bool = True) -> WorkspaceProfile:
    profile = _authed_profile()
    profile.continue_after_restart = enabled
    return profile


def _working(session: str = "one", *, seen_ago: float = 30.0, **extra: Any) -> dict[str, Any]:
    """A session the last sweep before the restart saw working, `seen_ago` seconds ago."""
    return {
        **_row(session),
        "checked_at": datetime.now(UTC) - timedelta(seconds=seen_ago),
        **extra,
    }


class _Resumable:
    """What the fake resume path returns, and what was typed.

    Set `profile`, `created` and `fail` before a sweep, and read keystrokes
    from `sent`. `_sweep` queues what each read of the container's panes
    returns.
    """

    def __init__(self) -> None:
        self.profile = _continuing_profile()
        self.created = True
        self.fail = False
        self.panes: list[dict[str, str]] = []
        self.shown: dict[str, str] = {}
        # What one more look right before typing finds, when it is not what
        # the sweep itself read: someone who began typing in between.
        self.just_before: str | None = None
        self.sent: list[tuple[str, str]] = []


@pytest.fixture
def resumable(monkeypatch) -> _Resumable:
    control = _Resumable()

    async def fake_org(_conn, _uid):
        return "o1"

    async def fake_project(_conn, _pid):
        return {"id": "proj-1"}

    async def fake_profile(*a, **k):
        return control.profile

    async def fake_ensure(_conn, _container, **kwargs):
        if control.fail:
            raise RuntimeError("tmux could not start")
        return control.created

    async def next_panes(_conn, _container, **kw):
        control.shown = control.panes.pop(0) if control.panes else {}
        return control.shown

    async def one_pane(_conn, _container, *, session, lines=200):
        if control.just_before is not None:
            return control.just_before
        return control.shown.get(session, "")

    async def fake_send(_conn, _container, keys, *, session, enter=True):
        control.sent.append((session, keys))

    monkeypatch.setattr(
        "moonphase.monitor.queries.personal_org_id_for_user_privileged", fake_org
    )
    monkeypatch.setattr("moonphase.monitor.queries.get_project", fake_project)
    monkeypatch.setattr(
        "moonphase.monitor.runtime.load_session_profile_privileged", fake_profile
    )
    monkeypatch.setattr("moonphase.monitor.sessions.ensure_session", fake_ensure)
    monkeypatch.setattr("moonphase.monitor.sessions.capture_all_panes", next_panes)
    monkeypatch.setattr("moonphase.monitor.sessions.capture_pane", one_pane)
    monkeypatch.setattr("moonphase.monitor.sessions.send_keys", fake_send)
    return control


async def _sweep(monitor, resumable: _Resumable, row: dict[str, Any], *panes: dict) -> None:
    """One sweep of the container, each read of its panes returning the next of `panes`."""
    resumable.panes = list(panes)
    await monitor._check_container(object(), "c-alpha", [row])


async def _resumed_then_shown(monitor, resumable, row, *screens: str) -> None:
    """A sweep that finds the session gone and brings it back, then one per screen."""
    await _sweep(monitor, resumable, row, {}, {})
    for screen in screens:
        await _sweep(monitor, resumable, row, {"one": screen})


async def test_a_session_cut_off_mid_task_is_told_to_carry_on_once_it_is_ready(
    monitor, resumable
) -> None:
    """Nothing is typed while Claude Code is still starting, nor at the first
    sight of its input box; the sweep after that, finding the same screen,
    sends the one message, and no later sweep sends another."""
    await _resumed_then_shown(monitor, resumable, _working(), STARTING, READY)
    assert resumable.sent == []

    await _sweep(monitor, resumable, _working(), {"one": READY})
    await _sweep(monitor, resumable, _working(), {"one": READY})

    assert resumable.sent == [("one", monitor_module.CONTINUE_PROMPT)]


async def test_nothing_is_sent_unless_the_owner_turned_it_on(monitor, resumable) -> None:
    """Off by default: carrying on unattended is the person's call."""
    resumable.profile = _continuing_profile(enabled=False)

    await _resumed_then_shown(monitor, resumable, _working(), READY, READY, READY)

    assert resumable.sent == []


async def test_a_session_that_was_not_working_is_left_to_wait(monitor, resumable) -> None:
    """Finished, or waiting on a question: there is nothing to carry on with."""
    row = _working(activity="idle")

    await _resumed_then_shown(monitor, resumable, row, READY, READY, READY)

    assert resumable.sent == []


async def test_a_session_last_seen_working_long_ago_is_left_for_its_owner(
    monitor, resumable
) -> None:
    """A server that comes back hours later finds plans that may have changed:
    the person may have done that work some other way, or dropped it."""
    row = _working(seen_ago=monitor_module.CONTINUE_LOST_WITHIN_SECONDS + 60)

    await _resumed_then_shown(monitor, resumable, row, READY, READY, READY)

    assert resumable.sent == []


async def test_a_session_whose_resume_failed_is_carried_on_once_a_retry_brings_it_back(
    monitor, resumable
) -> None:
    """The sweep that finds the pane gone records the session as stopped, so
    by the retry the row no longer says "working". The monitor has to have
    kept that itself."""
    resumable.fail = True
    await _sweep(monitor, resumable, _working(), {}, {})
    assert monitor._resume_attempted, "the failure is retried later, not now"

    resumable.fail = False
    monitor._resume_attempted.clear()  # the retry interval has passed
    as_recorded = _working(activity="stopped")
    await _resumed_then_shown(monitor, resumable, as_recorded, READY, READY)

    assert resumable.sent == [("one", monitor_module.CONTINUE_PROMPT)]


async def test_a_session_whose_resume_kept_failing_for_too_long_is_left_alone(
    monitor, resumable, monkeypatch
) -> None:
    """How long ago it was working counts from when its pane went, not from
    when a retry finally brings it back."""
    resumable.fail = True
    await _sweep(monitor, resumable, _working(), {}, {})
    monkeypatch.setattr(monitor_module, "CONTINUE_LOST_WITHIN_SECONDS", -1.0)

    resumable.fail = False
    monitor._resume_attempted.clear()
    await _resumed_then_shown(monitor, resumable, _working(activity="stopped"), READY, READY)

    assert resumable.sent == []


async def test_a_project_found_stopped_is_left_to_whoever_starts_it_again(
    monitor, resumable, monkeypatch
) -> None:
    """A sweep that catches the container down records the project as
    stopped, and it is back only once a person presses Start: maybe days
    later, maybe a collaborator rather than the owner. Its sessions are
    still brought back, but none is told to carry on."""

    class _Stopped:
        state = "exited"

    async def stopped(_conn, _container):
        return _Stopped()

    async def running(_conn, _container):
        return _Running()

    monkeypatch.setattr("moonphase.monitor.docker_remote.inspect", stopped)
    await monitor._check_container(object(), "c-alpha", [_working()])

    monkeypatch.setattr("moonphase.monitor.docker_remote.inspect", running)
    as_recorded = _working(activity="stopped")
    await _resumed_then_shown(monitor, resumable, as_recorded, READY, READY, READY)

    assert resumable.sent == []


async def test_a_session_someone_else_started_in_the_meantime_is_not_told_anything(
    monitor, resumable
) -> None:
    """If the session already existed when the monitor came to resume it, it
    was not started with `--continue` here and may be a fresh conversation."""
    resumable.created = False

    await _resumed_then_shown(monitor, resumable, _working(), READY, READY, READY)

    assert resumable.sent == []


async def test_a_session_its_owner_restarted_while_the_message_waited_is_left_alone(
    monitor, resumable
) -> None:
    """Restart, Resume and a switch of account each start the session anew
    and say so in `started_at`; the monitor's own resume does not. What runs
    then may be a fresh conversation, with nothing to carry on."""
    before = datetime.now(UTC) - timedelta(hours=3)
    await _sweep(monitor, resumable, _working(started_at=before), {}, {})

    restarted = _working(started_at=datetime.now(UTC))
    for _ in range(3):
        await _sweep(monitor, resumable, restarted, {"one": READY})

    assert resumable.sent == []


async def test_nothing_is_typed_over_what_a_person_has_started_typing(
    monitor, resumable
) -> None:
    """Claude Code shows its input box while it works too, so the box alone
    does not mean nobody is using it. A draft in it means a person is there,
    and the message is given up rather than glued onto their words."""
    await _resumed_then_shown(monitor, resumable, _working(), READY, DRAFTED, READY, READY)

    assert resumable.sent == []


async def test_someone_who_begins_typing_just_before_the_message_is_due_is_not_typed_over(
    monitor, resumable
) -> None:
    """The sweep's own read of the pane can be some seconds old by the time
    it reaches this session, so the screen is read once more right before
    typing."""
    await _resumed_then_shown(monitor, resumable, _working(), READY)
    resumable.just_before = DRAFTED
    await _sweep(monitor, resumable, _working(), {"one": READY})

    resumable.just_before = None
    await _sweep(monitor, resumable, _working(), {"one": READY})

    assert resumable.sent == []


async def test_a_conversation_that_moved_on_after_it_came_back_is_not_told_to_carry_on(
    monitor, resumable
) -> None:
    """Someone asked their own question between the two sweeps, and the
    answer came back before the second. A "carry on" now would contradict
    whatever they said."""
    await _resumed_then_shown(monitor, resumable, _working(), READY, ANSWERED, ANSWERED)

    assert resumable.sent == []


async def test_a_question_on_screen_after_the_resume_means_a_person_will_be_there(
    monitor, resumable
) -> None:
    """Claude Code can ask how to reopen a long conversation, or a sign-in or
    folder question can come up. Whoever answers it is there to say what
    happens next, so the message is not sent once the box is back."""
    await _resumed_then_shown(monitor, resumable, _working(), ASKING, READY, READY, READY)

    assert resumable.sent == []


async def test_only_claude_code_sessions_are_told_to_carry_on(monitor, resumable) -> None:
    """The setting sits with Claude Code, whose resume and input box have been
    checked; another harness's session is resumed as before and left alone."""
    row = _working(harness="antigravity")

    await _resumed_then_shown(monitor, resumable, row, READY, READY, READY)

    assert resumable.sent == []


async def test_a_session_that_never_reaches_its_input_box_is_given_up_on(
    monitor, resumable, monkeypatch
) -> None:
    """Something else is on screen for that long, so a person will be there
    by the time it clears, and a late "carry on" would arrive out of context."""
    monkeypatch.setattr(monitor_module, "CONTINUE_READY_SECONDS", -1.0)

    await _resumed_then_shown(monitor, resumable, _working(), READY, READY, READY)

    assert resumable.sent == []


async def test_a_second_restart_soon_after_is_not_carried_on_from_again(
    monitor, resumable
) -> None:
    """The work itself may be what keeps bringing the container down."""
    for _ in range(2):
        await _resumed_then_shown(monitor, resumable, _working(), READY, READY)

    assert len(resumable.sent) == 1


async def test_what_a_stopped_or_deleted_session_was_owed_does_not_pile_up(
    monitor, resumable
) -> None:
    """A session stopped while its message waits never comes round to have
    the entry cleared, so the sweep drops it once it could no longer apply."""
    await _sweep(monitor, resumable, _working(), {}, {})
    assert monitor._continue_pending

    monitor._continue_pending["c-alpha:one"].deadline = time.monotonic() - 1
    monitor._forget_stale_continues()

    assert monitor._continue_pending == {}


def test_the_message_asks_for_a_check_before_anything_is_repeated() -> None:
    """One line, since Enter sends it, and it must not invite the agent to
    simply run again whatever it was in the middle of."""
    prompt = monitor_module.CONTINUE_PROMPT

    assert "\n" not in prompt
    assert "already" in prompt and "Before you repeat" in prompt


def test_the_sweep_reads_when_each_session_was_started_and_last_checked() -> None:
    """The two times the guards above judge by: a person's start since the
    resume, and how long ago the session was last seen working."""
    import inspect

    source = inspect.getsource(monitor_module._running_projects)
    assert "s.started_at" in source
    assert "s.checked_at" in source
