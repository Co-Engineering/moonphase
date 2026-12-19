"""The phone client's view of a session.

A readable feed instead of a terminal, and taps instead of keystrokes. This is
not a second protocol onto the agent: the feed is the harness's own transcript,
and every answer goes back through `tmux send-keys` into the same session the
desktop is attached to. Both surfaces therefore agree by construction, and
nothing here can drift from what the terminal shows.

It also avoids a concrete problem with using a real terminal on a phone: tmux
sizes a window to its most recent client, so a phone attaching would squeeze
the desktop down to phone width. A reader that never attaches cannot.
"""

from __future__ import annotations

import logging
import time
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status

from .. import activity, queries, runtime, sessions, ssh
from .. import harness as harness_registry
from .. import transcript as transcript_reader
from ..auth import Principal, current_principal
from ..db import user_session
from ..runtime import CAN_OBSERVE, Forbidden, NotFound
from ..schemas import AnswerIn, FeedOut, InterruptOut, PromptOut, TranscriptEventOut, UploadOut
from ..ssh import SSHError

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/projects", tags=["feed"])

# Extensions rather than a content-type allowlist: browsers and phone camera
# apps disagree on the MIME type for the same file (a HEIC photo often shows
# up as application/octet-stream), and the extension is what ends up in the
# path the agent is told to read anyway.
_IMAGE_EXTENSIONS = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/heic": "heic",
    "image/heif": "heif",
}

# Comfortably above a compressed phone photo, well below anything that would
# make an SSH round trip or the container's disk a problem.
_MAX_UPLOAD_BYTES = 15 * 1024 * 1024


@router.get("/{project_id}/feed", response_model=FeedOut)
async def get_feed(
    project_id: UUID,
    session: str | None = None,
    cursor: str | None = None,
    principal: Principal = Depends(current_principal),
) -> FeedOut:
    """New transcript events since `cursor`, plus any question being asked.

    Everything the phone needs in one request: polling twice for "what
    happened" and "is it waiting" would double the SSH round trips for a client
    that is often on a slow connection.
    """
    session_name = sessions.sanitise_name(session or sessions.DEFAULT_SESSION)

    try:
        ctx = await runtime.load_project_context(
            principal.claims, project_id, require=CAN_OBSERVE
        )
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    if ctx.project["status"] != "running":
        return FeedOut(available=False, activity="stopped", cursor=cursor or "")

    try:
        space, _row = await runtime.load_session_space(
            principal.claims, project_id, session_name
        )
    except NotFound:
        return FeedOut(available=False, activity="unknown", cursor=cursor or "")

    session_harness = str(_row.get("harness") or ctx.harness)
    harness = harness_registry.get(session_harness)

    try:
        conn_ssh = await ssh.pool.get(ctx.target)
        page = await transcript_reader.read(
            conn_ssh, ctx.container, harness, cursor=cursor, space=space
        )
        pane = await sessions.capture_pane(
            conn_ssh, ctx.container, session=session_name, lines=80
        )
    except SSHError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    parsed = activity.parse_prompt(pane, harness.activity_signals())

    async with user_session(principal.claims) as conn:
        rows = await queries.get_sessions(conn, project_id)
    state = next(
        (str(r["activity"]) for r in rows if r["tmux_session"] == session_name),
        "unknown",
    )

    return FeedOut(
        events=[TranscriptEventOut.model_validate(e.to_dict()) for e in page.events],
        cursor=page.cursor,
        available=page.available,
        activity=state,
        prompt=PromptOut.model_validate(parsed.to_dict())
        if parsed
        else None,
        can_interrupt=bool(harness.interrupt_keys()),
    )


@router.post("/{project_id}/feed/answer", status_code=status.HTTP_204_NO_CONTENT)
async def answer(
    project_id: UUID,
    payload: AnswerIn,
    session: str | None = None,
    principal: Principal = Depends(current_principal),
) -> None:
    """Answer a waiting prompt by tapping an option.

    Deliberately the same `send-keys` path a typed message uses: an answer is
    just a keystroke arriving in the session, so the desktop terminal shows it
    happening exactly as if the user had typed it there.
    """
    session_name = sessions.sanitise_name(session or sessions.DEFAULT_SESSION)

    try:
        ctx = await runtime.load_project_context(principal.claims, project_id)
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    # Which keys are safe to send depends on the session's own harness, so a
    # failure to read it is a failure to answer — not a reason to guess the
    # project's, which in a mixed project would send Claude's Enter to agy's
    # picker. Only a session with no row at all, which predates sessions
    # having one, is the project's harness by definition.
    try:
        _space, row = await runtime.load_session_space(
            principal.claims, project_id, session_name
        )
        session_harness = str(row.get("harness") or ctx.harness)
    except NotFound:
        session_harness = ctx.harness

    harness = harness_registry.get(session_harness)
    conn_ssh = await ssh.pool.get(ctx.target)
    try:
        # Enter after it, as ever — except for a tapped option on a harness
        # that confirms on the digit alone (Antigravity), where that Enter
        # would land on the next prompt and approve its default. See
        # `activity.send_answer`.
        await activity.send_answer(
            conn_ssh,
            ctx.container,
            harness,
            payload.key,
            session=session_name,
            label=payload.label,
        )
    except activity.NeedsTerminal as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except SSHError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# One Stop per session every few seconds, however many taps, tabs or devices
# ask for one. A second Escape close behind the first is a different key: on
# an idle Claude Code a double Escape opens its rewind menu.
INTERRUPT_INTERVAL_SECONDS = 3.0
# When each session was last sent a Stop, by `time.monotonic()`. In memory,
# because the API is one process (see ratelimit.py); one small entry per
# session ever stopped.
_interrupted_at: dict[tuple[UUID, str], float] = {}
# Sessions a Stop is on its way to right now. Held from the first look at the
# pane until the key has gone, which over a slow or reconnecting SSH link can
# take longer than the interval itself: the interval is counted from the key,
# so without this a second Stop arriving meanwhile would find no recent one
# to wait for, and the two Escapes could land back to back.
_interrupting: set[tuple[UUID, str]] = set()


@router.post("/{project_id}/feed/interrupt", response_model=InterruptOut)
async def interrupt(
    project_id: UUID,
    session: str | None = None,
    principal: Principal = Depends(current_principal),
) -> InterruptOut:
    """Stop the agent mid-turn, as Esc in the terminal would.

    Only the session's owner may: the agent runs on their account, and
    stopping it is as much input as typing into it. Refused with 409 while a
    question is showing (Esc there is an answer: "No"), while the agent is not
    working, and for a harness whose interrupt key Moonphase does not know;
    with 429 while another Stop to this session is on its way, and within a
    few seconds of the last one sent. See `activity.send_interrupt` for how
    "working" is judged, and for what `stopped` in the answer means.
    """
    session_name = sessions.sanitise_name(session or sessions.DEFAULT_SESSION)

    try:
        ctx = await runtime.load_project_context(principal.claims, project_id)
        _space, row = await runtime.load_session_space(
            principal.claims, project_id, session_name
        )
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    if not row.get("is_mine"):
        raise Forbidden(
            "This session belongs to someone else. You can watch it, but only "
            "they can stop it."
        )

    harness = harness_registry.get(str(row.get("harness") or ctx.harness))
    if not harness.interrupt_keys():
        raise HTTPException(
            status_code=409,
            detail=f"Moonphase does not know how to stop {harness.display_name} from "
            "here. Use the terminal.",
        )

    key = (project_id, session_name)
    last = _interrupted_at.get(key)
    wait = 0.0
    if key in _interrupting:
        wait = INTERRUPT_INTERVAL_SECONDS
    elif last is not None:
        wait = INTERRUPT_INTERVAL_SECONDS - (time.monotonic() - last)
    if wait > 0:
        raise HTTPException(
            status_code=429,
            detail=f"{harness.display_name} was sent a Stop a moment ago. "
            "Give it a few seconds to take effect.",
            headers={"Retry-After": str(int(wait) + 1)},
        )
    # Claimed before anything is awaited, so two taps arriving together
    # cannot both pass the checks above and land as a double Escape.
    _interrupting.add(key)
    # Until it is known that nothing was pressed, an Escape may have gone.
    pressed = True
    try:
        conn_ssh = await ssh.pool.get(ctx.target)
        stopped = await activity.send_interrupt(
            conn_ssh, ctx.container, harness, session=session_name
        )
    except activity.CannotInterrupt as exc:
        # Nothing was pressed, so nothing should hold the next Stop up.
        pressed = False
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except SSHError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    finally:
        _interrupting.discard(key)
        if pressed:
            # Counted from the end, after the key went, not from when it was
            # asked for; and from now when an error left it unknown whether
            # it went at all.
            _interrupted_at[key] = time.monotonic()
    return InterruptOut(stopped=stopped)


@router.post("/{project_id}/feed/upload", response_model=UploadOut)
async def upload(
    project_id: UUID,
    session: str | None = None,
    file: UploadFile = File(...),
    principal: Principal = Depends(current_principal),
) -> UploadOut:
    """Save an image into the session's home, for a message to point at.

    This does not send anything itself — the caller gets back a path and
    folds it into the next `feed/answer` call, exactly as if it had been typed
    in by hand. That keeps this one concern (getting bytes from a phone into
    the container) separate from composing the message around them.

    The file lands under the session's home rather than its working directory,
    which is a git worktree: a photo sent from a phone has no business showing
    up as an untracked file in `git status`.
    """
    extension = _IMAGE_EXTENSIONS.get((file.content_type or "").lower())
    if extension is None:
        raise HTTPException(
            status_code=415, detail="Only PNG, JPEG, WebP, GIF or HEIC images are accepted."
        )

    data = await file.read(_MAX_UPLOAD_BYTES + 1)
    if len(data) > _MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Images are limited to 15 MB.")
    if not data:
        raise HTTPException(status_code=400, detail="The uploaded file is empty.")

    session_name = sessions.sanitise_name(session or sessions.DEFAULT_SESSION)

    try:
        ctx = await runtime.load_project_context(principal.claims, project_id)
        space, _row = await runtime.load_session_space(
            principal.claims, project_id, session_name
        )
    except NotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    path = f"{space.home}/uploads/{uuid4().hex}.{extension}"

    conn_ssh = await ssh.pool.get(ctx.target)
    try:
        await sessions.write_upload(conn_ssh, ctx.container, path, data)
    except SSHError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    return UploadOut(path=path)
