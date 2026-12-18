"""The "continue interrupted work after a restart" choice, from row to monitor.

The monitor reads it off the session's composed profile when it brings a
session back, so what matters here is that the choice survives every step on
the way: the database row, the project and session layers composed over it,
and the API that saves and shows it. No database: the SQL itself is covered
in test_harness_accounts_db.py, which runs against a real one in CI.
"""

from __future__ import annotations

import contextlib
import json
import uuid
from typing import Any

import pytest
from fastapi import HTTPException

from moonphase.auth import Principal
from moonphase.harness import get as get_harness
from moonphase.profile import WorkspaceProfile, profile_from_row
from moonphase.routers import profile as profile_router
from moonphase.schemas import ContinueAfterRestartIn

ORG = uuid.uuid4()


def _principal() -> Principal:
    return Principal(user_id="u1", email=None, claims={"sub": "u1"})


def test_a_profile_row_from_before_the_choice_existed_leaves_sessions_waiting() -> None:
    """Off unless the person said otherwise, including for every row written
    before the column was added."""
    assert not profile_from_row({"org_id": "org", "env_vars": {}}).continue_after_restart
    assert profile_from_row(
        {"org_id": "org", "continue_after_restart": True}
    ).continue_after_restart


def test_the_choice_survives_project_and_session_config_being_layered_over_it() -> None:
    """The monitor reads the composed profile, so composing must not reset it
    to the default the way building a fresh profile would."""
    profile = WorkspaceProfile(org_id="org", continue_after_restart=True)
    project_row = {"claude_settings_json": json.dumps({"model": "project-model"})}
    session_row = {"claude_md": "Session rules"}

    for harness in ("claude_code", "antigravity"):
        composed = get_harness(harness).compose_project_layers(
            profile, project_row, session_row
        )
        assert composed.continue_after_restart, harness


@contextlib.asynccontextmanager
async def _no_db(*_args: Any, **_kwargs: Any):
    yield object()


@pytest.mark.asyncio
async def test_saving_the_choice_writes_it_to_the_callers_own_profile(monkeypatch) -> None:
    saved: list[tuple[Any, bool]] = []

    async def fake_resolve(_principal, org_id):
        assert org_id is None, "no org given means the caller's personal one"
        return ORG

    async def fake_set(_conn, org_id, *, enabled):
        saved.append((org_id, enabled))

    async def fake_build_out(_principal, org_id):
        return {"org_id": org_id}

    monkeypatch.setattr(profile_router, "_resolve_org", fake_resolve)
    monkeypatch.setattr(profile_router, "user_session", _no_db)
    monkeypatch.setattr(profile_router.queries, "set_continue_after_restart", fake_set)
    monkeypatch.setattr(profile_router, "_build_out", fake_build_out)

    result = await profile_router.set_continue_after_restart(
        ContinueAfterRestartIn(enabled=True), principal=_principal()
    )

    assert saved == [(ORG, True)]
    assert result == {"org_id": ORG}


@pytest.mark.asyncio
async def test_a_profile_the_caller_cannot_edit_is_refused(monkeypatch) -> None:
    async def fake_resolve(_principal, _org_id):
        return ORG

    async def refused(_conn, _org_id, *, enabled):
        raise PermissionError("Not allowed to edit this organization's profile.")

    monkeypatch.setattr(profile_router, "_resolve_org", fake_resolve)
    monkeypatch.setattr(profile_router, "user_session", _no_db)
    monkeypatch.setattr(profile_router.queries, "set_continue_after_restart", refused)

    with pytest.raises(HTTPException) as caught:
        await profile_router.set_continue_after_restart(
            ContinueAfterRestartIn(enabled=True), principal=_principal()
        )
    assert caught.value.status_code == 403


@pytest.mark.asyncio
async def test_the_settings_screen_is_shown_the_saved_choice(monkeypatch) -> None:
    async def fake_get_profile(_conn, org_id):
        return {"org_id": org_id, "env_vars": {}, "continue_after_restart": True}

    async def nothing(*_args, **_kwargs):
        return None

    monkeypatch.setattr(profile_router, "user_session", _no_db)
    monkeypatch.setattr(profile_router, "service_session", _no_db)
    monkeypatch.setattr(profile_router.queries, "get_profile", fake_get_profile)
    monkeypatch.setattr(
        profile_router.queries, "resolve_harness_credential_privileged", nothing
    )
    monkeypatch.setattr(profile_router.queries, "get_vcs_credential_privileged", nothing)

    out = await profile_router._build_out(_principal(), ORG)

    assert out.continue_after_restart is True
