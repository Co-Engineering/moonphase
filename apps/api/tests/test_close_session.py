"""Closing a session, and cleaning up leftovers, keep uncommitted work first.

`test_close_keeps_uncommitted.py` runs the git side for real. These pin the
order the routes do things in and when they refuse: nothing is stopped or
deleted until the work is saved, and when it cannot be saved the person is
asked rather than the work quietly lost.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import pytest
from fastapi import HTTPException

from moonphase import leftovers, workspaces
from moonphase.routers import projects
from moonphase.ssh import CommandResult, SSHError

PRINCIPAL = SimpleNamespace(claims={}, user_id="u", email="ada@example.test")
BIG = workspaces.CLOSE_SNAPSHOT_MAX_BYTES + 1


@asynccontextmanager
async def _no_db(*_: Any):
    yield None


class _Close:
    """Everything `delete_session` reaches, faked, with a log of what ran."""

    def __init__(self) -> None:
        self.done: list[str] = []
        self.measured = workspaces.Uncommitted(3, 1200)
        self.preserved: workspaces.Preserved | Exception = workspaces.Preserved(
            3, 1200, "a" * 40, False
        )
        self.row: dict[str, Any] = {"tmux_session": "s", "is_mine": True}
        self.unreachable = False


@pytest.fixture
def close(monkeypatch: pytest.MonkeyPatch) -> _Close:
    c = _Close()

    async def get_project(conn, pid):
        return {"id": pid, "org_id": "o", "access": "member"}

    async def get_session(conn, pid, name):
        return c.row

    async def load_project_context(claims, pid, *, require=None):
        return SimpleNamespace(target="t", container="c")

    async def pool_get(target):
        if c.unreachable:
            raise SSHError("no route to host")
        return object()

    def step(name: str):
        async def run(*a: Any, **k: Any) -> bool:
            c.done.append(name)
            return True

        return run

    async def uncommitted(conn, container, session):
        c.done.append("measured")
        return c.measured

    async def preserve(conn, container, session, **kwargs):
        c.done.append("preserved")
        if isinstance(c.preserved, Exception):
            raise c.preserved
        return c.preserved

    monkeypatch.setattr(projects, "user_session", _no_db)
    monkeypatch.setattr(projects.queries, "get_project", get_project)
    monkeypatch.setattr(projects.queries, "get_session", get_session)
    monkeypatch.setattr(projects.queries, "delete_session_row", step("row deleted"))
    monkeypatch.setattr(projects.runtime, "load_project_context", load_project_context)
    monkeypatch.setattr(projects.ssh.pool, "get", pool_get)
    monkeypatch.setattr(projects.account_usage, "capture_before_removal", step("captured"))
    monkeypatch.setattr(projects.sessions, "kill_session", step("killed"))
    monkeypatch.setattr(projects.workspaces, "uncommitted", uncommitted)
    monkeypatch.setattr(projects.workspaces, "preserve_worktree", preserve)
    monkeypatch.setattr(projects.workspaces, "remove_worktree", step("worktree removed"))
    monkeypatch.setattr(projects.sessions, "remove_session_home", step("home removed"))
    return c


async def test_the_work_is_saved_after_the_agent_stops_and_before_anything_is_deleted(
    close: _Close,
) -> None:
    """Killed first so the agent cannot write after the snapshot; snapshotted
    before the checkout and home go."""
    await projects.delete_session(uuid4(), "s", PRINCIPAL)

    assert close.done == [
        "measured", "captured", "killed", "preserved",
        "worktree removed", "home removed", "row deleted",
    ]


async def test_too_much_to_keep_is_refused_before_the_agent_is_stopped(
    close: _Close,
) -> None:
    """A refusal has to leave the session exactly as it was, so the person can
    commit or clean up and try again."""
    close.measured = workspaces.Uncommitted(4210, BIG)

    with pytest.raises(HTTPException) as refused:
        await projects.delete_session(uuid4(), "s", PRINCIPAL)

    assert refused.value.status_code == 409
    detail = refused.value.detail
    assert detail["code"] == "uncommitted_too_big"
    assert detail["files"] == 4210 and detail["bytes"] == BIG
    assert "4210 uncommitted files" in detail["message"]
    assert close.done == ["measured"]


async def test_work_that_grew_past_the_cap_while_closing_is_still_refused(
    close: _Close,
) -> None:
    close.preserved = workspaces.Preserved(9, BIG, None, True)

    with pytest.raises(HTTPException) as refused:
        await projects.delete_session(uuid4(), "s", PRINCIPAL)

    assert refused.value.detail["code"] == "uncommitted_too_big"
    assert "worktree removed" not in close.done and "row deleted" not in close.done


async def test_a_snapshot_git_could_not_make_is_refused_and_nothing_deleted(
    close: _Close,
) -> None:
    close.preserved = workspaces.SnapshotFailed("No space left on device")

    with pytest.raises(HTTPException) as refused:
        await projects.delete_session(uuid4(), "s", PRINCIPAL)

    assert refused.value.status_code == 409
    assert refused.value.detail["code"] == "uncommitted_not_saved"
    assert "No space left on device" in refused.value.detail["message"]
    assert "worktree removed" not in close.done and "home removed" not in close.done
    assert "row deleted" not in close.done


async def test_close_anyway_goes_ahead_without_the_snapshot(close: _Close) -> None:
    """What the app sends after "couldn't save 312 MB of changes; close anyway?"."""
    close.measured = workspaces.Uncommitted(4210, BIG)
    close.preserved = workspaces.Preserved(4210, BIG, None, True)

    await projects.delete_session(uuid4(), "s", PRINCIPAL, force=True)

    assert "measured" not in close.done
    assert close.done[-3:] == ["worktree removed", "home removed", "row deleted"]


async def test_close_anyway_goes_ahead_when_git_failed(close: _Close) -> None:
    close.preserved = workspaces.SnapshotFailed("broken")

    await projects.delete_session(uuid4(), "s", PRINCIPAL, force=True)

    assert close.done[-1] == "row deleted"


async def test_an_unreachable_server_still_forgets_the_session_and_deletes_nothing(
    close: _Close,
) -> None:
    """Unchanged: the row goes, and the directory left behind is a leftover,
    whose cleanup snapshots it first."""
    close.unreachable = True

    await projects.delete_session(uuid4(), "s", PRINCIPAL)

    assert close.done == ["row deleted"]


async def test_someone_elses_session_cannot_be_closed_by_a_member(close: _Close) -> None:
    close.row = {"tmux_session": "s", "is_mine": False}

    with pytest.raises(projects.Forbidden):
        await projects.delete_session(uuid4(), "s", PRINCIPAL)
    assert close.done == []


async def test_the_confirmation_is_told_how_many_files_would_be_kept(
    close: _Close,
) -> None:
    out = await projects.session_uncommitted(uuid4(), "s", PRINCIPAL)

    assert out.files == 3 and out.bytes == 1200 and not out.too_big
    assert out.limit_bytes == workspaces.CLOSE_SNAPSHOT_MAX_BYTES
    assert close.done == ["measured"], "asking must not touch the session"


async def test_the_confirmation_is_told_when_it_is_too_much(close: _Close) -> None:
    close.measured = workspaces.Uncommitted(1, BIG)

    out = await projects.session_uncommitted(uuid4(), "s", PRINCIPAL)

    assert out.too_big


async def test_only_whoever_may_close_it_may_ask(close: _Close) -> None:
    close.row = {"tmux_session": "s", "is_mine": False}

    with pytest.raises(projects.Forbidden):
        await projects.session_uncommitted(uuid4(), "s", PRINCIPAL)


# --- leftovers ----------------------------------------------------------------


class _Leftovers:
    def __init__(self) -> None:
        self.found: dict[str, workspaces.Preserved | Exception] = {}
        self.commands: list[list[str]] = []


@pytest.fixture
def stranded(monkeypatch: pytest.MonkeyPatch) -> _Leftovers:
    w = _Leftovers()

    async def preserve(conn, container, session, **kwargs):
        found = w.found.get(session, workspaces.Preserved(0, 0, None, False))
        if isinstance(found, Exception):
            raise found
        return found

    async def exec_capture(conn, container, command, **kwargs):
        w.commands.append(command)
        return CommandResult(0, "", "")

    monkeypatch.setattr(leftovers.workspaces, "preserve_worktree", preserve)
    monkeypatch.setattr(leftovers.docker_remote, "exec_capture", exec_capture)
    return w


def _deleted(w: _Leftovers) -> str:
    return next(c[2] for c in w.commands if c[2].startswith("rm -rf"))


async def test_a_leftover_checkout_is_snapshotted_before_it_is_deleted(
    stranded: _Leftovers,
) -> None:
    """A session whose row went while its server was unreachable ends up here
    with its checkout intact; this is the last chance to keep that work."""
    stranded.found["dirty"] = workspaces.Preserved(2, 10, "b" * 40, False)

    removal = await leftovers.remove(object(), "c", ["dirty", "clean"])

    assert removal.removed == ["dirty", "clean"]
    assert removal.saved == ["dirty"]
    assert removal.kept == {}
    assert "/home/dev/sessions/dirty" in _deleted(stranded)


async def test_a_leftover_whose_work_cannot_be_saved_is_kept_and_says_why(
    stranded: _Leftovers,
) -> None:
    stranded.found["huge"] = workspaces.Preserved(4210, BIG, None, True)
    stranded.found["broken"] = workspaces.SnapshotFailed("dubious ownership")

    removal = await leftovers.remove(object(), "c", ["huge", "broken", "clean"])

    assert removal.removed == ["clean"]
    assert "4210 uncommitted files" in removal.kept["huge"]
    assert "dubious ownership" in removal.kept["broken"]
    assert "huge" not in _deleted(stranded) and "broken" not in _deleted(stranded)


async def test_nothing_is_run_when_every_leftover_had_to_be_kept(
    stranded: _Leftovers,
) -> None:
    stranded.found["huge"] = workspaces.Preserved(1, BIG, None, True)

    removal = await leftovers.remove(object(), "c", ["huge"])

    assert removal.removed == [] and stranded.commands == []


async def test_force_deletes_a_leftover_whose_work_cannot_be_saved(
    stranded: _Leftovers,
) -> None:
    stranded.found["huge"] = workspaces.Preserved(1, BIG, None, True)
    stranded.found["broken"] = workspaces.SnapshotFailed("broken")

    removal = await leftovers.remove(object(), "c", ["huge", "broken"], force=True)

    assert removal.removed == ["huge", "broken"] and removal.kept == {}
