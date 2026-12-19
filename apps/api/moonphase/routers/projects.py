"""Project lifecycle: provision a container, run a harness inside it."""

from __future__ import annotations

import asyncio
import logging
import shlex
import time
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import text

from .. import (
    account_usage,
    agy_sandbox,
    docker_remote,
    environments,
    imagebuild,
    leftovers,
    preview,
    queries,
    runtime,
    sessions,
    ssh,
    workspaces,
)
from .. import harness as harness_registry
from .. import (
    profile as profile_module,
)
from ..auth import Principal, current_principal
from ..config import get_settings
from ..db import service_session, user_session
from ..harness import HarnessKind, SessionSpace
from ..harness.antigravity import settings_from_profile
from ..runtime import (
    CAN_ADMINISTER,
    CAN_CONTROL,
    CAN_DELETE,
    CAN_OBSERVE,
    Forbidden,
    NotFound,
)
from ..schemas import (
    AccountChoiceIn,
    DockerAccessIn,
    LeftoverKeptOut,
    LeftoversCleanIn,
    LeftoversCleanOut,
    LeftoverSessionOut,
    LeftoversOut,
    ProjectCreate,
    ProjectOut,
    RenameIn,
    SendKeysIn,
    SessionCreateIn,
    SessionOut,
    SessionStartIn,
    UncommittedOut,
)
from ..ssh import SSHError

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/projects", tags=["projects"])


def _to_out(row: dict[str, Any]) -> ProjectOut:
    return ProjectOut.model_validate(row)


def _container_name(slug: str, project_id: UUID) -> str:
    # The id suffix keeps two orgs' identically-named projects from colliding
    # on a shared server, where Docker names are a flat global namespace.
    return f"mp-{slug}-{str(project_id)[:8]}"


def _require_sysbox_if_docker_access(server: dict[str, Any], docker_access: bool) -> None:
    """Refuse outright rather than let provisioning fail deep in the background.

    A Pydantic validator can't do this — it needs the server row, which is a
    database lookup — so it lives here instead, same as the harness-credential
    check just below it in create_project.
    """
    if docker_access and not server.get("sysbox_version"):
        raise HTTPException(
            status_code=422,
            detail=(
                f"Server '{server['name']}' does not have Sysbox installed. "
                "Install Sysbox on the server before enabling Docker access "
                "for a project."
            ),
        )


@router.get("", response_model=list[ProjectOut])
async def list_projects(
    server_id: UUID | None = None, principal: Principal = Depends(current_principal)
) -> list[ProjectOut]:
    async with user_session(principal.claims) as conn:
        rows = await queries.list_projects(conn, server_id)
    return [_to_out(r) for r in rows]


@router.get("/{project_id}", response_model=ProjectOut)
async def get_project(
    project_id: UUID, principal: Principal = Depends(current_principal)
) -> ProjectOut:
    async with user_session(principal.claims) as conn:
        row = await queries.get_project(conn, project_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Project not found.")
    return _to_out(row)


@router.post("", response_model=ProjectOut, status_code=status.HTTP_201_CREATED)
async def create_project(
    payload: ProjectCreate, principal: Principal = Depends(current_principal)
) -> ProjectOut:
    """Create the row, then provision the container.

    Provisioning failures leave the project in `error` with a readable detail
    rather than rolling back, so the user can fix the cause (bad repo URL, full
    disk) and retry without re-entering anything.
    """
    settings = get_settings()
    del settings  # image comes from the project's environment, below

    async with user_session(principal.claims) as conn:
        environment_rows = await queries.list_environments(conn)
    known = {env.key for env in environments.merge(environment_rows)}
    if payload.environment and payload.environment not in known:
        raise HTTPException(
            status_code=422,
            detail=(
                f"Unknown environment {payload.environment!r}. "
                f"Available: {', '.join(sorted(known))}."
            ),
        )
    environment = environments.resolve(payload.environment, environment_rows)

    async with user_session(principal.claims) as conn:
        server = await queries.get_server(conn, payload.server_id)
        if server is None:
            raise HTTPException(status_code=404, detail="Server not found.")
        if server["status"] != "online":
            raise HTTPException(
                status_code=409,
                detail=(
                    f"Server '{server['name']}' is {server['status']}. "
                    "Bootstrap it successfully before creating projects."
                ),
            )
        _require_sysbox_if_docker_access(server, payload.docker_access)

        # A project on a server someone lent you is yours, not theirs: it
        # belongs to your organization, runs on your Claude account, and is
        # invisible to them beyond the fact that it exists.
        if server["shared"]:
            owning_org = await queries.personal_org_id(conn)
            if owning_org is None:
                raise HTTPException(
                    status_code=409,
                    detail="You have no personal organization to own this project.",
                )
        else:
            owning_org = server["org_id"]

    async with service_session() as conn:
        credential = await queries.resolve_harness_credential_privileged(
            conn, org_id=owning_org, project_id=owning_org,
            harness=payload.harness,
        )
    if credential is None:
        harness_name = harness_registry.get(payload.harness).display_name
        raise HTTPException(
            status_code=409,
            detail=(
                f"{harness_name} is not connected. Sign in once in Settings and "
                "every project will use it."
            ),
        )

    async with user_session(principal.claims) as conn:
        base_slug = queries.slugify(payload.name)
        slug = base_slug
        suffix = 1
        while not await queries.slug_is_free(conn, payload.server_id, slug):
            suffix += 1
            slug = f"{base_slug}-{suffix}"

        try:
            row = await queries.insert_project(
                conn,
                org_id=owning_org,
                server_id=payload.server_id,
                name=payload.name.strip(),
                slug=slug,
                harness=payload.harness,
                environment=environment.key,
                repo_url=payload.repo_url,
                container_name="",  # filled in below, once we know the id
                workspace_volume="",
                home_volume="",
                preview_port=None,
                created_by=principal.user_id,
                docker_access=payload.docker_access,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc

        project_id = row["id"]
        container = _container_name(slug, project_id)
        workspace_volume = f"{container}-workspace"
        home_volume = f"{container}-home"
        await queries.set_project_container(
            conn,
            project_id,
            container_name=container,
            workspace_volume=workspace_volume,
            home_volume=home_volume,
        )

    # Returned while the work is still going on. Provisioning pulls or builds an
    # environment image, and on a server that has never run one that is minutes
    # — long enough for the browser to give up on the request and report a
    # network error for a project that was being created perfectly well.
    #
    # The row already exists and says `creating`, so the client has something to
    # poll and something to show.
    task = asyncio.create_task(
        _provision_in_background(
            principal,
            project_id=project_id,
            org_id=owning_org,
            server_id=payload.server_id,
            container=container,
            workspace_volume=workspace_volume,
            home_volume=home_volume,
            environment=environment,
            repo_url=payload.repo_url,
            cpus=payload.cpus,
            memory=payload.memory,
            docker_access=payload.docker_access,
        )
    )
    _background.add(task)
    task.add_done_callback(_background.discard)

    async with user_session(principal.claims) as conn:
        await queries.update_project_state(
            conn,
            project_id,
            status="creating",
            status_detail="Preparing the environment. First time on a server is slow.",
        )
        fresh = await queries.get_project(conn, project_id)
    assert fresh is not None
    return _to_out(fresh)


# Held so the event loop does not collect a task that nothing is awaiting.
_background: set[asyncio.Task] = set()


async def _provision_in_background(
    principal: Principal,
    *,
    project_id: UUID,
    org_id: UUID,
    server_id: UUID,
    container: str,
    workspace_volume: str,
    home_volume: str,
    environment: environments.Environment,
    repo_url: str | None,
    cpus: str | None,
    memory: str | None,
    docker_access: bool = False,
) -> None:
    """Do the slow half, and write the outcome where the client is looking.

    Every failure has to land on the row: there is no request left to raise
    into, and a project stuck at `creating` with nothing said about it is the
    worst of the possible outcomes.
    """
    async def say(message: str) -> None:
        async with service_session() as conn:
            await queries.update_project_state(
                conn, project_id, status="creating", status_detail=message
            )

    try:
        container_id = await _provision_container(
            principal,
            org_id=org_id,
            server_id=server_id,
            container=container,
            workspace_volume=workspace_volume,
            home_volume=home_volume,
            environment=environment,
            repo_url=repo_url,
            preview_port=None,
            cpus=cpus,
            memory=memory,
            docker_access=docker_access,
            progress=say,
        )
    except Exception as exc:  # noqa: BLE001 — the row is the only place to report
        log.warning("provisioning project %s failed: %s", project_id, exc)
        async with service_session() as conn:
            await queries.update_project_state(
                conn, project_id, status="error", status_detail=str(exc)[:500]
            )
        return

    async with service_session() as conn:
        await queries.update_project_state(
            conn,
            project_id,
            status="running",
            status_detail=None,
            container_id=container_id,
        )
        # Deliberately no session row here. A session belongs to a person and
        # runs on their subscription, so it is created the first time someone
        # opens the project — not speculatively at provision time on behalf of
        # whoever happened to click Create.


async def _provision_container(
    principal: Principal,
    *,
    org_id: UUID,
    server_id: UUID,
    container: str,
    workspace_volume: str,
    home_volume: str,
    environment: environments.Environment,
    repo_url: str | None,
    preview_port: int | None,
    cpus: str | None,
    memory: str | None,
    docker_access: bool = False,
    progress: Callable[[str], Awaitable[None]] | None = None,
) -> str:
    async def say(message: str) -> None:
        if progress is not None:
            await progress(message)

    target = await runtime.load_server_target(
        principal.claims, server_id, require=CAN_CONTROL
    )
    conn_ssh = await ssh.pool.get(target)

    # Environments are recipes, not published images: build on the server the
    # first time one is used. The tag encodes the recipe, so this is a no-op
    # afterwards and a fresh build whenever the definition changes.
    #
    # Announced before it starts rather than after: this is the step that takes
    # minutes, and a progress line that only appears once the slow part is over
    # is no use to the person watching it.
    await say("Building the environment image. First time on this server only.")
    built = await imagebuild.ensure_image(
        conn_ssh,
        tag=environment.image,
        base_image=environment.base_image,
        setup_script=environment.setup_script,
    )
    if built:
        log.info("built %s on server %s", environment.image, server_id)
    image = environment.image

    await say("Creating the container.")
    await docker_remote.volume_create(conn_ssh, workspace_volume, project=container)
    await docker_remote.volume_create(conn_ssh, home_volume, project=container)

    existing = await docker_remote.inspect(conn_ssh, container)
    if existing is not None:
        await docker_remote.remove(conn_ssh, container)

    ports = {preview_port: preview_port} if preview_port else None
    container_id = await docker_remote.run_container(
        conn_ssh,
        name=container,
        image=image,
        workspace_volume=workspace_volume,
        home_volume=home_volume,
        published_ports=ports,
        cpus=cpus,
        memory=memory,
        runtime="sysbox-runc" if docker_access else None,
    )

    # The home volume shadows the image's /home/dev on first use, so ownership
    # has to be fixed from outside before the dev user touches it.
    await docker_remote.exec_capture(
        conn_ssh, container, ["chown", "-R", "dev:dev", "/home/dev", "/workspace"],
        user="root", timeout=120,
    )

    if repo_url:
        # The caller's own GitHub credential, which is what a private repository
        # needs and what this step never had.
        async with service_session() as conn:
            row = await queries.get_vcs_credential_privileged(conn, org_id, "github")
        await _clone(conn_ssh, container, repo_url, _vcs_token(row))

    return container_id


def _vcs_token(row: dict | None) -> str | None:
    """The GitHub token from a credential row, if there is one.

    Already decrypted by the query, which is where that belongs.
    """
    return (row or {}).get("token") or None

# Where the clone's credentials live for the length of one command. Outside the
# workspace volume on purpose: the volume outlives this and is what the agent
# works in, and a token sitting in it would outlive the reason for it.
_CLONE_CREDENTIALS = "/tmp/.moonphase-clone-credentials"


async def _clone(
    conn_ssh: Any, container: str, repo_url: str, token: str | None
) -> None:
    """Clone the project's repository, with the account's GitHub credential.

    It had none, which is why cloning a private repository failed with "could
    not read Username for 'https://github.com': No such device or address" —
    git asking for a password down a pipe with no terminal on the other end.
    Sessions have had a credential helper all along; this runs before any
    session exists, so it needed its own.

    The token goes into a file over stdin rather than into the command, so it
    stays out of the process list on the host. `-c` rather than `git config`,
    so none of it is written into the clone's own config — the token would
    otherwise sit in `.git/config` in a volume that outlives this, readable by
    anything the agent later runs.
    """
    settings: list[str] = [
        # Fail rather than block. Without this git waits on a prompt that
        # nothing can answer, and reports the confusing error above instead of
        # saying it needed a credential.
        "-c",
        "core.askPass=",
    ]
    env = {"GIT_TERMINAL_PROMPT": "0"}

    if token:
        await profile_module.write_file(
            conn_ssh,
            container,
            _CLONE_CREDENTIALS,
            f"https://x-access-token:{token}@github.com\n",
            mode="600",
        )
        settings += [
            "-c",
            f"credential.helper=store --file={_CLONE_CREDENTIALS}",
            # An address the agent found written as ssh cannot work here: there
            # is no key in the container. The same rewrite a session gets.
            "-c",
            "url.https://github.com/.insteadOf=git@github.com:",
            "-c",
            "url.https://github.com/.insteadOf=ssh://git@github.com/",
        ]

    try:
        clone = await docker_remote.exec_capture(
            conn_ssh,
            container,
            ["git", *settings, "clone", "--depth", "50", repo_url, "."],
            workdir="/workspace",
            env=env,
            timeout=900,
        )
    finally:
        # Always, including when the clone raised. A token left in the container
        # is the failure this whole arrangement exists to avoid.
        await docker_remote.exec_capture(
            conn_ssh, container, ["rm", "-f", _CLONE_CREDENTIALS], timeout=30
        )

    if clone.ok:
        return

    reason = (clone.stderr or clone.stdout).strip()[:400]
    if not token:
        looks_private = any(
            hint in reason.lower()
            for hint in ("could not read username", "authentication", "not found", "denied")
        )
        if looks_private:
            raise SSHError(
                "Could not clone that repository, and no GitHub account is "
                "connected — private repositories need one. Connect GitHub in "
                f"Settings → Accounts and try again.\n\n{reason}"
            )
    raise SSHError(f"Container started but `git clone` failed: {reason}")


@router.post("/{project_id}/start", response_model=ProjectOut)
async def start_project(
    project_id: UUID, principal: Principal = Depends(current_principal)
) -> ProjectOut:
    """Start a stopped container (after a host reboot, say)."""
    try:
        ctx = await runtime.load_project_context(principal.claims, project_id)
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    conn_ssh = await ssh.pool.get(ctx.target)
    try:
        await docker_remote.start(conn_ssh, ctx.container)
        await repair_if_tmux_unusable(principal, ctx, conn_ssh)
    except SSHError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    async with user_session(principal.claims) as conn:
        await queries.update_project_state(
            conn, project_id, status="running", status_detail=None
        )
        row = await queries.get_project(conn, project_id)
    assert row is not None
    return _to_out(row)


@router.post("/{project_id}/stop", response_model=ProjectOut)
async def stop_project(
    project_id: UUID, principal: Principal = Depends(current_principal)
) -> ProjectOut:
    try:
        ctx = await runtime.load_project_context(principal.claims, project_id)
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    conn_ssh = await ssh.pool.get(ctx.target)
    await docker_remote.stop(conn_ssh, ctx.container)
    # The ports behind them are gone; leaving listeners open would advertise
    # previews that refuse every connection.
    await preview.registry.close_project(str(project_id))

    async with user_session(principal.claims) as conn:
        await queries.update_project_state(
            conn, project_id, status="stopped", status_detail=None
        )
        # Every session in the container went down with it, not just the
        # caller's — leaving other people's rows saying "running" would have
        # the sidebar claim their agent is still working.
        await queries.mark_sessions_stopped(conn, project_id)
        row = await queries.get_project(conn, project_id)
    assert row is not None
    return _to_out(row)


# --- sessions ---------------------------------------------------------------
#
# A session belongs to one person. Sharing a project shares the code and the
# machine, never the coding subscription behind them: you drive your own
# sessions and may watch anybody's, so no work ever runs on an account other
# than its owner's. Each session gets its own HOME — credentials, harness
# config, history, git identity — and its own git worktree, so two agents in
# one container neither authenticate as each other nor overwrite each other.


def _unique_name(base: str, blocked: set[str]) -> str:
    """`base`, or `base-2`, `base-3`, ... — whichever is not in `blocked`."""
    if base not in blocked:
        return base
    suffix = 2
    while f"{base}-{suffix}" in blocked:
        suffix += 1
    return f"{base}-{suffix}"


def _session_name_for(
    principal: Principal, taken: set[str], also_avoid: set[str] = frozenset()
) -> str:
    """A default session name derived from who is asking.

    Names used to be incidental ("moonphase"); now they identify a person in a
    list other people also appear in, and they end up in a branch name. The
    local part of the email is the closest thing to a handle we have without
    asking for one.

    `also_avoid` is for a branch left over from a session of the same name
    that was closed earlier: the name is deterministic, so without dodging it
    too, every session opened without typing a name would keep resuming
    someone's very first one instead of starting clean. `taken` alone — the
    names in use right now — would not catch that, because closing a session
    frees its name for reuse on purpose.
    """
    base = sessions.sanitise_name((principal.email or "session").split("@")[0])
    return _unique_name(base, taken | also_avoid)


async def _current_image_for(principal: Principal, project: dict[str, Any]) -> str | None:
    """The image this project *would* be created with today, or None if unknown.

    None rather than an exception: an environment that no longer resolves — a
    custom one someone deleted — must not stop the container starting. It only
    means we cannot judge staleness, which is the same as having nothing to say.
    """
    try:
        async with user_session(principal.claims) as conn:
            rows = await queries.list_environments(conn)
        return environments.resolve(project.get("environment"), rows).image
    except Exception:  # noqa: BLE001 — staleness is advisory, never fatal
        return None


async def _recreate_if_stale(
    principal: Principal,
    ctx: runtime.ProjectContext,
    container: docker_remote.ContainerInfo,
) -> bool:
    """Rebuild a container whose image or runtime is not the one it should have.

    A container keeps its creation-time image for life; there is no changing
    it without recreating. So every fix that lands in the image — a new
    RECIPE_VERSION, a rebuilt base — reaches existing projects only if
    something recreates them, and until v0.10.6 nothing did. The symptom that
    forced this was a real one: after the worker's kernel changed, Sysbox's
    ID-mapped mounts stopped resolving the old images' layer ownership, so
    every root-owned binary showed up as `nobody` inside the container and
    `sudo` refused to run at all — breaking the one thing Docker access
    depends on. Bumping RECIPE_VERSION fixed new containers and left every
    existing one broken, with nothing to do but recreate it by hand.

    Only the container is replaced. Both volumes carry the actual work and are
    reattached by name, which is what makes this safe enough to do without
    asking: `/home/dev` and `/workspace` come back exactly as they were, and
    what is lost is whatever was installed into the container's own layer —
    which, on a container this check considers stale, is not reachable anyway.
    """
    wanted = await _current_image_for(principal, ctx.project)
    stale_image = bool(wanted and container.image and container.image != wanted)
    # The runtime is fixed at creation the same way, and Docker access can now
    # be switched after it: the container follows on its next start. Unknown
    # (an older daemon, a stub) is left alone, as an unknown image is.
    wrong_runtime = bool(container.runtime) and (
        (container.runtime == "sysbox-runc") != bool(ctx.project.get("docker_access"))
    )
    if not stale_image and not wrong_runtime:
        return False

    log.info(
        "recreating %s: image %s (current %s), runtime %s (docker access %s)",
        ctx.container,
        container.image,
        wanted,
        container.runtime,
        bool(ctx.project.get("docker_access")),
    )
    await _recreate_container(principal, ctx)
    return True


async def _recreate_container(principal: Principal, ctx: runtime.ProjectContext) -> None:
    """Replace the container with a fresh one from its image, keeping both
    volumes. See `_recreate_if_stale` for why that is safe to do unasked."""
    project = ctx.project
    await _provision_container(
        principal,
        org_id=project["org_id"],
        server_id=project["server_id"],
        container=ctx.container,
        workspace_volume=project["workspace_volume"],
        home_volume=project["home_volume"],
        environment=environments.resolve(
            project.get("environment"),
            await _environment_rows(principal),
        ),
        repo_url=project.get("repo_url"),
        preview_port=project.get("preview_port"),
        cpus=None,
        memory=None,
        docker_access=bool(project.get("docker_access")),
    )


# Exits 0 when the dev user's tmux directory is there but no longer the dev
# user's. Read as root: the dev user cannot always stat it.
_TMUX_DIR_UNUSABLE = (
    'd=/tmp/tmux-$(id -u dev); [ -e "$d" ] || exit 1; '
    '[ "$(stat -c %u "$d")" != "$(id -u dev)" ]'
)


async def _tmux_dir_unusable(conn_ssh: Any, container: str) -> bool:
    """Whether tmux will refuse to start here, and nothing in the container
    can fix it.

    Seen on a Sysbox container after the host rebooted: what it had written
    to its own layer — /tmp, not the volumes — came back owned by an id the
    restarted container no longer maps, `nobody` from inside. tmux refuses a
    socket directory that is not its user's ("directory /tmp/tmux-1001 has
    unsafe permissions"), so no session can start, and root in the container
    cannot remove or rename it: /tmp is sticky, and the owner is not one of
    its ids. A new container from the same image, both volumes reattached,
    is clean. Nothing can be running to lose — tmux could not start.
    """
    result = await docker_remote.exec_capture(
        conn_ssh, container, ["sh", "-c", _TMUX_DIR_UNUSABLE], user="root", timeout=30
    )
    return result.ok


async def repair_if_tmux_unusable(
    principal: Principal, ctx: runtime.ProjectContext, conn_ssh: Any
) -> bool:
    """Recreate a running container tmux cannot start in. Every path that
    starts a container calls this after: the terminal, Start, a session."""
    if not await _tmux_dir_unusable(conn_ssh, ctx.container):
        return False
    log.info("recreating %s: its tmux directory is no longer its user's", ctx.container)
    await _recreate_container(principal, ctx)
    return True


async def _environment_rows(principal: Principal) -> list[dict[str, Any]]:
    async with user_session(principal.claims) as conn:
        return await queries.list_environments(conn)


async def _start_container(
    principal: Principal,
    ctx: runtime.ProjectContext,
) -> Any:
    """Get the project's container running, and its SSH connection. Returns conn_ssh."""
    conn_ssh = await ssh.pool.get(ctx.target)
    container = await docker_remote.inspect(conn_ssh, ctx.container)
    if container is None:
        raise HTTPException(status_code=409, detail="The project container is gone.")
    if await _recreate_if_stale(principal, ctx, container):
        # _provision_container leaves the new container running.
        return conn_ssh
    if container.state != "running":
        await docker_remote.start(conn_ssh, ctx.container)
    await repair_if_tmux_unusable(principal, ctx, conn_ssh)
    return conn_ssh


async def _prepare_space(
    principal: Principal,
    ctx: runtime.ProjectContext,
    name: str,
    profile: Any,
    *,
    start_branch: str | None = None,
    start_commit: str | None = None,
    conn_ssh: Any = None,
) -> tuple[Any, workspaces.Worktree]:
    """Give a session somewhere private to live. Returns (space, worktree).

    `start_branch` or `start_commit` is where a brand-new session's worktree
    should start from; it is ignored if `name` already has a branch on disk,
    since resuming that is the point. `conn_ssh` lets a caller that already
    started the container reuse the connection rather than fetching it again.
    """
    conn_ssh = conn_ssh or await _start_container(principal, ctx)

    worktree = await workspaces.ensure_worktree(
        conn_ssh,
        ctx.container,
        name,
        author_name=profile.git_user_name or (principal.email or "Moonphase"),
        author_email=profile.git_user_email or (principal.email or "moonphase@localhost"),
        start_branch=start_branch,
        start_commit=start_commit,
        token=profile.vcs_credential.token if profile.vcs_credential else None,
    )
    return sessions.space_for(name, worktree.workdir), worktree


async def _agy_sandbox_note(
    principal: Principal,
    ctx: runtime.ProjectContext,
    conn_ssh: Any,
    harness_kind: str,
    profile: Any,
) -> str | None:
    """Ready agy's sandbox for a session about to start in Auto Mode.

    See `agy_sandbox`. Before the launch, because agy looks once, as it
    starts. Never in the way of starting it: whatever goes wrong here only
    means agy asks before each command, which it says itself.
    """
    if harness_kind != HarnessKind.ANTIGRAVITY:
        return None
    if settings_from_profile(profile).get("agentMode") != "auto":
        return None
    try:
        async with user_session(principal.claims) as conn:
            server = await queries.get_server(conn, ctx.project["server_id"])
        return await agy_sandbox.prepare(
            conn_ssh,
            ctx.container,
            administers_server=(server or {}).get("access") in CAN_ADMINISTER,
        )
    except Exception as exc:  # noqa: BLE001 — never fatal, see above
        log.warning("agy sandbox: not prepared for %s: %s", ctx.container, exc)
        return None


def _notes(*notes: str | None) -> str | None:
    return " ".join(n for n in notes if n) or None


async def _profile_or_409(
    principal: Principal,
    ctx: runtime.ProjectContext,
    session: str | None = None,
    account_id: UUID | None = None,
    harness_kind: str | None = None,
) -> Any:
    target_harness = harness_kind or ctx.harness
    profile = await runtime.load_session_profile(
        principal.claims, ctx.project, target_harness, session, account_id=account_id
    )
    if not profile.has_harness_auth:
        harness_name = harness_registry.get(target_harness).display_name
        raise HTTPException(
            status_code=409,
            detail=(
                f"{harness_name} is not connected to your account. A session "
                "runs on the subscription of whoever started it, so it has to "
                "be yours — connect it in Settings."
            ),
        )
    return profile


@router.get("/{project_id}/branches", response_model=list[str])
async def list_branches(
    project_id: UUID, principal: Principal = Depends(current_principal)
) -> list[str]:
    """Branches worth offering as a new session's starting point.

    Same access as creating a session: picking where a session starts from is
    part of starting it.
    """
    try:
        ctx = await runtime.load_project_context(principal.claims, project_id)
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    profile = await runtime.load_session_profile(
        principal.claims, ctx.project, ctx.harness
    )
    conn_ssh = await _start_container(principal, ctx)
    return await workspaces.list_branches(
        conn_ssh,
        ctx.container,
        token=profile.vcs_credential.token if profile.vcs_credential else None,
    )


@router.get("/{project_id}/sessions", response_model=list[SessionOut])
async def list_sessions(
    project_id: UUID,
    live: bool = False,
    principal: Principal = Depends(current_principal),
) -> list[SessionOut]:
    """Every session in this project, yours first.

    `live` costs an SSH round trip and is off by default. Merely listing what
    exists must not open a connection to the machine — the sidebar shows every
    session of every project, and a server that is asleep or unreachable should
    not make the list slow or empty. Ask for it when you are looking at a
    session and the attached-device count means something.

    That count comes from tmux rather than the database when it is asked for: a
    stored one goes stale the moment a client drops, and a wrong "2 devices
    attached" is worse than none.
    """
    async with user_session(principal.claims) as conn:
        project = await queries.get_project(conn, project_id)
        if project is None:
            raise HTTPException(status_code=404, detail="Project not found.")
        rows = await queries.get_sessions(conn, project_id)

    live_counts: dict[str, int] = {}
    if live and project.get("container_name") and project["status"] == "running":
        try:
            ctx = await runtime.load_project_context(
                principal.claims, project_id, require=CAN_OBSERVE
            )
            conn_ssh = await ssh.pool.get(ctx.target)
            live_counts = await sessions.client_counts(conn_ssh, ctx.container)
        except (SSHError, NotFound, Forbidden) as exc:
            # An unreachable server should not blank the list; the rows are
            # still the truth about which sessions exist.
            log.debug("could not read live session state: %s", exc)

    return [
        SessionOut.model_validate(
            {
                **row,
                "alive": row["tmux_session"] in live_counts,
                "attached_clients": live_counts.get(str(row["tmux_session"]), 0),
            }
        )
        for row in rows
    ]


@router.post(
    "/{project_id}/sessions",
    response_model=SessionOut,
    status_code=status.HTTP_201_CREATED,
)
async def create_session(
    project_id: UUID,
    payload: SessionCreateIn | None = None,
    principal: Principal = Depends(current_principal),
) -> SessionOut:
    """Start a session of your own in this project.

    Yours in every sense that matters: your credentials, your git identity,
    your branch. Someone else's session in the same project is unaffected by
    this one existing, and neither can see the other's account.
    """
    try:
        ctx = await runtime.load_project_context(principal.claims, project_id)
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    async with user_session(principal.claims) as conn:
        existing = await queries.get_sessions(conn, project_id)
    taken = {str(row["tmux_session"]) for row in existing}

    conn_ssh = await _start_container(principal, ctx)

    requested = payload.name if payload and payload.name else None
    if requested:
        name = sessions.sanitise_name(requested)
        if name in taken:
            raise HTTPException(
                status_code=409,
                detail=f"This project already has a session called {name!r}.",
            )
    else:
        # No name given: pick one that is not just unused right now but has no
        # leftover branch either, so "New session" reliably starts clean
        # instead of quietly resuming whoever's session this name last was.
        also_avoid = await workspaces.existing_branch_names(conn_ssh, ctx.container)
        name = _session_name_for(principal, taken, also_avoid)

    session_harness = payload.harness if (payload and payload.harness) else ctx.harness
    account_id = payload.account_id if payload else None
    if account_id is not None:
        await _own_account(principal, account_id, session_harness)

    # After the name is settled, because the profile now carries this
    # session's own configuration layer and there is no session without a
    # name to ask about. No row exists yet, so only the org and project
    # layers can contribute here.
    profile = await _profile_or_409(
        principal, ctx, name, account_id, harness_kind=session_harness
    )

    requested_branch = payload.branch if payload and payload.branch else None
    space, worktree = await _prepare_space(
        principal, ctx, name, profile, start_branch=requested_branch, conn_ssh=conn_ssh
    )

    sandbox_note = await _agy_sandbox_note(principal, ctx, conn_ssh, session_harness, profile)
    try:
        await sessions.ensure_session(
            conn_ssh,
            ctx.container,
            harness_kind=session_harness,
            workspace_profile=profile,
            session=name,
            space=space,
        )
    except SSHError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    async with user_session(principal.claims) as conn:
        row = await queries.upsert_session(
            conn,
            project_id=project_id,
            harness=session_harness,
            tmux_session=name,
            state="running",
            user_id=principal.user_id,
            workdir=worktree.workdir,
            home_dir=space.home,
            branch=worktree.branch,
            transcript_path=harness_registry.get(session_harness).transcript_dir(space),
            mark_started=True,
        )
    if account_id is not None:
        async with service_session() as conn:
            await queries.set_session_harness_account(conn, project_id, name, account_id)
        row = {**row, "harness_credential_id": account_id}
    return SessionOut.model_validate(
        {
            **row,
            "alive": True,
            "attached_clients": 0,
            "start_note": _notes(worktree.note, sandbox_note),
        }
    )


@router.post("/{project_id}/sessions/start", response_model=SessionOut)
async def start_session(
    project_id: UUID,
    payload: SessionStartIn | None = None,
    principal: Principal = Depends(current_principal),
) -> SessionOut:
    """Make sure the caller has a running session here. Safe to call on open.

    With no name it resolves to the caller's own session, creating one if this
    is their first time in the project. It will never adopt somebody else's:
    that would run their subscription on this caller's keystrokes.
    """
    options = payload or SessionStartIn()

    try:
        ctx = await runtime.load_project_context(principal.claims, project_id)
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    async with user_session(principal.claims) as conn:
        rows = await queries.get_sessions(conn, project_id)

    taken = {str(row["tmux_session"]) for row in rows}
    mine = [row for row in rows if row.get("is_mine")]

    if options.session:
        name = sessions.sanitise_name(options.session)
        owned = next((r for r in rows if str(r["tmux_session"]) == name), None)
        if owned is not None and not owned.get("is_mine"):
            raise Forbidden(
                f"Session {name!r} belongs to someone else. You can watch it, "
                "but starting or restarting it would run it on their account."
            )
        conn_ssh = await _start_container(principal, ctx)
    elif mine:
        name = str(mine[0]["tmux_session"])
        conn_ssh = await _start_container(principal, ctx)
    else:
        # First attach, no name given: same deal as an unnamed `create_session`
        # — dodge a branch left over from a same-named session closed earlier,
        # so this does not silently resume someone's very first session.
        conn_ssh = await _start_container(principal, ctx)
        also_avoid = await workspaces.existing_branch_names(conn_ssh, ctx.container)
        name = _session_name_for(principal, taken, also_avoid)

    # A session's home and checkout are fixed when it is created. Moving a
    # running one would point it at a directory its harness has never seen and
    # leave its real state orphaned — so an existing session keeps what it was
    # given, and only a restart (which recreates it anyway) adopts the current
    # layout. That is also the upgrade path for sessions made before sessions
    # had owners, which still live in the container's shared home.
    existing = next((r for r in rows if str(r["tmux_session"]) == name), None)
    # The harness is fixed at creation too: its HOME, transcripts and account
    # are that harness's, and another one started over them would find none
    # of its own. A different harness is a new session.
    stored = str(existing["harness"]) if existing and existing.get("harness") else None
    if stored and options.harness and options.harness != stored:
        raise HTTPException(
            status_code=409,
            detail=(
                f"Session {name!r} runs {harness_registry.get(stored).display_name}. "
                "Start a new session to use another harness."
            ),
        )
    session_harness = stored or options.harness or ctx.harness
    profile = await _profile_or_409(principal, ctx, name, harness_kind=session_harness)

    start_note: str | None = None
    if existing is not None and not options.restart:
        space = SessionSpace(
            home=str(existing["home_dir"]), workdir=str(existing["workdir"])
        )
        workdir, branch = space.workdir, existing.get("branch")
    else:
        space, worktree = await _prepare_space(
            principal, ctx, name, profile, conn_ssh=conn_ssh
        )
        workdir, branch, start_note = worktree.workdir, worktree.branch, worktree.note

    start_note = _notes(
        start_note,
        await _agy_sandbox_note(principal, ctx, conn_ssh, session_harness, profile),
    )
    try:
        await sessions.ensure_session(
            conn_ssh,
            ctx.container,
            harness_kind=session_harness,
            workspace_profile=profile,
            session=name,
            space=space,
            restart=options.restart,
            resume=options.resume,
        )
    except SSHError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    async with user_session(principal.claims) as conn:
        row = await queries.upsert_session(
            conn,
            project_id=project_id,
            harness=session_harness,
            tmux_session=name,
            state="running",
            user_id=principal.user_id,
            workdir=workdir,
            home_dir=space.home,
            branch=branch,
            transcript_path=harness_registry.get(session_harness).transcript_dir(space),
            mark_started=True,
        )
    return SessionOut.model_validate({**row, "start_note": start_note})


# Said when a refusal comes after the agent was stopped: the work changed while
# the close was under way, so the check before it passed and the snapshot did
# not. Nothing has been deleted, but the session is no longer as it was.
_STOPPED_ALREADY = "Its agent was stopped, but nothing was deleted. "


def _too_big_to_keep(files: int, size: int, *, stopped: bool = False) -> HTTPException:
    """The refusal the app turns into "close anyway?"."""
    limit = workspaces.CLOSE_SNAPSHOT_MAX_BYTES / 1_000_000
    return HTTPException(
        status_code=409,
        detail={
            "code": "uncommitted_too_big",
            "message": (
                f"This session has {workspaces.describe_uncommitted(files, size)}: more "
                f"than the {limit:.0f} MB a hidden snapshot keeps. "
                f"{_STOPPED_ALREADY if stopped else ''}Closing it anyway deletes them."
            ),
            "files": files,
            "bytes": size,
        },
    )


def _nested_not_kept(nested: tuple[str, ...], *, stopped: bool = False) -> HTTPException:
    """The refusal for git repositories inside the checkout. A snapshot records
    only which commit each one is on, so what is in them cannot be kept."""
    one = len(nested) == 1
    return HTTPException(
        status_code=409,
        detail={
            "code": "nested_repos",
            "message": (
                f"{', '.join(nested)} "
                f"{'is a git repository of its' if one else 'are git repositories of their'} "
                f"own, and a hidden snapshot cannot keep what is in {'it' if one else 'them'}. "
                f"{_STOPPED_ALREADY if stopped else ''}Closing anyway deletes "
                f"{'it' if one else 'them'}; the rest of the uncommitted changes are still kept."
            ),
            "nested": list(nested),
        },
    )


def _not_saved(exc: Exception, *, stopped: bool = False) -> HTTPException:
    if stopped:
        said = (
            "Its agent was stopped, but this session's uncommitted changes could not be "
            "saved, so nothing was deleted."
        )
    else:
        said = "Could not save this session's uncommitted changes, so it was not closed."
    return HTTPException(
        status_code=409,
        detail={"code": "uncommitted_not_saved", "message": f"{said} Git said: {exc}"},
    )


def _refuse_unless_kept(found: workspaces.Preserved, *, stopped: bool = False) -> None:
    if found.too_big:
        raise _too_big_to_keep(found.files, found.bytes, stopped=stopped)
    if found.nested:
        raise _nested_not_kept(found.nested, stopped=stopped)


class _NotRunning(Exception):
    """The project's container is stopped or gone, so its files are out of reach."""


async def _require_running(conn_ssh: Any, container: str) -> None:
    # Every `docker exec` into a stopped container fails, which would read as
    # git failing to save the work, and be refused with a "close anyway" that
    # deletes nothing after all. Starting a stopped project just to close one
    # of its sessions is not this button's to do.
    found = await docker_remote.inspect(conn_ssh, container)
    if found is None or found.state != "running":
        raise _NotRunning(f"container {container} is {found.state if found else 'gone'}")


async def _session_to_close(
    principal: Principal, project_id: UUID, session_name: str
) -> tuple[dict[str, Any], dict[str, Any]]:
    """(project, session row), if the caller may close the session."""
    async with user_session(principal.claims) as conn:
        project = await queries.get_project(conn, project_id)
        if project is None:
            raise HTTPException(status_code=404, detail="Project not found.")
        row = await queries.get_session(conn, project_id, session_name)
    if row is None:
        raise HTTPException(status_code=404, detail="No such session.")
    if not row.get("is_mine") and project.get("access") != "admin":
        raise Forbidden(
            "That session belongs to someone else. Only they, or an owner of "
            "the project, can remove it."
        )
    return project, row


@router.get("/{project_id}/sessions/{name}/uncommitted", response_model=UncommittedOut)
async def session_uncommitted(
    project_id: UUID, name: str, principal: Principal = Depends(current_principal)
) -> UncommittedOut:
    """What closing this session would keep in a hidden snapshot.

    Asked by the close confirmation, so it can say how many files are kept
    rather than make a promise it cannot check. Only whoever may close the
    session may ask.
    """
    session_name = sessions.sanitise_name(name)
    await _session_to_close(principal, project_id, session_name)
    try:
        ctx = await runtime.load_project_context(
            principal.claims, project_id, require=CAN_OBSERVE
        )
        conn_ssh = await ssh.pool.get(ctx.target)
        await _require_running(conn_ssh, ctx.container)
        found = await workspaces.uncommitted(conn_ssh, ctx.container, session_name)
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except _NotRunning:
        # Closing it now touches nothing on disk, so there is nothing to count.
        return UncommittedOut(
            files=0,
            bytes=0,
            limit_bytes=workspaces.CLOSE_SNAPSHOT_MAX_BYTES,
            too_big=False,
            stopped=True,
        )
    except (SSHError, workspaces.SnapshotFailed) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return UncommittedOut(
        files=found.files,
        bytes=found.bytes,
        limit_bytes=workspaces.CLOSE_SNAPSHOT_MAX_BYTES,
        too_big=found.bytes > workspaces.CLOSE_SNAPSHOT_MAX_BYTES,
        nested=list(found.nested),
    )


@router.delete(
    "/{project_id}/sessions/{name}", status_code=status.HTTP_204_NO_CONTENT
)
async def delete_session(
    project_id: UUID,
    name: str,
    principal: Principal = Depends(current_principal),
    force: bool = False,
) -> None:
    """Kill a session and forget it.

    Yours to remove, or the project owner's to reclaim. The worktree goes with
    it, and so does everything else the session wrote to its home — caches,
    uploads, harness auth. What it had not committed is kept first, in a hidden
    snapshot a session of the same name gets back (see
    `workspaces.preserve_worktree`), and the branch survives as it always has:
    either may hold the only copy of work, and a "close this session" button
    should not be able to destroy that.

    Refused with 409 when that work cannot be kept — too big for a snapshot,
    git repositories inside the checkout, or git failed — unless `force`, which
    the app sends once the person has been told what will be lost.

    With the project's container stopped or gone, the row goes and nothing on
    disk is touched, the same as with an unreachable server.
    """
    session_name = sessions.sanitise_name(name)
    project, row = await _session_to_close(principal, project_id, session_name)

    try:
        ctx = await runtime.load_project_context(
            principal.claims, project_id, require=CAN_OBSERVE
        )
        conn_ssh = await ssh.pool.get(ctx.target)
        await _require_running(conn_ssh, ctx.container)
        author_name = principal.email or "Moonphase"
        author_email = principal.email or "moonphase@localhost"
        if not force:
            # Everything that could keep the work from being saved, tried
            # before anything is stopped so a refusal leaves the session exactly
            # as it was: the size, repositories inside the checkout, and git
            # capturing every file (one the agent made unreadable with sudo,
            # say), short of writing the ref. The real snapshot below runs once
            # the agent has stopped and cannot add more.
            try:
                checked = await workspaces.preserve_worktree(
                    conn_ssh,
                    ctx.container,
                    session_name,
                    author_name=author_name,
                    author_email=author_email,
                    check_only=True,
                )
            except workspaces.SnapshotFailed as exc:
                raise _not_saved(exc) from exc
            _refuse_unless_kept(checked)
        # What the session last saw of its account's plan limits, before its
        # HOME — and the status-line file in it — goes. The monitor reads it
        # every couple of minutes too; this is the last word.
        await account_usage.capture_before_removal(
            conn_ssh,
            ctx.container,
            {
                **row,
                "project_org_id": project.get("org_id"),
                "session_account_id": row.get("harness_credential_id"),
            },
            time.time(),
        )
        await sessions.kill_session(conn_ssh, ctx.container, session_name)
        workdir = workspaces.workdir_for(session_name)
        async with workspaces.worktree_lock(ctx.container, workdir):
            try:
                kept = await workspaces.preserve_worktree(
                    conn_ssh,
                    ctx.container,
                    session_name,
                    author_name=author_name,
                    author_email=author_email,
                    skip_nested=force,
                )
            except workspaces.SnapshotFailed as exc:
                if not force:
                    raise _not_saved(exc, stopped=True) from exc
                log.warning("closing %s without its uncommitted work: %s", session_name, exc)
            else:
                if not force:
                    _refuse_unless_kept(kept, stopped=True)
            await workspaces.remove_worktree(conn_ssh, ctx.container, session_name)
            await sessions.remove_session_home(conn_ssh, ctx.container, session_name)
    except (SSHError, NotFound, _NotRunning) as exc:
        # The row must still go: an unreachable server, or a stopped project,
        # should not leave a session the user cannot remove. Nothing on disk
        # was touched, and the directory it leaves is a leftover, whose cleanup
        # starts the container and snapshots it first.
        log.warning("could not clean up session %s: %s", session_name, exc)

    async with user_session(principal.claims) as conn:
        removed = await queries.delete_session_row(conn, project_id, session_name)
    if not removed:
        raise HTTPException(status_code=404, detail="No such session.")


async def _leftovers(
    principal: Principal, project_id: UUID
) -> tuple[Any, str, list[leftovers.SessionDirectory]]:
    """The project's left-over session directories, found fresh.

    Starts a stopped container but never recreates it: a recreate can mean
    building an image, and the reason someone is here is usually a full disk.
    """
    try:
        ctx = await runtime.load_project_context(
            principal.claims, project_id, require=CAN_ADMINISTER
        )
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    try:
        conn_ssh = await ssh.pool.get(ctx.target)
        container = await docker_remote.inspect(conn_ssh, ctx.container)
        if container is None:
            raise HTTPException(status_code=409, detail="The project container is gone.")
        if container.state != "running":
            await docker_remote.start(conn_ssh, ctx.container)
        directories = await leftovers.list_directories(conn_ssh, ctx.container)
        live = await leftovers.live_tmux_sessions(conn_ssh, ctx.container)
    except SSHError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    async with service_session() as conn:
        homes, names = await queries.session_claims_privileged(conn, project_id)

    found = leftovers.orphaned(
        directories,
        claimed_homes=homes,
        claimed_names=names,
        live_tmux=live,
        now=time.time(),
    )
    return conn_ssh, ctx.container, found


def _leftovers_out(found: list[leftovers.SessionDirectory]) -> LeftoversOut:
    return LeftoversOut(
        sessions=[
            LeftoverSessionOut(
                name=d.name,
                bytes=d.bytes,
                modified_at=datetime.fromtimestamp(d.modified_at, tz=UTC),
            )
            for d in found
        ],
        total_bytes=sum(d.bytes for d in found),
    )


@router.get("/{project_id}/leftovers", response_model=LeftoversOut)
async def get_leftovers(
    project_id: UUID, principal: Principal = Depends(current_principal)
) -> LeftoversOut:
    """Directories of sessions that no longer exist, with what deleting them frees."""
    _, _, found = await _leftovers(principal, project_id)
    return _leftovers_out(found)


@router.post("/{project_id}/leftovers/clean", response_model=LeftoversCleanOut)
async def clean_leftovers(
    project_id: UUID,
    payload: LeftoversCleanIn,
    principal: Principal = Depends(current_principal),
) -> LeftoversCleanOut:
    """Delete the left-over directories the caller confirmed.

    Only names that are still left over right now are touched — the list is
    found again rather than trusted, so a session started since the caller
    looked is never removed. Uncommitted work in a directory's checkout is
    snapshotted first; one whose work cannot be is kept, and listed with why,
    unless `force`.
    """
    conn_ssh, container, found = await _leftovers(principal, project_id)
    wanted = set(payload.names)
    doomed = [d for d in found if d.name in wanted]
    try:
        removal = await leftovers.remove(
            conn_ssh, container, [d.name for d in doomed], force=payload.force
        )
    except SSHError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    gone = [d for d in doomed if d.name in set(removal.removed)]
    log.info(
        "removed %d leftover session directories from %s", len(gone), container
    )
    return LeftoversCleanOut(
        removed=[d.name for d in gone],
        freed_bytes=sum(d.bytes for d in gone),
        kept=[LeftoverKeptOut(name=n, reason=r) for n, r in removal.kept.items()],
        saved=removal.saved,
    )


async def _own_account(principal: Principal, account_id: UUID, harness: str) -> None:
    """Refuse an account that is not the caller's own, for this harness.

    A session runs on its owner's subscription; naming anyone else's account
    is a 404, the same as naming one that does not exist.
    """
    async with user_session(principal.claims) as conn:
        org_id = await queries.personal_org_id(conn)
    async with service_session() as conn:
        row = await queries.get_harness_account_privileged(conn, account_id)
    if row is None or row["org_id"] != org_id or str(row["harness"]) != harness:
        raise HTTPException(status_code=404, detail="No such account.")


# Claude Code caches who it is signed in as here, separately from the login
# itself. Left in place after a switch it would keep naming the old account.
_FORGET_SIGNED_IN_ACCOUNT = (
    'f="$HOME/.claude.json"; [ -f "$f" ] || exit 0; '
    'jq "del(.oauthAccount)" "$f" > "$f.tmp" && mv "$f.tmp" "$f"'
)


@router.put("/{project_id}/sessions/{name}/account", response_model=SessionOut)
async def switch_session_account(
    project_id: UUID,
    name: str,
    payload: AccountChoiceIn,
    principal: Principal = Depends(current_principal),
) -> SessionOut:
    """Run one of your sessions on a different account of yours.

    The harness reads its credentials only when it starts, so this restarts
    it — reopening the same conversation, so nothing is lost but a moment.
    """
    session_name = sessions.sanitise_name(name)
    try:
        ctx = await runtime.load_project_context(principal.claims, project_id)
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    async with user_session(principal.claims) as conn:
        row = await queries.get_session(conn, project_id, session_name)
    if row is None:
        raise HTTPException(status_code=404, detail="No such session.")
    if not row.get("is_mine"):
        raise Forbidden(
            "That session runs on someone else's account. Only they can change it."
        )
    session_harness = str(row.get("harness") or ctx.harness)
    if payload.account_id is not None:
        await _own_account(principal, payload.account_id, session_harness)

    async with service_session() as conn:
        await queries.set_session_harness_account(
            conn, project_id, session_name, payload.account_id
        )

    # Claude Code's cache, so only in a Claude Code session; anywhere else it
    # is an SSH round trip to edit a file that is not there. Antigravity keeps
    # its sign-in in one token file, which the restart below rewrites for the
    # new account (or empties, for an API key). Whether it also remembers the
    # account somewhere else could not be checked without a real sign-in.
    if session_harness == harness_registry.HarnessKind.CLAUDE_CODE:
        try:
            conn_ssh = await ssh.pool.get(ctx.target)
            await docker_remote.exec_capture(
                conn_ssh,
                ctx.container,
                ["sh", "-c", _FORGET_SIGNED_IN_ACCOUNT],
                env={"HOME": str(row["home_dir"])},
                timeout=30,
            )
        except SSHError as exc:
            log.warning("could not clear the cached account for %s: %s", session_name, exc)

    return await start_session(
        project_id,
        SessionStartIn(
            session=session_name, restart=True, resume=True, harness=session_harness
        ),
        principal,
    )


@router.put("/{project_id}/account", response_model=ProjectOut)
async def set_project_account(
    project_id: UUID,
    payload: AccountChoiceIn,
    principal: Principal = Depends(current_principal),
) -> ProjectOut:
    """Which of the owner's accounts their sessions in this project run on.

    Takes effect for sessions started from now on; running ones keep the
    account they started with until they are restarted or switched.
    """
    try:
        ctx = await runtime.load_project_context(
            principal.claims, project_id, require=CAN_ADMINISTER
        )
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    if payload.account_id is not None:
        async with service_session() as conn:
            account = await queries.get_harness_account_privileged(conn, payload.account_id)
        if (
            account is None
            or account["org_id"] != ctx.project["org_id"]
            or str(account["harness"]) != ctx.harness
        ):
            raise HTTPException(status_code=404, detail="No such account.")

    async with service_session() as conn:
        await queries.set_project_harness_account(conn, project_id, payload.account_id)
    async with user_session(principal.claims) as conn:
        project = await queries.get_project(conn, project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found.")
    return _to_out(project)


@router.patch("/{project_id}/sessions/{name}/rename", response_model=SessionOut)
async def rename_session(
    project_id: UUID,
    name: str,
    payload: RenameIn,
    principal: Principal = Depends(current_principal),
) -> SessionOut:
    """Change what a session is called.

    The display name only. `tmux_session` — and the home directory, worktree
    and branch derived from it — stays exactly as it was when the session was
    created; renaming those would mean moving all three inside a running
    container, which is a great deal of risk for a nicer word.
    """
    session_name = sessions.sanitise_name(name)
    display_name = payload.name.strip()
    if not display_name:
        raise HTTPException(status_code=400, detail="A session needs a name.")
    if len(display_name) > 64:
        # The database caps this at 64. Truncating silently would rename it
        # to something nobody typed; the error says the number.
        raise HTTPException(
            status_code=400,
            detail="That name is too long — 64 characters at most.",
        )

    async with user_session(principal.claims) as conn:
        row = await queries.get_session(conn, project_id, session_name)
        if row is None:
            raise HTTPException(status_code=404, detail="No such session.")
        if not row.get("is_mine"):
            raise Forbidden(
                f"Session {session_name!r} belongs to someone else. Only they "
                "can rename it."
            )
        row = await queries.rename_session(conn, project_id, session_name, display_name)

    if row is None:
        raise HTTPException(status_code=404, detail="No such session.")
    return SessionOut.model_validate(row)


@router.post(
    "/{project_id}/sessions/{name}/duplicate",
    response_model=SessionOut,
    status_code=status.HTTP_201_CREATED,
)
async def duplicate_session(
    project_id: UUID, name: str, principal: Principal = Depends(current_principal)
) -> SessionOut:
    """Copy one of your sessions — its conversation and everything it has
    changed, committed or not — into a new session in this project.

    Yours only, with no admin override: this is the one place in the file
    that deliberately does not offer one, because a session's conversation is
    the private part, not just the account it runs on.
    """
    source_name = sessions.sanitise_name(name)
    try:
        ctx = await runtime.load_project_context(principal.claims, project_id)
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    async with user_session(principal.claims) as conn:
        source_row = await queries.get_session(conn, project_id, source_name)
        if source_row is None:
            raise HTTPException(status_code=404, detail="No such session.")
        if not source_row.get("is_mine"):
            raise Forbidden(
                f"Session {source_name!r} belongs to someone else. Only they "
                "can duplicate it."
            )
        existing = await queries.get_sessions(conn, project_id)
    taken = {str(row["tmux_session"]) for row in existing}

    conn_ssh = await _start_container(principal, ctx)

    # Named from the source session, not the caller's email — and dodging a
    # leftover branch of the same name exactly like an unnamed create does,
    # since ensure_worktree ignores its starting point once that branch
    # already exists on disk.
    also_avoid = await workspaces.existing_branch_names(conn_ssh, ctx.container)
    new_name = _unique_name(source_name, taken | also_avoid)

    # The copy carries on the same conversation, so on the same account and harness.
    source_harness = str(source_row.get("harness") or ctx.harness)
    source_account = source_row.get("harness_credential_id")
    profile = await _profile_or_409(
        principal, ctx, new_name, source_account, harness_kind=source_harness
    )

    source_space = SessionSpace(
        home=str(source_row["home_dir"]), workdir=str(source_row["workdir"])
    )
    snapshot_sha = await workspaces.snapshot_worktree(
        conn_ssh,
        ctx.container,
        source_space.workdir,
        author_name=profile.git_user_name or (principal.email or "Moonphase"),
        author_email=profile.git_user_email or (principal.email or "moonphase@localhost"),
    )

    space, worktree = await _prepare_space(
        principal, ctx, new_name, profile, start_commit=snapshot_sha, conn_ssh=conn_ssh
    )

    # HOME has to exist before anything lands in <home>/.claude/projects/...
    # below; ensure_session would create it too, but only after the copy.
    await sessions.ensure_home(conn_ssh, ctx.container, space)

    harness = harness_registry.get(source_harness)
    if harness.duplicate_resumes:
        await docker_remote.copy_path(
            conn_ssh,
            ctx.container,
            harness.transcript_dir(source_space),
            harness.transcript_dir(space),
        )

    sandbox_note = await _agy_sandbox_note(principal, ctx, conn_ssh, source_harness, profile)
    try:
        await sessions.ensure_session(
            conn_ssh,
            ctx.container,
            harness_kind=source_harness,
            workspace_profile=profile,
            session=new_name,
            space=space,
            # The one difference from create_session: there is a conversation
            # at the transcript path just copied above, waiting to be resumed.
            resume=True,
        )
    except SSHError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    async with user_session(principal.claims) as conn:
        row = await queries.upsert_session(
            conn,
            project_id=project_id,
            harness=source_harness,
            tmux_session=new_name,
            state="running",
            user_id=principal.user_id,
            workdir=worktree.workdir,
            home_dir=space.home,
            branch=worktree.branch,
            transcript_path=harness.transcript_dir(space),
            mark_started=True,
        )
        # Settings/CLAUDE.md/MCP/skills/env, for full fidelity. Usage cursors
        # are deliberately left out — upsert_session never sets them, so the
        # new session simply starts without any, rather than inheriting the
        # source's and double-counting against its limits.
        source_cfg = await queries.get_session_config(conn, project_id, source_name)
        if source_cfg:
            await queries.update_session_config(
                conn,
                project_id,
                new_name,
                claude_settings_json=source_cfg.get("claude_settings_json"),
                claude_md=source_cfg.get("claude_md"),
                mcp_json=source_cfg.get("mcp_json"),
                skills={
                    str(k): str(v)
                    for k, v in profile_module.parse_json_object(
                        source_cfg.get("skills_json")
                    ).items()
                },
                env_vars={
                    str(k): str(v)
                    for k, v in profile_module.parse_json_object(
                        source_cfg.get("env_vars")
                    ).items()
                },
            )
    if source_account is not None:
        async with service_session() as conn:
            await queries.set_session_harness_account(
                conn, project_id, new_name, source_account
            )
        row = {**row, "harness_credential_id": source_account}
    return SessionOut.model_validate(
        {
            **row,
            "alive": True,
            "attached_clients": 0,
            "start_note": _notes(worktree.note, sandbox_note),
        }
    )


@router.post(
    "/{project_id}/sessions/{name}/detach-clients",
    status_code=status.HTTP_200_OK,
)
async def detach_clients(
    project_id: UUID, name: str, principal: Principal = Depends(current_principal)
) -> dict[str, int]:
    """Detach every device from one of your sessions, without disturbing it.

    The escape hatch for phantom clients: `docker exec` leaves its process
    running when a client vanishes, so a crashed app or a killed backend can
    leave attachments behind that still constrain the window size.
    """
    session_name = sessions.sanitise_name(name)
    try:
        ctx = await runtime.load_project_context(principal.claims, project_id)
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    await _require_own_session(principal, project_id, session_name)

    conn_ssh = await ssh.pool.get(ctx.target)
    detached = await sessions.detach_all_clients(conn_ssh, ctx.container, session_name)
    return {"detached": detached}


async def _require_own_session(
    principal: Principal, project_id: UUID, name: str
) -> dict[str, Any]:
    """Anything that puts input into a session must prove it is the caller's.

    Watching somebody else's work is fine and deliberate. Typing into it is
    not: their harness is authenticated as them, so every keystroke would be
    billed to and attributed to a person who is not in the room.
    """
    async with user_session(principal.claims) as conn:
        row = await queries.get_session(conn, project_id, name)
    if row is None:
        raise HTTPException(status_code=404, detail=f"No session called {name!r}.")
    if not row.get("is_mine"):
        raise Forbidden(
            f"Session {name!r} belongs to someone else. You can watch it, but "
            "typing into it would run on their account."
        )
    return row


@router.post("/{project_id}/sessions/keys", status_code=status.HTTP_204_NO_CONTENT)
async def send_keys(
    project_id: UUID,
    payload: SendKeysIn,
    session: str | None = None,
    principal: Principal = Depends(current_principal),
) -> None:
    """Type into one of your sessions without attaching.

    This is the write path the phone client uses to answer a permission prompt;
    the keystroke lands in the same tmux pane your desktop is watching.
    """
    try:
        ctx = await runtime.load_project_context(principal.claims, project_id)
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    name = sessions.sanitise_name(session) if session else None
    if name is None:
        async with user_session(principal.claims) as conn:
            rows = await queries.get_sessions(conn, project_id)
        mine = [r for r in rows if r.get("is_mine")]
        if not mine:
            raise HTTPException(
                status_code=409, detail="You have no session in this project yet."
            )
        name = str(mine[0]["tmux_session"])
    else:
        await _require_own_session(principal, project_id, name)

    conn_ssh = await ssh.pool.get(ctx.target)
    try:
        await sessions.send_keys(
            conn_ssh, ctx.container, payload.keys, session=name, enter=payload.enter
        )
    except SSHError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/{project_id}/sessions/snapshot")
async def snapshot(
    project_id: UUID,
    lines: int = 200,
    session: str | None = None,
    principal: Principal = Depends(current_principal),
) -> dict[str, str]:
    """Plain-text view of a pane, for previews and debugging."""
    try:
        ctx = await runtime.load_project_context(
            principal.claims, project_id, require=CAN_OBSERVE
        )
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    name = sessions.sanitise_name(session) if session else sessions.DEFAULT_SESSION
    conn_ssh = await ssh.pool.get(ctx.target)
    text_out = await sessions.capture_pane(
        conn_ssh, ctx.container, session=name, lines=lines
    )
    return {"text": text_out}


async def _track_kept_volumes(
    project: dict[str, Any], volumes: list[str], *, reason: str
) -> None:
    """Start the grace period for volumes a delete did not remove.

    A service-role write: the project row is about to disappear (or, on the
    cleanup_failed path, the server that would prove access is the one that
    is unreachable), so this cannot be scoped through the deleting user's own
    RLS-checked connection the way the rest of the request is.
    """
    delete_after = datetime.now(UTC) + timedelta(
        days=get_settings().moonphase_orphan_volume_retention_days
    )
    async with service_session() as conn:
        for volume in volumes:
            await queries.track_orphaned_volume(
                conn,
                server_id=project["server_id"],
                volume_name=volume,
                project_name=project.get("name"),
                reason=reason,
                delete_after=delete_after,
            )


@router.delete("/{project_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_project(
    project_id: UUID,
    delete_volumes: bool = False,
    principal: Principal = Depends(current_principal),
) -> None:
    """Remove a project. Volumes are kept unless explicitly discarded.

    Defaulting to keeping them means an accidental delete loses the container,
    not the work.

    Open to the owner, and to whoever owns the machine it is running on —
    reclaiming your own hardware should not require going behind Moonphase's
    back with `docker rm`. Everyone else, including a collaborator who can
    otherwise drive the session, gets a 403.
    """
    async with user_session(principal.claims) as conn:
        project = await queries.get_project(conn, project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found.")
    if project.get("access") not in CAN_DELETE:
        raise Forbidden(
            "Only the owner of this project, or the owner of the server it runs "
            "on, can delete it."
        )

    volumes = [v for v in (project.get("workspace_volume"), project.get("home_volume")) if v]
    try:
        ctx = await runtime.load_project_context(
            principal.claims, project_id, require=CAN_DELETE
        )
        conn_ssh = await ssh.pool.get(ctx.target)
        if project.get("container_name"):
            await docker_remote.remove(conn_ssh, project["container_name"])
        if delete_volumes:
            for volume in volumes:
                await docker_remote.volume_remove(conn_ssh, volume)
        elif volumes:
            await _track_kept_volumes(project, volumes, reason="project_deleted")
    except (SSHError, NotFound) as exc:
        # An unreachable server must not trap a stale row in the UI. What it
        # could not remove is not left untracked, though: cleanup_failed gets
        # the same grace-period sweep as a deliberately kept volume, rather
        # than leaking silently forever because this one delete happened to
        # land while the server was unreachable.
        log.warning("cleanup for project %s failed: %s", project_id, exc)
        if volumes:
            await _track_kept_volumes(project, volumes, reason="cleanup_failed")

    await preview.registry.close_project(str(project_id))

    async with user_session(principal.claims) as conn:
        deleted = await queries.delete_project(conn, project_id)
    if not deleted:
        raise HTTPException(status_code=403, detail="Not allowed to delete this project.")


@router.get("/{project_id}/logs")
async def container_logs(
    project_id: UUID,
    tail: int = 200,
    principal: Principal = Depends(current_principal),
) -> dict[str, str]:
    try:
        ctx = await runtime.load_project_context(
            principal.claims, project_id, require=CAN_OBSERVE
        )
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    conn_ssh = await ssh.pool.get(ctx.target)
    result = await ssh.run(
        conn_ssh,
        f"docker logs --tail {int(tail)} {shlex.quote(ctx.container)} 2>&1",
        timeout=60,
    )
    return {"logs": result.stdout}


@router.patch("/{project_id}", response_model=ProjectOut)
async def rename_project(
    project_id: UUID,
    payload: RenameIn,
    principal: Principal = Depends(current_principal),
) -> ProjectOut:
    """Change what a project is called.

    The display name only. Its slug, its container and its volumes were derived
    from the original name and are what the running container is actually
    called — renaming those would mean recreating it, which is a great deal to
    do to somebody who wanted to fix a typo.
    """
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="A project needs a name.")
    if len(name) > 64:
        # The database caps this at 64. Truncating silently would rename
        # it to something nobody typed; the error says the number.
        raise HTTPException(
            status_code=400,
            detail="That name is too long — 64 characters at most.",
        )

    async with user_session(principal.claims) as conn:
        result = await conn.execute(
            text(
                "update projects set name = :name "
                "where id = :id returning id"
            ),
            {"name": name, "id": str(project_id)},
        )
        renamed = result.first()
        row = await queries.get_project(conn, project_id) if renamed else None

    if row is None:
        raise HTTPException(status_code=404, detail="Project not found.")
    return _to_out(row)


@router.put("/{project_id}/docker-access", response_model=ProjectOut)
async def set_docker_access(
    project_id: UUID,
    payload: DockerAccessIn,
    principal: Principal = Depends(current_principal),
) -> ProjectOut:
    """Run the project under Sysbox, or stop.

    Docker access used to be a choice made once, at creation, because a
    container's runtime is fixed when it is created. Antigravity changed what
    hangs on it — its Auto Mode needs user namespaces, which Docker's own
    seccomp filter refuses and Sysbox allows — so it can now be switched. The
    container is recreated on the next session start, reattaching both
    volumes, as for a stale image (see `_recreate_if_stale`); sessions running
    in it now carry on until then.
    """
    try:
        ctx = await runtime.load_project_context(
            principal.claims, project_id, require=CAN_ADMINISTER
        )
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    async with user_session(principal.claims) as conn:
        server = await queries.get_server(conn, ctx.project["server_id"])
        if server is None:
            raise HTTPException(status_code=404, detail="Server not found.")
        _require_sysbox_if_docker_access(server, payload.enabled)
        await conn.execute(
            text("update projects set docker_access = :on where id = :id"),
            {"on": payload.enabled, "id": str(project_id)},
        )
        row = await queries.get_project(conn, project_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Project not found.")
    return _to_out(row)
