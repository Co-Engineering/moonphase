"""Global workspace profile: settings, harness sign-in, GitHub.

Everything here is organization-scoped and applies to every project. That is
the point — signing in or configuring a setting is something you should do
once, not once per server and again per project.
"""

from __future__ import annotations

import json
import logging
import secrets
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status

from .. import environments, github, login, queries, runtime, ssh
from ..auth import Principal, current_principal
from ..config import get_settings
from ..db import service_session, user_session
from ..harness import get as get_harness
from ..harness.antigravity import AGENT_MODES, TOOL_PERMISSIONS, settings_from_profile
from ..profile import parse_json_object, profile_from_row
from ..runtime import CAN_CONTROL, NotFound
from ..schemas import (
    AntigravityFirstRunIn,
    AntigravitySettingsIn,
    ContinueAfterRestartIn,
    GitHubDeviceOut,
    GitHubDeviceStart,
    GitHubRepoOut,
    GitHubTokenIn,
    HarnessAccountOut,
    HarnessAccountUpdateIn,
    HarnessApiKeyIn,
    HarnessLoginCode,
    HarnessLoginOut,
    HarnessLoginStart,
    WorkspaceProfileIn,
    WorkspaceProfileOut,
)
from ..ssh import SSHError

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/profile", tags=["profile"])


async def _resolve_org(principal: Principal, org_id: UUID | None) -> UUID:
    async with user_session(principal.claims) as conn:
        try:
            return await queries.resolve_org(conn, org_id)
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc


async def _build_out(principal: Principal, org_id: UUID) -> WorkspaceProfileOut:
    async with user_session(principal.claims) as conn:
        row = await queries.get_profile(conn, org_id)
    if row is None:
        row = {
            "org_id": org_id,
            "claude_settings_json": None,
            "claude_md": None,
            "mcp_json": None,
            "skills_json": {},
            "env_vars": {},
            "git_user_name": None,
            "git_user_email": None,
        }

    async with service_session() as conn:
        # `harness_connected` and `harness_auth_mode` are from before there
        # was more than one harness to sign in to, and describe Claude Code
        # only. Nothing in the web app reads them — accounts are
        # listed per harness by /harness/accounts — so they are left as they
        # were rather than made to mean "any harness", which would answer a
        # question nobody asks.
        harness_row = await queries.resolve_harness_credential_privileged(
            conn, org_id=org_id, project_id=org_id, harness="claude_code"
        )
        vcs_row = await queries.get_vcs_credential_privileged(conn, org_id, "github")

    env = parse_json_object(row.get("env_vars"))
    skills = parse_json_object(row.get("skills_json"))

    return WorkspaceProfileOut(
        org_id=org_id,
        claude_settings_json=row.get("claude_settings_json"),
        claude_md=row.get("claude_md"),
        mcp_json=row.get("mcp_json"),
        skills={str(k): str(v) for k, v in skills.items()},
        env_vars={str(k): str(v) for k, v in env.items()},
        git_user_name=row.get("git_user_name"),
        git_user_email=row.get("git_user_email"),
        antigravity_accept_terms=bool(row.get("antigravity_accept_terms")),
        antigravity_trust_folders=bool(row.get("antigravity_trust_folders")),
        antigravity_settings=settings_from_profile(profile_from_row(row)),
        continue_after_restart=bool(row.get("continue_after_restart")),
        harness_connected=harness_row is not None,
        harness_auth_mode=harness_row.get("auth_mode") if harness_row else None,
        github_connected=vcs_row is not None,
        github_account=vcs_row.get("account") if vcs_row else None,
        github_scopes=vcs_row.get("scopes") if vcs_row else None,
    )


async def _prefill_git_identity(
    principal: Principal, org_id: UUID, name: str | None, email: str | None
) -> None:
    """Fill in git identity from a freshly connected GitHub account, once.

    Connecting GitHub is the one thing almost everyone visits Settings for;
    git identity lives in a different part of the same page and is easy to
    never notice. This is what keeps a first commit from being attributed to
    a container hostname instead of a person, without ever overwriting a
    value someone already set — each field only fills in if it was empty.
    """
    if not name and not email:
        return
    async with user_session(principal.claims) as conn:
        row = await queries.get_profile(conn, org_id) or {}
        if row.get("git_user_name") and row.get("git_user_email"):
            return
        await queries.upsert_profile(
            conn,
            org_id,
            claude_settings_json=row.get("claude_settings_json"),
            claude_md=row.get("claude_md"),
            mcp_json=row.get("mcp_json"),
            skills=parse_json_object(row.get("skills_json")),
            env_vars=parse_json_object(row.get("env_vars")),
            git_user_name=row.get("git_user_name") or name,
            git_user_email=row.get("git_user_email") or email,
        )


@router.get("", response_model=WorkspaceProfileOut)
async def get_profile(
    org_id: UUID | None = None, principal: Principal = Depends(current_principal)
) -> WorkspaceProfileOut:
    return await _build_out(principal, await _resolve_org(principal, org_id))


@router.put("", response_model=WorkspaceProfileOut)
async def update_profile(
    payload: WorkspaceProfileIn, principal: Principal = Depends(current_principal)
) -> WorkspaceProfileOut:
    """Save global settings.

    Takes effect on each project's next session restart. Existing containers
    are not touched here: rewriting config under a running agent mid-thought
    would be worse than a slightly stale setting.
    """
    org_id = await _resolve_org(principal, payload.org_id)
    async with user_session(principal.claims) as conn:
        try:
            await queries.upsert_profile(
                conn,
                org_id,
                claude_settings_json=payload.claude_settings_json,
                claude_md=payload.claude_md,
                mcp_json=payload.mcp_json,
                skills=payload.skills,
                env_vars=payload.env_vars,
                git_user_name=payload.git_user_name,
                git_user_email=payload.git_user_email,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
    return await _build_out(principal, org_id)


@router.put("/antigravity-first-run", response_model=WorkspaceProfileOut)
async def set_antigravity_first_run(
    payload: AntigravityFirstRunIn, principal: Principal = Depends(current_principal)
) -> WorkspaceProfileOut:
    """Whether Moonphase answers agy's terms and folder-trust questions in
    your new sessions. Sessions that have already asked are not changed."""
    org_id = await _resolve_org(principal, payload.org_id)
    async with user_session(principal.claims) as conn:
        try:
            await queries.set_antigravity_first_run(
                conn,
                org_id,
                accept_terms=payload.accept_terms,
                trust_folders=payload.trust_folders,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
    return await _build_out(principal, org_id)


@router.put("/continue-after-restart", response_model=WorkspaceProfileOut)
async def set_continue_after_restart(
    payload: ContinueAfterRestartIn, principal: Principal = Depends(current_principal)
) -> WorkspaceProfileOut:
    """Whether a Claude Code session that was working when its server
    restarted is told to carry on once it is back. Read at the restart, so it
    applies to sessions already running."""
    org_id = await _resolve_org(principal, payload.org_id)
    async with user_session(principal.claims) as conn:
        try:
            await queries.set_continue_after_restart(conn, org_id, enabled=payload.enabled)
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
    return await _build_out(principal, org_id)


def _check_antigravity_settings(settings: dict[str, Any]) -> None:
    """Refuse what agy would quietly ignore, so a saved choice is one it keeps."""
    allowed = {"agentMode": AGENT_MODES, "toolPermission": TOOL_PERMISSIONS}
    for key, values in allowed.items():
        if key in settings and settings[key] not in values:
            raise HTTPException(
                status_code=422,
                detail=f"{key} must be one of {', '.join(values)}.",
            )
    for key in ("modelProvider", "trustedWorkspaces"):
        if key in settings:
            raise HTTPException(
                status_code=422,
                detail=f"{key} is set by Moonphase, not here.",
            )


@router.put("/antigravity-settings", response_model=WorkspaceProfileOut)
async def set_antigravity_settings(
    payload: AntigravitySettingsIn, principal: Principal = Depends(current_principal)
) -> WorkspaceProfileOut:
    """agy's own settings, for every session you start from now on."""
    if payload.settings is not None:
        _check_antigravity_settings(payload.settings)
    org_id = await _resolve_org(principal, payload.org_id)
    async with user_session(principal.claims) as conn:
        try:
            await queries.set_antigravity_settings(
                conn,
                org_id,
                None if payload.settings is None else json.dumps(payload.settings),
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
    return await _build_out(principal, org_id)


# ---------------------------------------------------------------------------
# Harness sign-in
# ---------------------------------------------------------------------------


async def _pick_login_server(
    principal: Principal, server_id: UUID | None
) -> dict[str, Any]:
    """Any online server can host the throwaway login container."""
    async with user_session(principal.claims) as conn:
        if server_id is not None:
            server = await queries.get_server(conn, server_id)
            if server is None:
                raise HTTPException(status_code=404, detail="Server not found.")
            if server["status"] != "online":
                raise HTTPException(
                    status_code=409, detail=f"Server is {server['status']}."
                )
            return server
        servers = await queries.list_servers(conn)

    online = [
        s for s in servers
        if s["status"] == "online" and s.get("access") in CAN_CONTROL
    ]
    if not online:
        raise HTTPException(
            status_code=409,
            detail=(
                "Signing in runs the harness in a throwaway container, so it needs "
                "one online server. Add a server first, or paste an API key instead."
            ),
        )
    return online[0]


def _get_login_session(session_id: str, principal: Principal) -> login.LoginSession:
    """`login.get`, translated into the 404 a caller should see.

    A restart (including the one docker-compose.update.yml exists to
    support) silently drops every sign-in in flight; without this, the user
    just sees a generic "no such sign-in" with no hint that it was not their
    mistake.

    `session_id` is a 128-bit random token, not itself a secret this checks
    against — but it is also the *only* thing gating a session that ends in
    `_store_login_credential` writing to `session.org_id`, whatever that is.
    Someone else's id reaching here at all (a logged URL, a shared screen, a
    monitoring tool that captures request paths) should not be able to
    advance, corrupt, or complete another account's sign-in — so ownership is
    checked before a caller ever gets far enough to touch the session's state.
    A mismatch reads as "no such sign-in", the same as a wrong id, so this
    cannot be used to tell the two apart.
    """
    try:
        session = login.get(session_id)
    except login.SessionLostToRestart as exc:
        raise HTTPException(
            status_code=404,
            detail="Sign-in session lost, likely due to a server restart — please try again.",
        ) from exc
    if session is None or session.user_id != str(principal.user_id):
        raise HTTPException(status_code=404, detail="No such sign-in.")
    return session


def _get_github_session(session_id: str, principal: Principal) -> github.DeviceSession:
    """`github.get_session`, refused for anyone but the account that started it.

    Same reasoning as `_get_login_session`: this ends in a credential written
    to `session.org_id` on the caller's say-so, so someone else's session id
    reaching here must not be pollable, advanceable, or completable by an
    account that did not start it. A mismatch reads as "no such sign-in",
    the same as a wrong id.
    """
    session = github.get_session(session_id)
    if session is None or session.user_id != str(principal.user_id):
        raise HTTPException(status_code=404, detail="No such GitHub sign-in.")
    return session


def _login_out(session: login.LoginSession) -> HarnessLoginOut:
    # The pane is only useful once something is happening; sending it during
    # the URL step would just be noise.
    show_pane = session.state in {"verifying", "error"}
    return HarnessLoginOut(
        session_id=session.id,
        state=session.state,
        url=session.url,
        detail=session.detail,
        pane=session.pane if show_pane else None,
    )


async def _check_account(org_id: UUID, account_id: UUID | None, harness: str) -> None:
    """Refuse an account id that is not one of this org's, for this harness."""
    if account_id is None:
        return
    async with service_session() as conn:
        row = await queries.get_harness_account_privileged(conn, account_id)
    if row is None or row["org_id"] != org_id or str(row["harness"]) != harness:
        raise HTTPException(status_code=404, detail="No such account.")


async def _store_account(
    principal: Principal,
    *,
    org_id: UUID,
    harness: str,
    auth_mode: str,
    account_id: UUID | None,
    label: str | None,
    api_key: str | None = None,
    oauth_token: str | None = None,
    oauth_blob: str | None = None,
) -> None:
    """Put a fresh credential where the person asked for it to go.

    Stored verbatim and unparsed: a token becomes an environment variable and a
    credentials file becomes a file, and neither needs Moonphase to understand
    its contents.
    """
    async with service_session() as conn:
        if account_id is not None:
            row = await queries.replace_harness_account_material_privileged(
                conn,
                org_id=org_id,
                account_id=account_id,
                auth_mode=auth_mode,
                api_key=api_key,
                oauth_token=oauth_token,
                oauth_blob=oauth_blob,
                created_by=principal.user_id,
            )
            if row is None:
                raise HTTPException(status_code=404, detail="No such account.")
        elif label:
            await queries.add_harness_account_privileged(
                conn,
                org_id=org_id,
                harness=harness,
                auth_mode=auth_mode,
                label=label,
                api_key=api_key,
                oauth_token=oauth_token,
                oauth_blob=oauth_blob,
                created_by=principal.user_id,
            )
        else:
            await queries.upsert_harness_credential_privileged(
                conn,
                org_id=org_id,
                project_id=None,
                harness=harness,
                auth_mode=auth_mode,
                label="Signed in" if auth_mode == "oauth" else "API key",
                api_key=api_key,
                oauth_token=oauth_token,
                oauth_blob=oauth_blob,
                created_by=principal.user_id,
            )


async def _store_login_credential(
    principal: Principal, session: login.LoginSession
) -> None:
    await _store_account(
        principal,
        org_id=UUID(session.org_id),
        harness=session.harness_kind,
        auth_mode="oauth",
        account_id=UUID(session.account_id) if session.account_id else None,
        label=session.label,
        oauth_token=session.oauth_token,
        oauth_blob=session.oauth_blob,
    )


@router.post("/harness/login/start", response_model=HarnessLoginOut)
async def start_harness_login(
    payload: HarnessLoginStart, principal: Principal = Depends(current_principal)
) -> HarnessLoginOut:
    """Begin an interactive sign-in and return the URL to open."""
    org_id = await _resolve_org(principal, payload.org_id)
    await _check_account(org_id, payload.account_id, payload.harness)
    server = await _pick_login_server(principal, payload.server_id)
    harness = get_harness(payload.harness)

    try:
        target = await runtime.load_server_target(
            principal.claims, server["id"], require=CAN_CONTROL
        )
        conn_ssh = await ssh.pool.get(target)
        # Whatever a project on this server would get by default, so the image
        # is shared between signing in and running.
        default_env = environments.resolve(None, [])

        session = await login.start(
            conn_ssh,
            org_id=str(org_id),
            server_id=str(server["id"]),
            harness=harness,
            # The default environment's image, and its recipe so the relay can
            # build it when the server has never run a project. Passing the bare
            # settings tag meant an image nothing ever builds.
            image=default_env.image,
            base_image=default_env.base_image,
            setup_script=default_env.setup_script,
            # So a second click replaces this person's own earlier attempt
            # rather than starting another container beside it.
            user_id=str(principal.user_id),
        )
    except (SSHError, NotFound) as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    session.account_id = str(payload.account_id) if payload.account_id else None
    session.label = payload.label
    return _login_out(session)


@router.get("/harness/login/{session_id}", response_model=HarnessLoginOut)
async def poll_harness_login(
    session_id: str, principal: Principal = Depends(current_principal)
) -> HarnessLoginOut:
    """Advance a sign-in by one step and report where it got to.

    The OAuth exchange happens on the harness's own schedule, so progress is
    made here rather than in a long-lived request. Each poll does one bounded
    check and returns.
    """
    session = _get_login_session(session_id, principal)

    if session.state == "verifying":
        harness = get_harness(session.harness_kind)
        try:
            target = await runtime.load_server_target(
            principal.claims, UUID(session.server_id), require=CAN_CONTROL
        )
            conn_ssh = await ssh.pool.get(target)
            session = await login.advance(conn_ssh, session, harness)
        except (SSHError, NotFound) as exc:
            session.state = "error"
            session.detail = str(exc)

        if session.state == "complete":
            await _store_login_credential(principal, session)

    return _login_out(session)


@router.post("/harness/login/code", response_model=HarnessLoginOut)
async def submit_harness_code(
    payload: HarnessLoginCode, principal: Principal = Depends(current_principal)
) -> HarnessLoginOut:
    """Hand the pasted code to the waiting flow, then store what it produced."""
    session = _get_login_session(payload.session_id, principal)

    try:
        target = await runtime.load_server_target(
            principal.claims, UUID(session.server_id), require=CAN_CONTROL
        )
        conn_ssh = await ssh.pool.get(target)
        # Types the code and returns at once; the client polls for the result.
        session = await login.submit_code(conn_ssh, session, payload.code)
    except (SSHError, NotFound) as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    return _login_out(session)


@router.post("/harness/api-key", response_model=WorkspaceProfileOut)
async def set_harness_api_key(
    payload: HarnessApiKeyIn, principal: Principal = Depends(current_principal)
) -> WorkspaceProfileOut:
    """The non-interactive alternative to signing in."""
    org_id = await _resolve_org(principal, payload.org_id)
    await _check_account(org_id, payload.account_id, payload.harness)
    await _store_account(
        principal,
        org_id=org_id,
        harness=payload.harness,
        auth_mode="api_key",
        account_id=payload.account_id,
        label=payload.label,
        api_key=payload.api_key,
    )
    return await _build_out(principal, org_id)


@router.get("/harness/accounts", response_model=list[HarnessAccountOut])
async def list_harness_accounts(
    org_id: UUID | None = None,
    harness: str = "claude_code",
    principal: Principal = Depends(current_principal),
) -> list[HarnessAccountOut]:
    """Every account you have signed in with, default first."""
    resolved = await _resolve_org(principal, org_id)
    async with service_session() as conn:
        rows = await queries.list_harness_accounts_privileged(conn, resolved, harness)
    return [HarnessAccountOut.model_validate(r) for r in rows]


@router.patch("/harness/accounts/{account_id}", response_model=list[HarnessAccountOut])
async def update_harness_account(
    account_id: UUID,
    payload: HarnessAccountUpdateIn,
    org_id: UUID | None = None,
    principal: Principal = Depends(current_principal),
) -> list[HarnessAccountOut]:
    """Rename an account, or make it the one new sessions run on."""
    resolved = await _resolve_org(principal, org_id)
    async with service_session() as conn:
        account = await queries.get_harness_account_privileged(conn, account_id)
        if account is None or account["org_id"] != resolved:
            raise HTTPException(status_code=404, detail="No such account.")
        if payload.label is not None:
            await queries.rename_harness_account_privileged(
                conn, resolved, account_id, payload.label.strip()
            )
        if payload.is_default:
            await queries.set_default_harness_account_privileged(conn, resolved, account_id)
        rows = await queries.list_harness_accounts_privileged(
            conn, resolved, str(account["harness"])
        )
    return [HarnessAccountOut.model_validate(r) for r in rows]


@router.delete("/harness/accounts/{account_id}", response_model=list[HarnessAccountOut])
async def delete_harness_account(
    account_id: UUID,
    org_id: UUID | None = None,
    principal: Principal = Depends(current_principal),
) -> list[HarnessAccountOut]:
    """Remove one account. Projects and sessions using it fall back to the default."""
    resolved = await _resolve_org(principal, org_id)
    async with service_session() as conn:
        account = await queries.get_harness_account_privileged(conn, account_id)
        if account is None or account["org_id"] != resolved:
            raise HTTPException(status_code=404, detail="No such account.")
        await queries.delete_harness_account_privileged(conn, resolved, account_id)
        rows = await queries.list_harness_accounts_privileged(
            conn, resolved, str(account["harness"])
        )
    return [HarnessAccountOut.model_validate(r) for r in rows]


@router.delete("/harness", response_model=WorkspaceProfileOut)
async def disconnect_harness(
    org_id: UUID | None = None,
    harness: str = "claude_code",
    principal: Principal = Depends(current_principal),
) -> WorkspaceProfileOut:
    resolved = await _resolve_org(principal, org_id)
    async with service_session() as conn:
        await queries.delete_harness_credential_privileged(conn, resolved, harness)
    return await _build_out(principal, resolved)


# ---------------------------------------------------------------------------
# GitHub
# ---------------------------------------------------------------------------


@router.post("/github/device/start", response_model=GitHubDeviceOut)
async def start_github_device(
    payload: GitHubDeviceStart, principal: Principal = Depends(current_principal)
) -> GitHubDeviceOut:
    settings = get_settings()
    if not settings.moonphase_github_client_id:
        raise HTTPException(
            status_code=409,
            detail=(
                "No GitHub OAuth app is configured. Set MOONPHASE_GITHUB_CLIENT_ID, "
                "or connect with a personal access token instead."
            ),
        )

    org_id = await _resolve_org(principal, payload.org_id)
    try:
        flow = await github.start_device_flow(settings.moonphase_github_client_id)
    except github.GitHubError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    session = github.DeviceSession(
        id=secrets.token_urlsafe(16),
        org_id=str(org_id),
        flow=flow,
        user_id=str(principal.user_id),
    )
    github.put_session(session)

    return GitHubDeviceOut(
        session_id=session.id,
        state=session.state,
        user_code=flow.user_code,
        verification_uri=flow.verification_uri,
        interval=flow.interval,
    )


@router.get("/github/device/{session_id}", response_model=GitHubDeviceOut)
async def poll_github_device(
    session_id: str, principal: Principal = Depends(current_principal)
) -> GitHubDeviceOut:
    """Check whether the user has approved yet, and store the token if so."""
    settings = get_settings()
    session = _get_github_session(session_id, principal)

    if session.state == "complete":
        return GitHubDeviceOut(
            session_id=session.id,
            state=session.state,
            account=session.identity.account if session.identity else None,
        )

    if session.expired:
        session.state = "error"
        session.detail = "The device code expired. Start again."
        return GitHubDeviceOut(
            session_id=session.id, state=session.state, detail=session.detail
        )

    try:
        identity = await github.poll_device_flow(
            settings.moonphase_github_client_id, session.flow
        )
    except github.GitHubError as exc:
        session.state = "error"
        session.detail = str(exc)
        return GitHubDeviceOut(
            session_id=session.id, state=session.state, detail=session.detail
        )

    if identity is None:
        return GitHubDeviceOut(
            session_id=session.id,
            state=session.state,
            user_code=session.flow.user_code,
            verification_uri=session.flow.verification_uri,
            interval=session.flow.interval,
        )

    async with service_session() as conn:
        await queries.upsert_vcs_credential_privileged(
            conn,
            org_id=UUID(session.org_id),
            provider="github",
            auth_mode="oauth_device",
            account=identity.account,
            scopes=identity.scopes,
            token=identity.token,
            created_by=principal.user_id,
        )
    await _prefill_git_identity(
        principal, UUID(session.org_id), identity.name, identity.email
    )

    session.state = "complete"
    session.identity = identity
    return GitHubDeviceOut(
        session_id=session.id, state=session.state, account=identity.account
    )


@router.post("/github/token", response_model=WorkspaceProfileOut)
async def set_github_token(
    payload: GitHubTokenIn, principal: Principal = Depends(current_principal)
) -> WorkspaceProfileOut:
    org_id = await _resolve_org(principal, payload.org_id)
    try:
        identity = await github.verify_token(payload.token)
    except github.GitHubError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    async with service_session() as conn:
        await queries.upsert_vcs_credential_privileged(
            conn,
            org_id=org_id,
            provider="github",
            auth_mode="personal_token",
            account=identity.account,
            scopes=identity.scopes,
            token=identity.token,
            created_by=principal.user_id,
        )
    await _prefill_git_identity(principal, org_id, identity.name, identity.email)
    return await _build_out(principal, org_id)


@router.delete("/github", response_model=WorkspaceProfileOut)
async def disconnect_github(
    org_id: UUID | None = None, principal: Principal = Depends(current_principal)
) -> WorkspaceProfileOut:
    resolved = await _resolve_org(principal, org_id)
    async with service_session() as conn:
        await queries.delete_vcs_credential_privileged(conn, resolved, "github")
    return await _build_out(principal, resolved)


@router.get("/github/available")
async def github_device_available() -> dict[str, bool]:
    """Whether the device flow is configured, so the UI can hide it if not."""
    return {"device_flow": bool(get_settings().moonphase_github_client_id)}


@router.get("/github/repos", response_model=list[GitHubRepoOut])
async def list_github_repos(
    org_id: UUID | None = None, principal: Principal = Depends(current_principal)
) -> list[GitHubRepoOut]:
    resolved = await _resolve_org(principal, org_id)
    async with service_session() as conn:
        row = await queries.get_vcs_credential_privileged(conn, resolved, "github")
    if row is None:
        raise HTTPException(
            status_code=409,
            detail="Connect GitHub in Settings → Accounts before picking a repository.",
        )

    try:
        repos = await github.list_repos(row["token"])
    except github.GitHubError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    return [
        GitHubRepoOut(
            full_name=repo.full_name,
            clone_url=repo.clone_url,
            private=repo.private,
            description=repo.description,
            pushed_at=repo.pushed_at,
        )
        for repo in repos
    ]


# Re-exported for the app factory.
__all__ = ["router", "status"]
