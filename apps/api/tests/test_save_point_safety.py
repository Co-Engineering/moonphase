"""Going back to a save point does not race the agent, or another save.

A restore is a save, a `git restore`, a `git clean` and another save, run one
after the other. The agent writing in the middle of that, or a second save or
restore interleaving with it, leaves points that are not what they say they
are. So a restore is refused while the agent is working unless the person says
to go ahead, and saves and restores of one checkout take turns.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import pytest
from fastapi import HTTPException

from moonphase import checkpoints, workspaces
from moonphase.routers import review
from moonphase.schemas import CheckpointsOut, SaveCheckpointIn

PRINCIPAL = SimpleNamespace(claims={}, user_id="u", email="ada@example.test")
POINT = "a" * 40


class _World:
    def __init__(self) -> None:
        self.activity = "idle"
        self.restored: list[str] = []
        self.running = 0
        self.overlapped = False
        self.release = asyncio.Event()
        self.release.set()


@pytest.fixture
def world(monkeypatch: pytest.MonkeyPatch) -> _World:
    w = _World()
    # A fresh registry, so a lock bound to another test's event loop is never
    # the one handed out here.
    monkeypatch.setattr(workspaces, "_worktree_locks", {})

    async def own_session(principal, project_id, name):
        ctx = SimpleNamespace(target="t", container="c", harness="claude_code", project={})
        space = SimpleNamespace(workdir="/home/dev/sessions/s/work")
        return ctx, space, "s", {"activity": w.activity, "harness": "claude_code"}

    async def pool_get(target):
        return object()

    async def board(conn, container, workdir):
        return checkpoints.Board(points=[checkpoints.Checkpoint(POINT, "", "works")])

    async def profile(*a: Any, **k: Any):
        return SimpleNamespace(git_user_name=None, git_user_email=None)

    async def one_at_a_time(name: str) -> tuple[bool, str]:
        w.running += 1
        w.overlapped = w.overlapped or w.running > 1
        await w.release.wait()
        w.running -= 1
        w.restored.append(name)
        return True, ""

    async def save(conn, container, workdir, label, **k):
        return await one_at_a_time("save")

    async def restore(conn, container, workdir, checkpoint, label, **k):
        return await one_at_a_time("restore")

    async def listed(project_id, name, principal):
        return CheckpointsOut()

    monkeypatch.setattr(review, "_own_session", own_session)
    monkeypatch.setattr(review.ssh.pool, "get", pool_get)
    monkeypatch.setattr(review.checkpoints, "board", board)
    monkeypatch.setattr(review.checkpoints, "save", save)
    monkeypatch.setattr(review.checkpoints, "restore", restore)
    monkeypatch.setattr(review.runtime, "load_session_profile", profile)
    monkeypatch.setattr(review, "list_checkpoints", listed)
    return w


async def test_going_back_is_refused_while_the_agent_is_working(world: _World) -> None:
    world.activity = "working"

    with pytest.raises(HTTPException) as refused:
        await review.restore_checkpoint(uuid4(), "s", POINT, PRINCIPAL)

    assert refused.value.status_code == 409
    assert refused.value.detail["code"] == "agent_working"
    assert world.restored == []


async def test_go_back_anyway_restores_while_the_agent_is_working(world: _World) -> None:
    world.activity = "working"

    await review.restore_checkpoint(uuid4(), "s", POINT, PRINCIPAL, force=True)

    assert world.restored == ["restore"]


@pytest.mark.parametrize("state", ["idle", "awaiting_input", "unknown"])
async def test_going_back_is_allowed_when_the_agent_is_not_working(
    world: _World, state: str
) -> None:
    world.activity = state

    await review.restore_checkpoint(uuid4(), "s", POINT, PRINCIPAL)

    assert world.restored == ["restore"]


async def test_a_save_and_a_restore_of_one_checkout_take_turns(world: _World) -> None:
    """Started together, the second waits for the first to finish."""
    world.release.clear()
    saving = asyncio.create_task(
        review.save_checkpoint(uuid4(), "s", SaveCheckpointIn(label="x"), PRINCIPAL)
    )
    restoring = asyncio.create_task(
        review.restore_checkpoint(uuid4(), "s", POINT, PRINCIPAL)
    )
    await asyncio.sleep(0.05)
    assert world.running == 1, "the second one started while the first was running"

    world.release.set()
    await asyncio.gather(saving, restoring)

    assert not world.overlapped
    assert sorted(world.restored) == ["restore", "save"]


def test_one_lock_per_checkout() -> None:
    a = workspaces.worktree_lock("c", "/home/dev/sessions/a/work")
    assert workspaces.worktree_lock("c", "/home/dev/sessions/a/work") is a
    assert workspaces.worktree_lock("c", "/home/dev/sessions/b/work") is not a
    assert workspaces.worktree_lock("other", "/home/dev/sessions/a/work") is not a
