"""A question wrapped over two lines is read as the whole question.

At a phone's width — and a tmux window keeps the width of the last phone that
attached to it — Claude Code breaks "Do you want to make this edit to
SettingsPanel.tsx?" after "to". Only the line with the "?" on it was read, so
the question was the file's name alone, and the feed could not tell which
edit it was about and showed no diff under it.
"""

from __future__ import annotations

from moonphase.activity import parse_prompt
from moonphase.harness import get as get_harness

CLAUDE = get_harness("claude_code").activity_signals()

RULE = "─" * 40
DASHES = "╌" * 40


def test_an_edit_question_wrapped_at_a_phones_width_is_read_whole() -> None:
    pane = "\n".join(
        [
            RULE,
            " Edit file",
            " src/components/SettingsPanel.tsx",
            DASHES,
            "  12 -  const a = 1",
            "  12 +  const a = 2",
            DASHES,
            " Do you want to make this edit to",
            " SettingsPanel.tsx?",
            " ❯ 1. Yes",
            "   2. Yes, allow all edits during this",
            "   session (shift+tab)",
            "   3. No, and tell Claude what to do",
            "",
            " Esc to cancel · Tab to amend",
        ]
    )
    prompt = parse_prompt(pane, CLAUDE)
    assert prompt is not None
    assert prompt.question == "Do you want to make this edit to SettingsPanel.tsx?"
    assert [o["key"] for o in prompt.options] == ["1", "2", "3"]


def test_a_wrapped_question_keeps_its_start_but_not_the_sentence_before() -> None:
    """Text that runs on into the question only counts from where its sentence starts."""
    pane = "\n".join(
        [
            RULE,
            " This folder pre-approves one tool. Is",
            " this a project you created or one you",
            " trust?",
            " ❯ 1. Yes, I trust this folder",
            "   2. No, exit",
        ]
    )
    prompt = parse_prompt(pane, CLAUDE)
    assert prompt is not None
    assert prompt.question == "Is this a project you created or one you trust?"


def test_a_line_above_that_had_room_to_spare_is_not_part_of_the_question() -> None:
    """A heading directly over a question that fits is a line of its own."""
    pane = "\n".join(
        [
            RULE,
            " Bash command",
            " Do you want to proceed?",
            " ❯ 1. Yes",
            "   2. No",
        ]
    )
    prompt = parse_prompt(pane, CLAUDE)
    assert prompt is not None
    assert prompt.question == "Do you want to proceed?"


def test_a_question_on_one_line_reads_as_it_did() -> None:
    """Wide panes are unaffected: the question line is the question."""
    pane = "\n".join(
        [
            "─" * 80,
            " Edit file",
            " Do you want to make this edit to auth.py?",
            " ❯ 1. Yes",
            "   2. No, and tell Claude what to do differently (esc)",
        ]
    )
    prompt = parse_prompt(pane, CLAUDE)
    assert prompt is not None
    assert prompt.question == "Do you want to make this edit to auth.py?"
