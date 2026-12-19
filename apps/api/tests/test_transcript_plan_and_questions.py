"""Plans and questions, carried whole rather than as a one-line summary.

ExitPlanMode asks the person to approve a plan, and AskUserQuestion asks them
to pick between options. Both used to reach the feed as one tool row: the plan
cut to 160 characters, the questions blank, because their input is a list and
the generic summary looks for a string. Nobody can approve a plan they cannot
read, so the feed now gets the plan and the questions themselves, and the
answers once they are given. The shapes are the ones Claude Code 2.1 writes.
"""

from __future__ import annotations

from moonphase.harness import get as get_harness
from moonphase.harness.claude_code import MAX_PLAN_CHARS
from moonphase.schemas import TranscriptEventOut

CLAUDE = get_harness("claude_code")

PLAN = """# Add a health endpoint

## Context
The load balancer needs something to poll.

## Steps
1. Add `GET /health` to the meta router.
2. Test it.
"""

QUESTIONS = [
    {
        "question": "Which database should the tests use?",
        "header": "Test DB",
        "multiSelect": False,
        "options": [
            {"label": "SQLite", "description": "Fast, but not what production runs."},
            {"label": "Postgres", "description": "Matches production; needs Docker."},
        ],
    },
    {
        "question": "Which checks should run on every push?",
        "header": "CI",
        "multiSelect": True,
        "options": [{"label": "Lint", "description": ""}, {"label": "Unit tests"}],
    },
]


def tool_call(name: str, tool_input) -> dict:
    return {
        "type": "assistant",
        "uuid": "a1",
        "timestamp": "2026-12-01T10:00:00Z",
        "message": {
            "role": "assistant",
            "content": [{"type": "tool_use", "id": "toolu_1", "name": name, "input": tool_input}],
        },
    }


def tool_result(text: str, structured=None, *, is_error: bool = False) -> dict:
    record = {
        "type": "user",
        "uuid": "u1",
        "timestamp": "2026-12-01T10:01:00Z",
        "message": {
            "role": "user",
            "content": [
                {
                    "type": "tool_result",
                    "tool_use_id": "toolu_1",
                    "content": text,
                    "is_error": is_error,
                }
            ],
        },
    }
    if structured is not None:
        record["toolUseResult"] = structured
    return record


def test_a_plan_arrives_whole_with_its_title_as_the_summary() -> None:
    """The card shows the plan; the one-line row a plan used to be shows its title."""
    [event] = CLAUDE.parse_transcript_record(
        tool_call("ExitPlanMode", {"plan": PLAN, "planFilePath": "/home/dev/.claude/plans/x.md"})
    )
    assert event.kind == "tool"
    assert event.tool == "ExitPlanMode"
    assert event.plan == PLAN.strip()
    assert event.text == "Add a health endpoint"


def test_a_runaway_plan_is_bounded_and_says_so() -> None:
    """A poll must stay cheap, and a plan cut short must not look complete."""
    [event] = CLAUDE.parse_transcript_record(
        tool_call("ExitPlanMode", {"plan": "# Big\n" + "x" * (MAX_PLAN_CHARS * 2)})
    )
    assert event.plan is not None
    assert len(event.plan) < MAX_PLAN_CHARS + 100
    assert event.plan.endswith("the rest of this plan is in the terminal.*")


def test_an_exit_plan_mode_call_without_a_plan_stays_a_plain_tool_row() -> None:
    for bad in [None, {}, {"plan": ""}, {"plan": 3}]:
        [event] = CLAUDE.parse_transcript_record(tool_call("ExitPlanMode", bad))
        assert event.plan is None
        assert event.tool == "ExitPlanMode"


def test_questions_arrive_with_their_options_and_descriptions() -> None:
    """Descriptions are what the terminal shows under each option, and why one is picked."""
    [event] = CLAUDE.parse_transcript_record(tool_call("AskUserQuestion", {"questions": QUESTIONS}))
    assert event.tool == "AskUserQuestion"
    # Blank before: the input is a list, so the generic summary found nothing.
    assert event.text == "Which database should the tests use?"
    assert event.questions is not None
    first, second = event.questions
    assert first.question == "Which database should the tests use?"
    assert first.header == "Test DB"
    assert first.multi_select is False
    assert [(o.label, o.description) for o in first.options] == [
        ("SQLite", "Fast, but not what production runs."),
        ("Postgres", "Matches production; needs Docker."),
    ]
    assert second.multi_select is True
    assert [(o.label, o.description) for o in second.options] == [
        ("Lint", ""),
        ("Unit tests", ""),
    ]
    # Still open: nothing has been answered on the call itself.
    assert all(q.answer is None for q in event.questions)


def test_malformed_questions_and_options_are_skipped_not_fatal() -> None:
    """A transcript is read while it is written; show what parses."""
    [event] = CLAUDE.parse_transcript_record(
        tool_call(
            "AskUserQuestion",
            {
                "questions": [
                    "not a question",
                    {"header": "no text"},
                    {
                        "question": "Keep going?",
                        "options": [{"label": ""}, 7, "Yes", {"label": "No"}],
                    },
                ]
            },
        )
    )
    assert event.questions is not None
    [only] = event.questions
    assert only.question == "Keep going?"
    assert [o.label for o in only.options] == ["Yes", "No"]

    for bad in [None, {}, {"questions": "x"}, {"questions": []}]:
        [event] = CLAUDE.parse_transcript_record(tool_call("AskUserQuestion", bad))
        assert event.questions is None


def test_the_answers_ride_on_the_result_next_to_their_questions() -> None:
    """Claude Code records the questions again beside the answers; both are passed on."""
    structured = {
        "questions": QUESTIONS,
        "answers": {
            "Which database should the tests use?": "Postgres",
            "Which checks should run on every push?": "Lint, Unit tests",
        },
        "annotations": {},
    }
    [event] = CLAUDE.parse_transcript_record(
        tool_result('Your questions have been answered: "…"="Postgres".', structured)
    )
    assert event.kind == "result"
    assert event.ok is True
    assert event.questions is not None
    assert [(q.question, q.answer) for q in event.questions] == [
        ("Which database should the tests use?", "Postgres"),
        ("Which checks should run on every push?", "Lint, Unit tests"),
    ]


def test_a_question_answered_with_typed_text_carries_that_text() -> None:
    """"Other" lets the person type instead of picking; that is the answer too."""
    structured = {
        "questions": QUESTIONS[:1],
        "answers": {"Which database should the tests use?": "Whatever CI already has"},
    }
    [event] = CLAUDE.parse_transcript_record(tool_result("answered", structured))
    assert event.questions is not None
    assert event.questions[0].answer == "Whatever CI already has"


def test_a_declined_question_carries_no_answers() -> None:
    """Pressing Escape is a refusal, shown as the failed call it is."""
    [event] = CLAUDE.parse_transcript_record(
        tool_result(
            "The user doesn't want to proceed with this tool use.",
            "Error: declined",
            is_error=True,
        )
    )
    assert event.ok is False
    assert event.questions is None


def test_other_results_carry_no_questions() -> None:
    """Only a result recorded with answers is treated as one."""
    [event] = CLAUDE.parse_transcript_record(
        tool_result("User has approved your plan.", {"plan": PLAN, "isAgent": False})
    )
    assert event.questions is None
    assert event.plan is None


def test_the_polling_fallback_keeps_the_plan_and_the_answered_questions() -> None:
    """Polling validates through `TranscriptEventOut`, which drops any field it lacks."""
    [call] = CLAUDE.parse_transcript_record(tool_call("ExitPlanMode", {"plan": PLAN}))
    assert TranscriptEventOut.model_validate(call.to_dict()).plan == PLAN.strip()

    structured = {"questions": QUESTIONS, "answers": {QUESTIONS[0]["question"]: "SQLite"}}
    [result] = CLAUDE.parse_transcript_record(tool_result("answered", structured))
    out = TranscriptEventOut.model_validate(result.to_dict())
    assert out.questions is not None
    assert out.questions[0].answer == "SQLite"
    assert out.questions[0].options[1].description == "Matches production; needs Docker."
    assert out.questions[1].multi_select is True
    assert out.questions[1].answer is None
