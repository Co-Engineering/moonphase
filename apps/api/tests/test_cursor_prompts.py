"""Lists picked by moving a highlight, answered from a phone.

Claude Code's folder trust question has no numbers to press: "❯ No, exit"
over "Yes, I trust this folder", moved with the arrow keys and taken with
Enter. The feed showed the question with no buttons and refused typing, and
the phone's terminal has no arrow keys, so it could not be answered at all.

The panes are captured from Claude Code 2.1.309 at a phone's width and a
desktop's, before and after one Down (fixtures/claude_code/trust_*), plus
a newer release's wording transcribed from a phone screenshot. A fake
stands in for `docker exec` and moves the highlight the way the real one
does — including wrapping round past the last option, which is why the
number of presses has to be exact.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from moonphase import activity, docker_remote, ssh
from moonphase.activity import parse_prompt
from moonphase.harness import get as get_harness

CLAUDE = get_harness("claude_code")
SIGNALS = CLAUDE.activity_signals()
SESSION = "La"
FIXTURES = Path(__file__).parent / "fixtures" / "claude_code"


def pane(name: str) -> str:
    return (FIXTURES / f"{name}.txt").read_text()


# --- reading the list --------------------------------------------------------


@pytest.mark.parametrize("name", ["trust_w44", "trust_w100", "trust_newer_phone"])
def test_the_trust_question_becomes_buttons_with_its_warnings(name: str) -> None:
    prompt = parse_prompt(pane(name), SIGNALS)

    assert prompt is not None and not prompt.terminal_only
    assert prompt.question == "Is this a project you created or one you trust?"
    labels = [o["label"] for o in prompt.options]
    assert labels[0] == "No, exit"
    assert labels[1].startswith("Yes, I trust this folder")
    assert [o["key"] for o in prompt.options] == ["1", "2"]
    assert prompt.cursor == 0
    # What it pre-approves is the reason to say no; it has to be on the phone.
    assert "Bash(ssh *)" in prompt.context
    assert "pre-approves 1 tool" in " ".join(prompt.context.split())


def test_the_highlight_is_read_where_it_is() -> None:
    prompt = parse_prompt(pane("trust_w44_down"), SIGNALS)
    assert prompt is not None and prompt.cursor == 1


def test_the_repository_warning_of_a_newer_release_is_kept() -> None:
    prompt = parse_prompt(pane("trust_newer_phone"), SIGNALS)
    assert prompt is not None
    assert "trusts that whole repository" in " ".join(prompt.context.split())


def test_a_numbered_permission_question_is_read_by_its_numbers_as_ever() -> None:
    numbered = (
        "⏺ Edit(src/auth.py)\n\n Do you want to make this edit to auth.py?\n"
        " ❯ 1. Yes\n   2. No, tell Claude what to do differently\n\n"
        " Enter to confirm · Esc to cancel\n"
    )
    prompt = parse_prompt(numbered, SIGNALS)
    assert prompt is not None and prompt.cursor is None
    assert [o["key"] for o in prompt.options] == ["1", "2"]


def test_claudes_own_input_line_is_not_a_list() -> None:
    idle = (
        "⏺ Done.\n"
        "────────────────────────────────────────\n"
        "❯ enter to confirm the plan, please\n"
        "────────────────────────────────────────\n"
        "  ? for shortcuts\n"
    )
    assert parse_prompt(idle, SIGNALS) is None or parse_prompt(idle, SIGNALS).cursor is None


# --- answering it -------------------------------------------------------------


class _Claude:
    """`docker exec` into a pane showing the trust list, with a highlight that
    follows Up and Down and wraps round, as Claude Code's does."""

    def __init__(self, base: str, *, stuck: bool = False) -> None:
        self.base = base
        self.cursor = 0
        self.stuck = stuck
        self.calls: list[list[str]] = []

    def render(self) -> str:
        lines = []
        for line in self.base.splitlines():
            text = line.strip()
            if text == "❯ No, exit" or text == "No, exit":
                lines.append(" ❯ No, exit" if self.cursor == 0 else "   No, exit")
            elif text.lstrip("❯ ").startswith("Yes, I trust this folder"):
                label = text.lstrip("❯ ")
                lines.append(f" ❯ {label}" if self.cursor == 1 else f"   {label}")
            else:
                lines.append(line)
        return "\n".join(lines)

    async def exec_capture(self, _c: Any, _n: str, command: list[str], **_: Any):
        self.calls.append(list(command))
        if command[:2] == ["tmux", "capture-pane"]:
            return ssh.CommandResult(exit_status=0, stdout=self.render(), stderr="")
        if command[:2] == ["tmux", "send-keys"] and "-l" not in command:
            for key in command[4:]:
                if not self.stuck and key in ("Down", "Up"):
                    self.cursor = (self.cursor + (1 if key == "Down" else -1)) % 2
        return ssh.CommandResult(exit_status=0, stdout="", stderr="")

    def sent(self) -> list[list[str]]:
        return [c[4:] for c in self.calls if c[:2] == ["tmux", "send-keys"]]


@pytest.fixture
def claude(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(activity, "_CURSOR_SETTLE_SECONDS", 0)

    def showing(name: str = "trust_w44", **kw: Any) -> _Claude:
        fake = _Claude(pane(name), **kw)
        monkeypatch.setattr(docker_remote, "exec_capture", fake.exec_capture)
        return fake

    return showing


async def test_yes_moves_down_once_and_confirms_only_once_it_is_highlighted(claude) -> None:
    fake = claude()

    await activity.send_answer(None, "c", CLAUDE, "2", session=SESSION)  # type: ignore[arg-type]

    assert fake.sent() == [["Down"], ["Enter"]]
    assert fake.cursor == 1


async def test_the_highlighted_option_needs_only_enter(claude) -> None:
    fake = claude()

    await activity.send_answer(None, "c", CLAUDE, "1", session=SESSION)  # type: ignore[arg-type]

    assert fake.sent() == [["Enter"]]


async def test_going_up_from_the_second_option(claude) -> None:
    fake = claude()
    fake.cursor = 1

    await activity.send_answer(None, "c", CLAUDE, "1", session=SESSION)  # type: ignore[arg-type]

    assert fake.sent() == [["Up"], ["Enter"]]


async def test_a_highlight_that_did_not_move_is_never_confirmed(claude) -> None:
    """Enter would take "No, exit" — or, the other way round, trust the folder
    when "No" was tapped. Nothing is confirmed; the terminal is the way on."""
    fake = claude(stuck=True)

    with pytest.raises(activity.NeedsTerminal, match="nothing was confirmed"):
        await activity.send_answer(None, "c", CLAUDE, "2", session=SESSION)  # type: ignore[arg-type]

    assert ["Enter"] not in fake.sent()


async def test_nothing_typed_goes_to_the_list(claude) -> None:
    fake = claude()

    with pytest.raises(activity.NeedsTerminal, match="waiting on a choice"):
        await activity.send_answer(None, "c", CLAUDE, "yes", session=SESSION)  # type: ignore[arg-type]

    assert fake.sent() == []


async def test_a_number_that_is_not_an_option_is_refused(claude) -> None:
    fake = claude()

    with pytest.raises(activity.NeedsTerminal):
        await activity.send_answer(None, "c", CLAUDE, "3", session=SESSION)  # type: ignore[arg-type]

    assert fake.sent() == []


async def test_an_answer_to_a_question_that_has_changed_is_refused(claude) -> None:
    """The phone tapped "Yes, I trust…" as option 2; option 2 on screen now
    reads otherwise. The same number must not answer the new question."""
    fake = claude()

    with pytest.raises(activity.QuestionChanged):
        await activity.send_answer(
            None, "c", CLAUDE, "2", session=SESSION, label="Yes, and don't ask again"  # type: ignore[arg-type]
        )

    assert fake.sent() == []


async def test_the_label_the_phone_saw_lets_the_answer_through(claude) -> None:
    fake = claude()

    await activity.send_answer(
        None, "c", CLAUDE, "2", session=SESSION, label="Yes, I trust this folder"  # type: ignore[arg-type]
    )

    assert fake.sent() == [["Down"], ["Enter"]]


def test_only_known_keys_are_ever_sent_by_name() -> None:
    import asyncio

    from moonphase import sessions

    with pytest.raises(ValueError):
        asyncio.run(sessions.send_key_names(None, "c", ["C-c"]))  # type: ignore[arg-type]


# --- only the list at the bottom of the screen ----------------------------------

# A real permission question, as Claude Code 2.1.309 draws it: its footer
# says nothing about Enter. Above it, the agent quoting the trust screen.
QUOTED_TRUST_ABOVE_PERMISSION = """\
⏺ This is what the phone shows for the trust question:

  ❯ No, exit
    Yes, I trust this folder

  Enter to confirm · Esc to cancel

⏺ Bash(git push --force origin main)

────────────────────────────────────────────────────────────────────
 Bash command

   git push --force origin main
   Push the rewritten history

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for git push commands in /work
   3. No, and tell Claude what to do differently (esc)

 Esc to cancel · Tab to amend
"""


def test_a_quoted_list_in_the_scrollback_never_stands_in_for_the_real_question() -> None:
    """The regression a review caught: the old list was read as the question,
    and tapping its "No, exit" sent an Enter that confirmed "1. Yes"."""
    prompt = parse_prompt(QUOTED_TRUST_ABOVE_PERMISSION, SIGNALS)

    assert prompt is not None and prompt.cursor is None
    assert [o["key"] for o in prompt.options] == ["1", "2", "3"]
    assert prompt.options[0]["label"] == "Yes"


async def test_tapping_the_quoted_lists_no_sends_nothing(claude, monkeypatch) -> None:
    fake = claude()
    fake.base = QUOTED_TRUST_ABOVE_PERMISSION

    with pytest.raises(activity.QuestionChanged):
        await activity.send_answer(
            None, "c", CLAUDE, "1", session=SESSION, label="No, exit"  # type: ignore[arg-type]
        )

    assert fake.sent() == []


def test_the_trust_screen_left_behind_after_claude_exits_is_no_question() -> None:
    """After "No, exit" the frame stays above the shell; arrows and Enter
    would go to bash."""
    after = pane("trust_w44_down") + "\n[moonphase] harness exited (status 0)\ndev@mp:~/work$ \n"
    prompt = parse_prompt(after, SIGNALS)
    assert prompt is None or prompt.cursor is None


async def test_a_tap_with_no_question_left_is_refused_not_typed(claude) -> None:
    """Typed into the input box, the number would go to the agent as a message."""
    fake = claude()
    fake.base = "⏺ Done.\n" + "─" * 40 + "\n❯ \n" + "─" * 40 + "\n  ? for shortcuts\n"

    with pytest.raises(activity.QuestionChanged, match="not asking that"):
        await activity.send_answer(
            None, "c", CLAUDE, "2", session=SESSION, label="Yes, I trust this folder"  # type: ignore[arg-type]
        )

    assert fake.sent() == []


def test_the_question_and_its_warnings_stop_at_the_top_of_the_dialog() -> None:
    """Scrollback above the dialog, question marks and all, is not part of it."""
    earlier = "$ claude\nDid the build pass? It did.\n" + "\n".join(
        f"log line {i}" for i in range(3)
    )
    prompt = parse_prompt(earlier + "\n" + pane("trust_w100"), SIGNALS)

    assert prompt is not None
    assert prompt.question == "Is this a project you created or one you trust?"
    assert "Did the build pass" not in prompt.context
    assert "─" not in prompt.context
