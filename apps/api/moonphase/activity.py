"""Is the agent working, blocked, or done?

Answering this is what lets someone actually walk away. The signal has to work
without a harness cooperating, because Moonphase does not control what the
agent prints.

So the primary signal is change: hash the terminal, and if it differs from last
time, something is happening. That needs no knowledge of any harness's UI and
cannot be broken by a wording change upstream.

Prompt patterns only refine a pane that has already gone still, distinguishing
"stopped because it finished" from "stopped because it is asking you
something". Getting a pattern wrong therefore degrades the label, never the
detection.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any

import asyncssh

from . import docker_remote, sessions
from .harness import Harness, HarnessKind
from .ssh import SSHError

log = logging.getLogger(__name__)

# How long a still pane must stay still before we call it idle rather than
# "thinking quietly". Long enough not to fire while a model streams slowly.
IDLE_AFTER_SECONDS = 45

# Only the tail matters: a scrollback-sized digest changes when old lines
# scroll off, which would read as activity forever.
PANE_TAIL_LINES = 40


class ActivityState(StrEnum):
    UNKNOWN = "unknown"
    WORKING = "working"
    AWAITING_INPUT = "awaiting_input"
    IDLE = "idle"
    STOPPED = "stopped"


@dataclass
class ActivitySignals:
    """Per-harness hints for interpreting a still terminal."""

    # A question the harness is blocked on.
    prompt_patterns: tuple[str, ...] = ()
    # Explicit evidence of work in progress, when a harness offers it.
    busy_patterns: tuple[str, ...] = ()
    # Pressing an option's number both picks it and confirms it, so the Enter
    # that would normally follow a tapped answer must not be sent: it would
    # land on whatever the harness shows next, which can be the next prompt.
    select_submits: bool = False
    # Questions answered with the arrow keys and Enter alone: a sign-in
    # picker, a colour scheme, a terms screen, folder trust. They are waiting
    # for someone, so they count as prompts, but there is no number to tap —
    # and anything sent from the feed while one is showing would arrive with
    # an Enter that picks whatever is highlighted. "No" typed at a trust
    # prompt would trust the folder. So these are surfaced without buttons,
    # and the feed refuses to type into them.
    arrow_key_patterns: tuple[str, ...] = ()


@dataclass
class Snapshot:
    state: ActivityState
    digest: str
    detail: str | None = None


def _digest(pane: str) -> str:
    tail = "\n".join(pane.rstrip().splitlines()[-PANE_TAIL_LINES:])
    return hashlib.sha256(tail.encode()).hexdigest()[:16]


def _match(pane: str, patterns: tuple[str, ...]) -> str | None:
    for pattern in patterns:
        found = re.search(pattern, pane, re.IGNORECASE)
        if found:
            return found.group(0).strip()
    return None


# A line that is nothing but a box rule, as a harness draws around its input.
_RULE_LINE = re.compile(r"\s*─{20,}\s*")


def _input_box_showing(pane: str) -> bool:
    """Whether the harness's own input box is at the bottom of the pane.

    The arrow-key screens take the whole terminal and replace it, so with the
    box showing, a match for one of their phrases is text in the scrollback —
    the agent quoting it, say — not a question waiting for someone.
    """
    tail = [line for line in pane.rstrip().splitlines() if line.strip()][-6:]
    return sum(1 for line in tail if _RULE_LINE.fullmatch(line)) >= 2


# The prompt glyph at the start of the input line. Older Claude Code releases
# drew ">" where newer ones draw "❯".
_PROMPT_GLYPH = re.compile(r"^\s*[❯>]\s?")


@dataclass(frozen=True)
class InputBox:
    """The harness's input box at the bottom of the pane, and what is above it."""

    # Everything over the box: the conversation as the screen shows it.
    above: str
    # What is in the box, without the prompt glyph. Empty when nothing is.
    typed: str


def input_box(pane: str) -> InputBox | None:
    """The input box, when it is what the bottom of the pane shows.

    None while anything else has the screen. Permission prompts, pickers and
    first-run screens each take the bottom in place of the box until they are
    answered, and text typed while one shows would go to that instead.
    """
    lines = pane.rstrip().splitlines()
    tail = [index for index, line in enumerate(lines) if line.strip()][-6:]
    rules = [index for index in tail if _RULE_LINE.fullmatch(lines[index])]
    if len(rules) < 2:
        return None
    top, bottom = rules[-2], rules[-1]
    inside = [line for line in lines[top + 1 : bottom] if line.strip()]
    if inside:
        inside[0] = _PROMPT_GLYPH.sub("", inside[0], count=1)
    return InputBox(
        above="\n".join(lines[:top]),
        typed="\n".join(inside).strip(),
    )


def question_showing(pane: str, signals: ActivitySignals) -> bool:
    """Whether a question for a person has the screen in place of the input box.

    Read at any moment, not only once the pane is still the way `classify`
    reads it: this is for knowing that someone will have to be there, not for
    a label, so a question gone by the next look still counts.
    """
    if _input_box_showing(pane):
        return False
    return bool(_match(pane, signals.prompt_patterns) or _arrow_match(pane, signals))


def _arrow_match(pane: str, signals: ActivitySignals) -> str | None:
    if not signals.arrow_key_patterns or _input_box_showing(pane):
        return None
    return _match(pane, signals.arrow_key_patterns)


def _question_excerpt(pane: str, matched: str) -> str:
    """The line the prompt appeared on, trimmed for a notification body."""
    for line in reversed(pane.splitlines()):
        if matched.lower() in line.lower():
            cleaned = " ".join(line.split())
            return cleaned[:140]
    return matched[:140]


def classify(
    pane: str,
    *,
    signals: ActivitySignals,
    previous_digest: str | None,
    still_for_seconds: float,
) -> Snapshot:
    """Turn a pane into a state. Pure, so the rules are testable directly."""
    digest = _digest(pane)

    if digest != previous_digest:
        return Snapshot(state=ActivityState.WORKING, digest=digest)

    # Still. An explicit busy marker outranks stillness — some harnesses idle
    # on a static "working…" frame.
    if _match(pane, signals.busy_patterns):
        return Snapshot(state=ActivityState.WORKING, digest=digest)

    matched = _match(pane, signals.prompt_patterns) or _arrow_match(pane, signals)
    if matched:
        return Snapshot(
            state=ActivityState.AWAITING_INPUT,
            digest=digest,
            detail=_question_excerpt(pane, matched),
        )

    if still_for_seconds >= IDLE_AFTER_SECONDS:
        return Snapshot(state=ActivityState.IDLE, digest=digest)

    # Recently still but not long enough to call it: the model may be composing
    # a long response without redrawing.
    return Snapshot(state=ActivityState.WORKING, digest=digest)


async def probe(
    conn: asyncssh.SSHClientConnection,
    container: str,
    harness: Harness,
    *,
    previous_digest: str | None,
    still_for_seconds: float,
    session: str = sessions.DEFAULT_SESSION,
) -> Snapshot:
    """Observe one project's session."""
    info = await docker_remote.inspect(conn, container)
    if info is None or info.state != "running":
        return Snapshot(state=ActivityState.STOPPED, digest="")

    if not await sessions.session_exists(conn, container, session):
        return Snapshot(state=ActivityState.STOPPED, digest="")

    pane = await sessions.capture_pane(conn, container, session=session, lines=80)
    if not pane.strip():
        return Snapshot(state=ActivityState.UNKNOWN, digest="")

    return classify(
        pane,
        signals=harness.activity_signals(),
        previous_digest=previous_digest,
        still_for_seconds=still_for_seconds,
    )


# A numbered choice in a harness prompt: "❯ 1. Yes, I trust this folder".
# The marker is optional because only the highlighted line carries it.
_OPTION = re.compile(r"^\s*[❯>»]?\s*(\d{1,2})[.)]\s+(\S.*?)\s*$")

# Where a second panel beside the options — a file tree, a diff preview —
# starts, if this line has one. A terminal is one flat character grid: a wide
# pane renders that panel to the right of the options column on the very same
# rows, so a naive "rest of the line is the label" reads both as one string.
# A real label is prose, which is never box-drawing and is not naturally
# double-spaced (any that manages it gets collapsed to one anyway, a few
# lines down) — so whichever comes first is the boundary.
_SIDE_PANEL = re.compile(r"\s{2,}|[─-╿]")


def _drop_side_panel(text: str) -> str:
    # Strip first: a continuation line's own indentation is a leading gap of
    # exactly this shape, and is not the boundary being looked for here.
    return _SIDE_PANEL.split(text.strip(), maxsplit=1)[0]


def _wraps_option_above(lines: list[str], index: int, below_key: str) -> bool:
    """Whether `lines[index]` is the tail of a label wrapped flush left.

    Some pickers wrap a long label back to column 0 rather than under the
    label: agy 1.4.3 does at a phone's width, so "2. Yes, and always allow …
    that start with" continues on a line reading just "'touch'". Indentation
    alone took that for the chrome that ends the block and offered only the
    last option — "No, cancel" — as the one button. It is a wrap when the
    run of text it belongs to sits directly under the option numbered one
    below the option under it; the question above "1." never does, since a
    blank line or nothing numbered comes before it.
    """
    try:
        expected = str(int(below_key) - 1)
    except ValueError:
        return False
    for above in range(index - 1, max(-1, index - 5), -1):
        text = lines[above]
        if not text.strip():
            return False
        found = _OPTION.match(text)
        if found:
            return found.group(1) == expected
    return False


# Columns a dialog's own border and padding can take at the pane's right edge:
# a line wrapped inside the dialog stops a little short of the pane's width.
_WRAP_MARGIN = 4
# Where a sentence ends inside a line, so the one before the question is left out.
_SENTENCE_END = re.compile(r"[.?!](?:\s|$)")


def _wrapped_question(lines: list[str], index: int) -> str:
    """The question ending on `lines[index]`, with its start from the lines above.

    At a phone's width Claude Code breaks "Do you want to make this edit to
    SettingsPanel.tsx?" after "to", and the line with the "?" on it is then
    the file's name alone: that was shown as the question, and the feed could
    not tell which edit it was about. A line above is part of the question
    when the text runs on from it — the first word of the line under it would
    not have fitted on it — and only from the end of the sentence before, so
    a heading or a warning above the question is never taken in.
    """
    width = max(len(line.rstrip()) for line in lines) - _WRAP_MARGIN
    question = " ".join(_drop_side_panel(lines[index]).split())
    below = question
    for above in range(index - 1, max(-1, index - 5), -1):
        line = lines[above]
        text = " ".join(_drop_side_panel(line).split())
        if not text or _OPTION.match(line) or not any(c.isalnum() for c in text):
            break
        if len(line.rstrip()) + 1 + len(below.split(" ", 1)[0]) <= width:
            # There was room for more on it: the line under it starts afresh.
            break
        ends = list(_SENTENCE_END.finditer(text))
        if ends:
            start = text[ends[-1].end() :].strip()
            if start:
                question = f"{start} {question}"
            break
        question = f"{text} {question}"
        below = text
    return question


@dataclass
class Prompt:
    """A blocking question, reduced to something tappable."""

    question: str
    options: list[dict[str, str]] = field(default_factory=list)
    # Only the terminal can answer it (see `ActivitySignals.arrow_key_patterns`).
    terminal_only: bool = False
    # For a list picked by moving a highlight rather than by number (see
    # `_parse_cursor_list`): which option is highlighted now, counted from 0.
    # None for every other prompt.
    cursor: int | None = None
    # What the screen says above such a list. Claude Code's folder trust
    # question carries its warnings there ("This folder pre-approves 1 tool
    # permission ... Bash(ssh *)"), and answering it from a phone without
    # them is answering blind.
    context: str = ""

    def to_dict(self) -> dict[str, Any]:
        """What a client gets: the feed, its socket, the waiting list."""
        return {
            "question": self.question,
            "options": self.options,
            "terminal_only": self.terminal_only,
            "context": self.context or None,
        }


# The highlight in a list whose options carry no number: Claude Code's folder
# trust question ("❯ No, exit" over "  Yes, I trust this folder"), checked
# against 2.1.309. The marker takes the place of two spaces, so every option's
# text starts in the same column.
_CURSOR_OPTION = re.compile(r"^(\s*)❯\s+(\S.*?)\s*$")
# What such a list's footer says, just under it.
_CURSOR_FOOTER = re.compile(r"enter to (confirm|select)", re.IGNORECASE)


def _parse_cursor_list(lines: list[str]) -> tuple[list[str], int, int] | None:
    """(labels, highlighted, first line) of a list picked with the arrow keys.

    Only a list directly above an "Enter to confirm" footer that is the last
    thing on the screen. Anywhere higher up it is scrollback — the agent
    quoting such a screen, or the trust question left behind after Claude
    exited — and Claude Code's own permission question, which says "Esc to
    cancel · Tab to amend" and nothing about Enter, would be read as that old
    list: tapping its "No" sent an Enter that approved the real "1. Yes".

    Claude Code's own input line also starts with ❯, and that one is no
    choice. A label long enough to wrap continues in the column the next
    option would start in, which reads as one more option; an answer is
    checked against the screen after moving (see `_select_by_cursor`), so a
    misread can make an answer refuse, never land on the wrong option.
    """
    filled = [index for index, line in enumerate(lines) if line.strip()]
    if not filled or not _CURSOR_FOOTER.search(lines[filled[-1]]):
        return None
    footer = filled[-1]
    end = footer - 1
    while end >= 0 and not lines[end].strip():
        end -= 1
    if end < 0 or footer - end > 3:
        return None
    start = end
    while start > 0 and lines[start - 1].strip():
        start -= 1
    block = lines[start : end + 1]
    if any(_OPTION.match(line) or _RULE_LINE.fullmatch(line) for line in block):
        # Numbered: a permission question, answered by its numbers as ever.
        return None
    marked = [i for i, line in enumerate(block) if _CURSOR_OPTION.match(line)]
    if len(marked) != 1:
        return None
    column = _CURSOR_OPTION.match(block[marked[0]]).start(2)  # type: ignore[union-attr]
    labels: list[str] = []
    first = start
    for i, line in enumerate(block):
        found = _CURSOR_OPTION.match(line)
        indent = len(line) - len(line.lstrip())
        if not found and indent != column:
            # Not an option: a line directly above the list at its own
            # indent. Only what comes after it is the list.
            labels = []
            first = start + i + 1
            continue
        text = found.group(2) if found else line
        labels.append(" ".join(text.split())[:80])
    highlighted = marked[0] - (first - start)
    if len(labels) < 2 or not 0 <= highlighted < len(labels):
        return None
    return labels, highlighted, first


def _cursor_prompt(lines: list[str]) -> Prompt | None:
    parsed = _parse_cursor_list(lines)
    if parsed is None:
        return None
    labels, highlighted, first = parsed
    # The screen above the list, up to the dialog's top edge — the full-width
    # rule Claude Code draws there — and at most 30 lines: the question and
    # its warnings, never the scrollback above the dialog.
    top = max(0, first - 30)
    for index in range(first - 1, top - 1, -1):
        if _RULE_LINE.fullmatch(lines[index]):
            top = index + 1
            break
    above = [
        " ".join(line.split())
        for line in lines[top:first]
        # Rules and box drawing say nothing, and a long one is what made the
        # box wider than a phone.
        if not line.strip() or any(c.isalnum() for c in line)
    ]
    while above and not above[0]:
        above.pop(0)
    while above and not above[-1]:
        above.pop()
    context = "\n".join(above)
    # The question is the sentence ending in "?" nearest the list, read across
    # the wrapped lines — at a phone's width "Is this a project you created
    # or one you trust?" is split over two.
    flat = " ".join(" ".join(above).split())
    mark = flat.rfind("?")
    if mark != -1:
        begin = max(flat.rfind(". ", 0, mark), flat.rfind(": ", 0, mark))
        question = flat[begin + 2 if begin != -1 else 0 : mark + 1]
    else:
        question = next((line for line in reversed(above) if line), "")
    return Prompt(
        question=question[:200],
        options=[{"key": str(i + 1), "label": label} for i, label in enumerate(labels)],
        cursor=highlighted,
        context=context[:1500],
    )


def parse_prompt(pane: str, signals: ActivitySignals) -> Prompt | None:
    """Extract a question and its numbered options from a still terminal.

    This is what lets a phone answer without a keyboard. Scanning bottom-up
    matters: a long session's scrollback contains earlier prompts, and the one
    being asked now is the last one.
    """
    arrow = _arrow_match(pane, signals)
    if arrow is not None:
        # Checked against the shipped agy 1.4.3: these screens are cleared once
        # answered and leave nothing in the scrollback, so a match is the
        # screen showing now rather than one from the start of the session.
        return Prompt(question=_question_excerpt(pane, arrow)[:200], terminal_only=True)

    matched = _match(pane, signals.prompt_patterns)
    if matched is None:
        return None

    lines = pane.splitlines()
    if not _input_box_showing(pane):
        listed = _cursor_prompt(lines)
        if listed is not None:
            return listed
    options: list[dict[str, str]] = []
    seen: set[str] = set()
    first_option_index = len(lines)
    label_indent: int | None = None
    continuation: list[str] = []

    for index in range(len(lines) - 1, -1, -1):
        line = lines[index]
        found = _OPTION.match(line)
        if found:
            key, label = found.group(1), found.group(2)
            if key in seen:
                # Reached an earlier prompt's options; stop rather than mixing
                # two questions into one set of buttons.
                break
            seen.add(key)
            label_text = " ".join(_drop_side_panel(label).split())
            if continuation:
                # Continuation lines were collected bottom-up; restore reading order.
                continuation.reverse()
                label_text = " ".join([label_text, *continuation])
                continuation = []
            options.append({"key": key, "label": label_text[:80]})
            first_option_index = index
            label_indent = found.start(2)
        elif options and line.strip():
            if not any(c.isalnum() for c in line):
                # A separator — AskUserQuestion draws one between its own
                # numbered options and the "Chat about this" escape hatch
                # tacked on after them. It carries no meaning either way, so
                # it is skipped rather than read as real chrome: at column 0
                # it looked exactly like the flush-left boundary that is
                # supposed to end the block, and stopped the scan having
                # collected only the option below the rule.
                continue
            # A long label wraps onto an indented continuation line rather than
            # ending the block; tell the two apart by indentation. A wrapped
            # line lines up at or past the column where the label text started,
            # while real chrome (question, separators) sits flush/base indent.
            indent = len(line) - len(line.lstrip())
            if label_indent is not None and indent >= label_indent:
                continuation.append(" ".join(_drop_side_panel(line).split()))
            elif _wraps_option_above(lines, index, options[-1]["key"]):
                continuation.append(" ".join(_drop_side_panel(line).split()))
            else:
                break

    options.reverse()

    # Look upward from the options for the question. Prefer a line containing
    # '?' — the nearest non-empty line is often chrome ("Security guide", a
    # link, a separator) — but fall back to it, since not every prompt is
    # phrased as a question. Bounded, so an unrelated question further up the
    # scrollback is never mistaken for this one.
    question = ""
    fallback = ""
    for index in range(first_option_index - 1, max(-1, first_option_index - 16), -1):
        text = " ".join(_drop_side_panel(lines[index]).split())
        if not text or _OPTION.match(lines[index]):
            continue
        # Box drawing and separators carry no meaning.
        if not any(c.isalnum() for c in text):
            continue
        if not fallback:
            fallback = text
        if "?" in text:
            question = _wrapped_question(lines, index)
            break

    question = question or fallback or _question_excerpt(pane, matched)

    # A trailing parenthetical is context, not the question; on a phone the
    # question itself is what has to be readable at a glance.
    head, sep, _ = question.partition("? ")
    if sep:
        question = head + "?"

    return Prompt(question=question[:200], options=options)


# An answer that is nothing but an option's number, as a tapped button sends.
_OPTION_KEY = re.compile(r"[0-9]{1,2}")


def offers(prompt: Prompt | None, key: str) -> bool:
    """Whether `key` is the number of one of `prompt`'s options."""
    if prompt is None or not _OPTION_KEY.fullmatch(key):
        return False
    return any(option.get("key") == key for option in prompt.options)


def _same_label(a: str | None, b: str | None) -> bool:
    return " ".join((a or "").split()).casefold() == " ".join((b or "").split()).casefold()


# How long a list's highlight gets to follow the arrow keys before the answer
# is given up on: a redraw takes a few tens of milliseconds, a busy machine
# longer.
_CURSOR_SETTLE_TRIES = 8
_CURSOR_SETTLE_SECONDS = 0.15


async def _select_by_cursor(
    conn: asyncssh.SSHClientConnection,
    container: str,
    harness: Harness,
    prompt: Prompt,
    key: str,
    *,
    session: str,
) -> None:
    """Pick an option of a list that has no numbers to press.

    There is no key that names an option here, only arrows that move the
    highlight and an Enter that takes whatever it is on — and in Claude
    Code's folder trust question that is "No, exit" or trusting the folder.
    So the highlight is moved by exactly the difference (the list wraps
    around, so one press too many lands somewhere else entirely), the screen
    is read again, and Enter goes only once the same list shows the chosen
    option highlighted. Anything else — another question, a list that reads
    differently, a highlight that did not get there — and nothing is
    confirmed: the person is told to look at the terminal.
    """
    assert prompt.cursor is not None
    target = int(key) - 1
    wanted = [option["label"] for option in prompt.options]
    steps = target - prompt.cursor
    if steps:
        await sessions.send_key_names(
            conn, container, ["Down" if steps > 0 else "Up"] * abs(steps), session=session
        )
    signals = harness.activity_signals()
    for attempt in range(_CURSOR_SETTLE_TRIES):
        if attempt or steps:
            await asyncio.sleep(_CURSOR_SETTLE_SECONDS)
        pane = await sessions.capture_pane(conn, container, session=session, lines=80)
        now = parse_prompt(pane, signals)
        if (
            now is not None
            and now.cursor is not None
            and [option["label"] for option in now.options] == wanted
            and now.cursor == target
        ):
            await sessions.send_key_names(conn, container, ["Enter"], session=session)
            return
    raise NeedsTerminal(
        f"The highlight in {harness.display_name}'s list did not land on "
        f"\u201c{wanted[target]}\u201d, so nothing was confirmed. "
        "Open the terminal to see what it is asking."
    )


async def send_answer(
    conn: asyncssh.SSHClientConnection,
    container: str,
    harness: Harness,
    key: str,
    *,
    session: str = sessions.DEFAULT_SESSION,
    label: str | None = None,
) -> None:
    """Type an answer into the session, with an Enter after it unless that
    Enter could approve something nobody saw.

    Normally Enter goes after whatever is typed: a typed message needs it to
    be sent at all, and it is how every harness's prompts have always been
    answered from here. A harness whose picker acts on the digit alone
    (`select_submits` — Antigravity, checked against the shipped 1.4.3
    binary) has already picked *and confirmed* the option by the time the
    Enter arrives, so the Enter lands on whatever it draws next. Usually
    that is the empty input box, where it was seen to do nothing. But a
    reply can carry several tool calls, and if the next permission prompt
    is already on screen the Enter confirms its highlighted option — which
    starts out as "1. Yes": a second command approved that the person never
    saw.

    So for such a harness, a number sent while a prompt is on screen goes
    alone — whether or not it is one of the options that could be read off
    the pane, because the harness acts on the digit either way, and a label
    wrapped in some way the parser has not met must not turn the guard off.
    Everything else is sent exactly as before, Enter included: a typed
    message, a number with no prompt showing, and every answer to every
    other harness. The two ways the check can be wrong are lopsided, which
    is why it leans this way: if the prompt has gone by the time the digit
    lands, the digit sits unsent in the input box where the person can see
    it, rather than an Enter approving something.

    And nothing is typed at all into a question only the terminal can answer
    (`ActivitySignals.arrow_key_patterns`): raises `NeedsTerminal`.

    A list with no numbers to press — a highlight moved with the arrow keys,
    as in Claude Code's folder trust question — is answered by moving the
    highlight and checking where it landed (`_select_by_cursor`); nothing
    typed goes to it.

    The pane is read first for every harness: which of these applies cannot
    be known without it. `label`, when the client sends the option's label
    with its number, must still be that option's label: the question on
    screen can have changed since the person looked, and the same number
    would then answer something else.
    """
    signals = harness.activity_signals()
    enter = True
    pane = await sessions.capture_pane(conn, container, session=session, lines=80)
    prompt = parse_prompt(pane, signals)
    if label is not None and _OPTION_KEY.fullmatch(key):
        # A tapped option. Its number answers nothing once the question has
        # gone — typed into the input box, it would go to the agent as a
        # message — and it answers something else if the question changed.
        if prompt is None:
            raise QuestionChanged(
                f"{harness.display_name} is not asking that any more. Nothing was sent."
            )
        shown = next((o["label"] for o in prompt.options if o.get("key") == key), None)
        if not _same_label(shown, label):
            raise QuestionChanged(
                f"{harness.display_name} is asking something else now: {prompt.question}"
            )
    if prompt is not None and prompt.cursor is not None:
        if not offers(prompt, key):
            # Whatever is typed, its Enter would take the highlighted option.
            raise NeedsTerminal(
                f"{harness.display_name} is waiting on a choice: {prompt.question} "
                "Tap one of its options, or answer in the terminal."
            )
        await _select_by_cursor(conn, container, harness, prompt, key, session=session)
        return
    if signals.select_submits or signals.arrow_key_patterns:
        if prompt is not None and prompt.terminal_only:
            raise NeedsTerminal(
                f"{harness.display_name} is asking something only the terminal "
                f"can answer: {prompt.question} Open the terminal to answer it."
            )
        if signals.select_submits and prompt is not None:
            if not _OPTION_KEY.fullmatch(key):
                # Its Enter would confirm the highlighted option, which
                # starts out as "Yes".
                raise NeedsTerminal(
                    f"{harness.display_name} is waiting on a choice: {prompt.question} "
                    "Answer it with one of its options first, or in the terminal."
                )
            enter = False
    await sessions.send_keys(conn, container, key, session=session, enter=enter)


class NeedsTerminal(Exception):
    """The prompt on screen takes arrow keys, so it cannot be answered from
    the feed without guessing what Enter would pick."""


class QuestionChanged(NeedsTerminal):
    """The option tapped is not what that number means on screen any more."""


# How long a pane gets to show that its agent is working before a Stop is
# refused: it is read this many more times, this far apart (1.5 s in all).
# Claude Code's and agy's spinners redraw several times a second for as long
# as a turn runs, so the pane of an agent at work differs from one read to the
# next; the spare read is for one that happens to land on the same frame. The
# monitor's record cannot say this: it is up to a sweep old, and it goes on
# calling a still pane "working" for IDLE_AFTER_SECONDS.
INTERRUPT_LOOKS = 5
INTERRUPT_LOOK_SECONDS = 0.3
# How many changes in a row, one per read, count as an agent at work. One is
# not enough: the turn ending is a change too (the spinner gives way to the
# final reply), and an Escape sent on it would reach an agent that had just
# stopped, where a second Escape opens Claude Code's rewind menu.
INTERRUPT_MOVES = 2
# After the Escape, how many more reads the pane gets to go still in (1.5 s
# at most). That is how the feed learns the Stop landed: the activity cannot
# say so in time, as it goes on calling a still pane "working" for
# IDLE_AFTER_SECONDS.
INTERRUPT_SETTLE_LOOKS = 5


class CannotInterrupt(Exception):
    """A Stop that was not sent, and why."""


class AskingSomething(CannotInterrupt):
    """A question is on screen, where Esc is an answer rather than a Stop."""


class NotWorking(CannotInterrupt):
    """The agent is not in the middle of anything, so there is nothing to stop."""


def _refuse_while_asking(pane: str, harness: Harness, signals: ActivitySignals) -> None:
    prompt = parse_prompt(pane, signals)
    if prompt is not None:
        raise AskingSomething(
            f"{harness.display_name} is asking something: {prompt.question} "
            "Nothing was sent, since Esc would answer it. Answer it instead."
        )


async def send_interrupt(
    conn: asyncssh.SSHClientConnection,
    container: str,
    harness: Harness,
    *,
    session: str = sessions.DEFAULT_SESSION,
) -> bool:
    """Stop the agent's turn, as Esc in the terminal would — only while it is
    working and asking nothing. Returns whether the pane went still after.

    Esc is not a neutral key. At a permission prompt it means "No" (Claude
    Code's dialog says "Esc to cancel"), and on an idle Claude Code a second
    one opens the rewind menu. So the pane is read first and the Stop refused
    if a question is on it; then it is watched until it has changed on
    `INTERRUPT_MOVES` reads in a row, since a working agent's spinner redraws
    within a fraction of a second while a finished one changes once and holds
    still; and only then is the key pressed. A question that appears while
    watching refuses it too. Raises a `CannotInterrupt` for every Stop it does
    not send.

    Once the key has gone, the pane is watched again, this time for it to stop
    changing: an agent that was stopped draws its idle screen and holds it.
    False means that was not seen, either because the agent is still at work
    or because the pane could not be read; the key has been sent either way.

    Spacing Stops out, so that two never arrive as a double Escape, is the
    caller's to do: it is about every request for this session, not this one.
    """
    keys = harness.interrupt_keys()
    if not keys:
        raise CannotInterrupt(
            f"Moonphase does not know how to stop {harness.display_name} from here. "
            "Use the terminal."
        )
    signals = harness.activity_signals()
    previous = await sessions.capture_pane(conn, container, session=session, lines=80)
    _refuse_while_asking(previous, harness, signals)
    working = False
    if previous.strip():
        working = _match(previous, signals.busy_patterns) is not None
        moves = 0
        for _ in range(INTERRUPT_LOOKS):
            if working:
                break
            await asyncio.sleep(INTERRUPT_LOOK_SECONDS)
            pane = await sessions.capture_pane(conn, container, session=session, lines=80)
            if not pane.strip():
                # A read that failed is not a change; it says nothing either way.
                continue
            _refuse_while_asking(pane, harness, signals)
            # Counted between each read and the one before it, not against the
            # first: what matters is that the pane is still moving now.
            moves = moves + 1 if _digest(pane) != _digest(previous) else 0
            previous = pane
            working = (
                moves >= INTERRUPT_MOVES
                or _match(pane, signals.busy_patterns) is not None
            )
    if not working:
        raise NotWorking(
            f"{harness.display_name} is not working on anything, so there is nothing to stop."
        )
    await sessions.send_key_names(conn, container, list(keys), session=session)
    return await _went_still(conn, container, signals, session=session)


async def _went_still(
    conn: asyncssh.SSHClientConnection,
    container: str,
    signals: ActivitySignals,
    *,
    session: str,
) -> bool:
    """Whether the pane stops changing within `INTERRUPT_SETTLE_LOOKS` reads.

    Two reads in a row the same are what a stopped agent looks like, by the
    same reasoning that took a pane changing read after read for one at work.
    A pane that shows a busy marker is not stopped, however still it is.
    """
    last: str | None = None
    for _ in range(INTERRUPT_SETTLE_LOOKS):
        await asyncio.sleep(INTERRUPT_LOOK_SECONDS)
        try:
            pane = await sessions.capture_pane(conn, container, session=session, lines=80)
        except SSHError:
            # The key went; whether it landed is the one thing left unknown.
            return False
        if not pane.strip():
            continue
        digest = _digest(pane)
        if digest == last and _match(pane, signals.busy_patterns) is None:
            return True
        last = digest
    return False


def agent_name(harness: Harness | None) -> str:
    """What a notification calls the agent.

    Claude Code sessions' notifications have always said "Claude" — how
    people refer to it — and that is kept rather than reworded under everyone
    who already gets them; no harness at all means the same, as it did before
    there was a choice. Every other harness is called by its own name:
    "Claude is waiting" about an Antigravity session sends someone looking
    for the wrong thing.
    """
    if harness is None or harness.kind is HarnessKind.CLAUDE_CODE:
        return "Claude"
    return harness.display_name


def notification_for(
    previous: ActivityState,
    current: ActivityState,
    detail: str | None,
    project: str,
    harness: Harness | None = None,
    session: str | None = None,
) -> tuple[str, str] | None:
    """The (title, body) worth interrupting someone for, or None.

    Only the working → stopped-working transitions qualify. Notifying on
    entering `working` would fire every time the user themselves typed
    something, which is the fastest way to get notifications muted.

    `harness` is the session's, so the body names the agent that is actually
    waiting (see `agent_name`); it is only asked for its name once there is
    something to say.

    `session` is the session's display name. With several sessions in one
    project, "landing-page needs you" does not say which of them to open, so
    the title names both, the way the phone feed's header does.
    """
    if previous != ActivityState.WORKING:
        return None

    where = f"{project} · {session}" if session else project
    if current is ActivityState.AWAITING_INPUT:
        return (
            f"{where} needs you",
            detail or f"{agent_name(harness)} is waiting for an answer.",
        )
    if current is ActivityState.IDLE:
        return (f"{where} finished", f"{agent_name(harness)} stopped working.")
    return None
