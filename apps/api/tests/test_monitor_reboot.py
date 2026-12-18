"""A container that comes back from a reboot with nothing running in it.

The restart policy brings the container itself back, but tmux — and every
agent's conversation with it — does not survive that. Previously this was
purely informational ("Resume a session to pick it back up"); the monitor now
attempts the same `--continue` resume the button would, one session at a
time, so a reboot is invisible rather than an errand per session.
"""

from __future__ import annotations

import time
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
# away, and only when its input box is back so the words reach the agent.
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


def _continuing_profile(enabled: bool = True) -> WorkspaceProfile:
    profile = _authed_profile()
    profile.continue_after_restart = enabled
    return profile


class _Resumable:
    """What the fake resume path returns, and what was typed.

    Set `profile` and `created` before a sweep, queue what each read of the
    container's panes returns in `panes`, and read keystrokes from `sent`.
    """

    def __init__(self) -> None:
        self.profile = _continuing_profile()
        self.created = True
        self.panes: list[dict[str, str]] = []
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
        return control.created

    async def next_panes(_conn, _container, **kw):
        return control.panes.pop(0) if control.panes else {}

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
    monkeypatch.setattr("moonphase.monitor.sessions.send_keys", fake_send)
    return control


async def test_a_session_cut_off_mid_task_is_told_to_carry_on_once_it_is_ready(
    monitor, resumable
) -> None:
    """Nothing is typed while Claude Code is still starting; the first sweep
    that finds its input box sends the one message, and no later sweep sends
    another."""
    row = _row("one")

    resumable.panes = [{}, {}]  # gone, and not back yet straight after resuming
    await monitor._check_container(object(), "c-alpha", [row])
    resumable.panes = [{"one": STARTING}]
    await monitor._check_container(object(), "c-alpha", [row])
    assert resumable.sent == []

    resumable.panes = [{"one": READY}]
    await monitor._check_container(object(), "c-alpha", [row])
    resumable.panes = [{"one": READY}]
    await monitor._check_container(object(), "c-alpha", [row])

    assert resumable.sent == [("one", monitor_module.CONTINUE_PROMPT)]


async def test_nothing_is_sent_unless_the_owner_turned_it_on(monitor, resumable) -> None:
    """Off by default: carrying on unattended is the person's call."""
    resumable.profile = _continuing_profile(enabled=False)
    row = _row("one")

    resumable.panes = [{}, {"one": READY}]
    await monitor._check_container(object(), "c-alpha", [row])
    resumable.panes = [{"one": READY}]
    await monitor._check_container(object(), "c-alpha", [row])

    assert resumable.sent == []


async def test_a_session_that_was_not_working_is_left_to_wait(monitor, resumable) -> None:
    """Finished, or waiting on a question: there is nothing to carry on with."""
    row = {**_row("one"), "activity": "idle"}

    resumable.panes = [{}, {"one": READY}]
    await monitor._check_container(object(), "c-alpha", [row])
    resumable.panes = [{"one": READY}]
    await monitor._check_container(object(), "c-alpha", [row])

    assert resumable.sent == []


async def test_working_is_remembered_through_the_sweep_that_saw_the_container_down(
    monitor, resumable, monkeypatch
) -> None:
    """A sweep that catches the container stopped records every session in
    it as stopped, so when it is back the row no longer says "working". The
    monitor has to have kept that itself."""

    class _Stopped:
        state = "exited"

    async def stopped(_conn, _container):
        return _Stopped()

    async def running(_conn, _container):
        return _Running()

    async def no_reconcile(_self, _row, *, status, detail):
        return None

    monkeypatch.setattr(SessionMonitor, "_reconcile_project", no_reconcile)
    monkeypatch.setattr("moonphase.monitor.docker_remote.inspect", stopped)
    await monitor._check_container(object(), "c-alpha", [_row("one")])

    monkeypatch.setattr("moonphase.monitor.docker_remote.inspect", running)
    as_recorded = {**_row("one"), "activity": "stopped"}
    resumable.panes = [{}, {}]
    await monitor._check_container(object(), "c-alpha", [as_recorded])
    resumable.panes = [{"one": READY}]
    await monitor._check_container(object(), "c-alpha", [as_recorded])

    assert resumable.sent == [("one", monitor_module.CONTINUE_PROMPT)]


async def test_a_session_someone_else_started_in_the_meantime_is_not_told_anything(
    monitor, resumable
) -> None:
    """If the session already existed when the monitor came to resume it, it
    was not started with `--continue` here and may be a fresh conversation."""
    resumable.created = False
    row = _row("one")

    resumable.panes = [{}, {"one": READY}]
    await monitor._check_container(object(), "c-alpha", [row])
    resumable.panes = [{"one": READY}]
    await monitor._check_container(object(), "c-alpha", [row])

    assert resumable.sent == []


async def test_only_claude_code_sessions_are_told_to_carry_on(monitor, resumable) -> None:
    """The setting sits with Claude Code, whose resume and input box have been
    checked; another harness's session is resumed as before and left alone."""
    row = {**_row("one"), "harness": "antigravity"}

    resumable.panes = [{}, {"one": READY}]
    await monitor._check_container(object(), "c-alpha", [row])
    resumable.panes = [{"one": READY}]
    await monitor._check_container(object(), "c-alpha", [row])

    assert resumable.sent == []


async def test_a_session_that_never_reaches_its_input_box_is_given_up_on(
    monitor, resumable, monkeypatch
) -> None:
    """Something else is on screen for that long, so a person will be there
    by the time it clears, and a late "carry on" would arrive out of context."""
    monkeypatch.setattr(monitor_module, "CONTINUE_READY_SECONDS", -1.0)
    row = _row("one")

    resumable.panes = [{}, {}]
    await monitor._check_container(object(), "c-alpha", [row])
    resumable.panes = [{"one": READY}]
    await monitor._check_container(object(), "c-alpha", [row])

    assert resumable.sent == []


async def test_a_second_restart_soon_after_is_not_carried_on_from_again(
    monitor, resumable
) -> None:
    """The work itself may be what keeps bringing the container down."""
    row = _row("one")
    for _ in range(2):
        resumable.panes = [{}, {}]
        await monitor._check_container(object(), "c-alpha", [row])
        resumable.panes = [{"one": READY}]
        await monitor._check_container(object(), "c-alpha", [row])

    assert len(resumable.sent) == 1


def test_the_message_asks_for_a_check_before_anything_is_repeated() -> None:
    """One line, since Enter sends it, and it must not invite the agent to
    simply run again whatever it was in the middle of."""
    prompt = monitor_module.CONTINUE_PROMPT

    assert "\n" not in prompt
    assert "already" in prompt and "Before you repeat" in prompt
