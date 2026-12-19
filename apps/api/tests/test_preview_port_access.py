"""Who may close a project's public preview link.

The tunnels live in an in-memory registry, so row-level security has nothing to
say about closing one. Asking for a principal is not enough on its own here:
the route-auth test only proves a route asks who is calling, and this handler
used to ask and then ignore the answer, letting any signed-in account close
any project's links by id.
"""

from __future__ import annotations

import uuid

import pytest
from fastapi import HTTPException

from moonphase import preview, runtime
from moonphase.auth import Principal
from moonphase.routers import preview as preview_router
from moonphase.runtime import Forbidden

PROJECT_ID = uuid.uuid4()


def _principal() -> Principal:
    return Principal(user_id="someone", email=None, claims={"sub": "someone"})


@pytest.fixture
def closed(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, int]]:
    """Every tunnel the registry was asked to close, instead of closing it."""
    calls: list[tuple[str, int]] = []

    async def close(project_id: str, port: int) -> None:
        calls.append((project_id, port))

    monkeypatch.setattr(preview.registry, "close", close)
    return calls


async def test_closing_a_link_without_control_of_the_project_is_refused_and_closes_nothing(
    monkeypatch: pytest.MonkeyPatch, closed: list[tuple[str, int]]
) -> None:
    async def viewer_only(claims, project_id, *, require=runtime.CAN_CONTROL):
        raise Forbidden("read-only access")

    monkeypatch.setattr(runtime, "load_project_context", viewer_only)

    with pytest.raises(Forbidden):
        await preview_router.unshare_port(PROJECT_ID, 5173, principal=_principal())

    assert closed == []


async def test_a_project_the_caller_cannot_see_is_not_found_and_closes_nothing(
    monkeypatch: pytest.MonkeyPatch, closed: list[tuple[str, int]]
) -> None:
    async def invisible(claims, project_id, *, require=runtime.CAN_CONTROL):
        raise runtime.NotFound(f"Project {project_id} not found.")

    monkeypatch.setattr(runtime, "load_project_context", invisible)

    with pytest.raises(HTTPException) as caught:
        await preview_router.unshare_port(PROJECT_ID, 5173, principal=_principal())

    assert caught.value.status_code == 404
    assert closed == []


async def test_someone_who_can_control_the_project_closes_the_link_they_named(
    monkeypatch: pytest.MonkeyPatch, closed: list[tuple[str, int]]
) -> None:
    """Asks for the same level as opening a link, so whoever can do one can undo it."""
    asked: dict[str, object] = {}

    async def controls(claims, project_id, *, require=runtime.CAN_CONTROL):
        asked["require"] = require
        asked["project_id"] = project_id

    monkeypatch.setattr(runtime, "load_project_context", controls)

    await preview_router.unshare_port(PROJECT_ID, 5173, principal=_principal())

    assert asked == {"require": runtime.CAN_CONTROL, "project_id": PROJECT_ID}
    assert closed == [(str(PROJECT_ID), 5173)]
