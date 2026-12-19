"""Streaming feed.

Polling every three seconds made the phone feel a step behind the terminal:
worst case you watched a spinner for three seconds after tapping an answer that
had already been accepted. This pushes instead.

Two different things are streamed, because they have genuinely different
shapes:

* **Transcript events** come from `tail -f` inside the container. The harness
  appends as it goes, so there is a real stream to follow and no reason to ask
  repeatedly whether anything happened.
* **The prompt** lives in the terminal, which has no append-only log — the pane
  is a screen that gets rewritten. That still has to be sampled, but sampling it
  server-side and pushing only on change means the client sees a new question
  within a second without asking for it. The same samples say whether the
  agent is working or has finished, so that is pushed alongside.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import shlex
import time
from collections.abc import Callable
from dataclasses import asdict
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

import asyncssh
from fastapi import APIRouter, Depends, Query, WebSocket, WebSocketDisconnect

from .. import activity, runtime, sessions, ssh
from .. import harness as harness_registry
from .. import transcript as transcript_reader
from ..activity import ActivitySignals, ActivityState
from ..auth import Principal, websocket_principal
from ..runtime import CAN_OBSERVE, Forbidden, NotFound
from ..ssh import SSHError

log = logging.getLogger(__name__)

router = APIRouter(tags=["feed"])

# How often to re-read the pane. Fast enough that a question appears while the
# user is still looking at the screen, slow enough to stay one cheap exec.
PANE_INTERVAL_SECONDS = 1.5
# How often to check whether the harness started a new transcript file. Rare,
# so this only needs to be faster than a human notices.
ROTATION_INTERVAL_SECONDS = 5.0
# How recently the monitor must have looked for its reading to count when a
# socket opens. Two sweeps: the same allowance the web app gives a session's
# state before calling it unknown (ACTIVITY_STALE_AFTER_MS in lib/api.ts).
MONITOR_TRUSTED_FOR_SECONDS = 120


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()[:16]


async def _send(websocket: WebSocket, payload: dict) -> None:
    await websocket.send_text(json.dumps(payload))


async def _stream_transcript(
    websocket: WebSocket,
    conn: asyncssh.SSHClientConnection,
    container: str,
    harness,
    start_cursor: str,
    space,
    target,
) -> None:
    """Follow the live transcript file and push events as they are written.

    Resumes from exactly where the initial page stopped. Following from the
    top of the file instead would replay everything the client just received,
    and following from the end would drop anything written in between.

    Which file is live, and what counts as a different one, are decided
    exactly as the initial page decided them (`transcript.live_file` and
    `transcript.file_identity`), so the cursor the page handed over means the
    same thing here.
    """
    directory = harness.transcript_dir(space)
    position = transcript_reader.Cursor.decode(start_cursor)
    current: str | None = position.filename or None
    process: asyncssh.SSHClientProcess | None = None
    buffer = ""

    async def start_tail(path: str, byte_offset: int) -> asyncssh.SSHClientProcess:
        command = (
            f"docker exec -i {shlex.quote(container)} "
            f"tail -c +{byte_offset + 1} -f {shlex.quote(path)}"
        )
        # Held open for as long as someone is watching, so it goes through the
        # pool rather than pinning whichever connection happened to be handy.
        return await ssh.pool.create_process(target, command, encoding=None)

    try:
        while True:
            path = await transcript_reader.live_file(conn, container, harness, space)
            if path is None:
                await asyncio.sleep(ROTATION_INTERVAL_SECONDS)
                continue

            # By path, not name: every Antigravity conversation's file is
            # called transcript_full.jsonl, so by name a new conversation would
            # never be a rotation and this would follow the old file forever.
            identity = transcript_reader.file_identity(directory, path)
            if process is None or identity != current:
                if process is not None:
                    with contextlib.suppress(Exception):
                        process.close()
                # Resume where the page left off for the file it read; a
                # rotation is a new run, so follow that one from its start.
                offset = position.offset if identity == position.filename else 0
                process = await start_tail(path, offset)
                current = identity
                buffer = ""
            try:
                chunk = await asyncio.wait_for(
                    process.stdout.read(65536), timeout=ROTATION_INTERVAL_SECONDS
                )
            except TimeoutError:
                # No output for a while: a good moment to notice a rotation.
                continue

            if not chunk:
                # tail exited — the file was replaced under it.
                current = None
                continue

            buffer += chunk.decode("utf-8", errors="replace")
            *complete, buffer = buffer.split("\n")

            events = []
            for line in complete:
                stripped = line.strip()
                if not stripped:
                    continue
                try:
                    record = json.loads(stripped)
                except json.JSONDecodeError:
                    continue
                events.extend(harness.parse_transcript_record(record, source=current))

            if events:
                await _send(
                    websocket,
                    {"type": "events", "events": [asdict(e) for e in events]},
                )
    finally:
        if process is not None:
            with contextlib.suppress(Exception):
                process.close()


def _seconds_since(value: Any, now: datetime) -> float | None:
    if not isinstance(value, datetime):
        return None
    return max(0.0, (now - value).total_seconds())


def _still_for_at_open(row: dict[str, Any], now: datetime) -> float:
    """How long the pane has probably been still already when a socket opens.

    A socket can only time stillness from the moment it starts watching, so on
    its own it would call every finished session "working" for the first 45
    seconds of each visit, which on a phone is most of the visit. The monitor
    has been watching all along, so its last reading carries over. It records
    idle only after the pane has been still for `IDLE_AFTER_SECONDS`, and it
    rewrites `activity_at` every time it sees the pane change, so in any other
    state the pane has not been seen to change since then.

    Only a reading the monitor confirmed recently counts. Past that it has not
    been able to look, and its last word is a guess. A wrong guess lasts one
    sample: an agent at work redraws its screen every second, so the next
    capture shows a change and the feed says "working" again.
    """
    checked = _seconds_since(row.get("checked_at"), now)
    if checked is None or checked > MONITOR_TRUSTED_FOR_SECONDS:
        return 0.0
    since = _seconds_since(row.get("activity_at"), now)
    if since is None:
        return 0.0
    state = row.get("activity")
    if state == ActivityState.IDLE:
        return since + activity.IDLE_AFTER_SECONDS
    if state in (ActivityState.WORKING, ActivityState.AWAITING_INPUT):
        return since
    return 0.0


class _ActivityWatch:
    """Judges the agent's state from the pane, by the monitor's own rules.

    One look at a pane only says whether a question is on it. Whether an agent
    with no question showing has finished or is thinking quietly depends on
    how long the screen has gone unchanged, so this keeps that clock between
    samples and lets `activity.classify` decide, exactly as the monitor does.
    """

    def __init__(
        self,
        signals: ActivitySignals,
        *,
        still_for: float = 0.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._signals = signals
        self._clock = clock
        self._still_since = clock() - still_for
        self._digest: str | None = None

    def observe(self, pane: str, *, prompt_showing: bool) -> ActivityState:
        if not pane.strip():
            # Nothing came back: the session has gone, or tmux did not answer.
            # Anything firmer would be a guess, and counting the blank as a
            # change would restart the clock on a pane that never moved.
            return ActivityState.UNKNOWN

        now = self._clock()
        snapshot = activity.classify(
            pane,
            signals=self._signals,
            previous_digest=self._digest,
            still_for_seconds=now - self._still_since,
        )
        if self._digest is None:
            # The first look has nothing to compare with, which `classify`
            # reads as a change. The clock was seeded from the monitor's
            # reading instead, so judge this pane as unchanged since then.
            snapshot = activity.classify(
                pane,
                signals=self._signals,
                previous_digest=snapshot.digest,
                still_for_seconds=now - self._still_since,
            )
        elif snapshot.digest != self._digest:
            self._still_since = now
        self._digest = snapshot.digest

        # A question the feed can show buttons for is waiting on someone,
        # whatever else the pane is doing.
        if prompt_showing:
            return ActivityState.AWAITING_INPUT
        return snapshot.state


async def _stream_prompt(
    websocket: WebSocket,
    conn: asyncssh.SSHClientConnection,
    container: str,
    harness,
    session_name: str,
    *,
    still_for: float = 0.0,
) -> None:
    """Sample the pane and push when the question or the agent's state changes.

    The state can change while the pane does not: a finished agent's screen
    simply goes still, and only time turns that into "idle". So every sample is
    judged, and a new judgement is pushed even when the pane is the same.
    """
    signals = harness.activity_signals()
    watch = _ActivityWatch(signals, still_for=still_for)
    last: tuple[str, str] | None = None
    parsed_for: str | None = None
    parsed: activity.Prompt | None = None

    while True:
        pane = await sessions.capture_pane(
            conn, container, session=session_name, lines=80
        )
        digest = _digest(pane)
        if digest != parsed_for:
            parsed_for = digest
            parsed = activity.parse_prompt(pane, signals)
        # Derived here rather than read from the database so it tracks the
        # pane the user is looking at, not the monitor's last sweep.
        state = str(watch.observe(pane, prompt_showing=parsed is not None))
        if (digest, state) != last:
            # The Feed's Stop button reads a frame as the screen moving.
            # Servers before this one sent a frame only when it had, so a
            # frame that is only a new judgement of the same screen says so.
            pane_changed = last is None or digest != last[0]
            last = (digest, state)
            await _send(
                websocket,
                {
                    "type": "prompt",
                    "prompt": parsed.to_dict() if parsed else None,
                    "activity": state,
                    "pane_changed": pane_changed,
                },
            )
        await asyncio.sleep(PANE_INTERVAL_SECONDS)


async def _read_client(websocket: WebSocket) -> None:
    """Answer the client's pings, and return when it goes away.

    Reading is what notices the client going away; without it a closed phone
    would leave both streams running against the server. The pings matter as
    much: a socket that died while a phone slept can sit half-open with no
    close event on either side, and an unanswered ping is how the client finds
    out and reconnects.
    """
    while True:
        message = await websocket.receive()
        if message["type"] == "websocket.disconnect":
            return
        raw = message.get("text")
        if not raw:
            continue
        try:
            control = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if isinstance(control, dict) and control.get("type") == "ping":
            await _send(websocket, {"type": "pong"})


@router.websocket("/ws/projects/{project_id}/feed")
async def project_feed(
    websocket: WebSocket,
    project_id: UUID,
    session: str = Query(default=sessions.DEFAULT_SESSION, max_length=64),
    principal: Principal = Depends(websocket_principal),
) -> None:
    await websocket.accept()
    session_name = sessions.sanitise_name(session)

    try:
        ctx = await runtime.load_project_context(
            principal.claims, project_id, require=CAN_OBSERVE
        )
    except Forbidden as exc:
        await _send(websocket, {"type": "error", "message": str(exc)})
        await websocket.close(code=4403)
        return
    except NotFound as exc:
        await _send(websocket, {"type": "error", "message": str(exc)})
        await websocket.close(code=4404)
        return

    if ctx.project["status"] != "running":
        await _send(websocket, {"type": "page", "events": [], "available": False})
        await websocket.close(code=4409)
        return

    try:
        space, _row = await runtime.load_session_space(
            principal.claims, project_id, session_name
        )
    except NotFound as exc:
        await _send(websocket, {"type": "error", "message": str(exc)})
        await websocket.close(code=4404)
        return

    session_harness = str(_row.get("harness") or ctx.harness)
    harness = harness_registry.get(session_harness)

    try:
        conn_ssh = await ssh.pool.get(ctx.target)
        # Send history first, so the client has something to render before the
        # stream produces anything.
        page = await transcript_reader.read(
            conn_ssh, ctx.container, harness, space=space
        )
    except SSHError as exc:
        await _send(websocket, {"type": "error", "message": str(exc)})
        await websocket.close(code=4503)
        return

    await _send(
        websocket,
        {
            "type": "page",
            "events": [e.to_dict() for e in page.events],
            "available": page.available,
            "cursor": page.cursor,
            # Tells the client it may ping. A server from before the heartbeat
            # ends the feed on the first thing the client sends, and the
            # desktop app carries its own copy of the web app, so a newer
            # client can be talking to one of those.
            "heartbeat": True,
            # Whether the feed may offer a Stop: see `feed.interrupt`.
            "can_interrupt": bool(harness.interrupt_keys()),
        },
    )

    tasks = [
        asyncio.create_task(
            _stream_transcript(
                websocket, conn_ssh, ctx.container, harness, page.cursor, space,
                ctx.target,
            )
        ),
        asyncio.create_task(
            _stream_prompt(
                websocket, conn_ssh, ctx.container, harness, session_name,
                still_for=_still_for_at_open(_row, datetime.now(UTC)),
            )
        ),
        asyncio.create_task(_read_client(websocket)),
    ]

    try:
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        for task in done:
            exc = task.exception()
            if exc and not isinstance(exc, WebSocketDisconnect):
                log.warning("feed stream for %s ended: %s", project_id, exc)
    except WebSocketDisconnect:
        pass
    finally:
        for task in tasks:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        with contextlib.suppress(Exception):
            await websocket.close()
        log.info("feed closed for project %s", project_id)
