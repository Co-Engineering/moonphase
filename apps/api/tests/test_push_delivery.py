"""A push has to say how long it may wait and how hard to try.

pywebpush sends `TTL: 0` unless told otherwise, which a push service reads as
"deliver now or drop it". A phone that was asleep or offline at that moment
never heard that an agent was waiting for it. These pin what each kind of
notification now asks the push service for, and what the payload carries so
the app and the service worker can tell a late or outdated one from news.
"""

from __future__ import annotations

import base64
import json
import re
import time
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from moonphase import push
from moonphase.config import get_settings


@pytest.fixture(autouse=True)
def _configured(monkeypatch):
    get_settings.cache_clear()
    key = base64.urlsafe_b64encode(b"x" * 32).decode()
    monkeypatch.setenv("MOONPHASE_SECRET_KEY", key)
    public, private = push.generate_keypair()
    monkeypatch.setenv("MOONPHASE_VAPID_PUBLIC_KEY", public)
    monkeypatch.setenv("MOONPHASE_VAPID_PRIVATE_KEY", private)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture
def sent(monkeypatch) -> list[dict[str, Any]]:
    calls: list[dict[str, Any]] = []
    monkeypatch.setattr(push, "webpush", lambda **kwargs: calls.append(kwargs))
    return calls


def _subscription() -> push.Subscription:
    return push.Subscription(endpoint="https://fcm.googleapis.com/x", p256dh="p", auth="a")


async def test_a_question_is_urgent_and_kept_for_hours(sent) -> None:
    """Someone is blocked until they answer, so the phone is worth waking,
    and the question is still worth showing after a long tunnel."""
    await push.send(_subscription(), title="t", body="b", kind="awaiting_input")

    assert sent[0]["ttl"] == 4 * 3600
    assert sent[0]["headers"]["Urgency"] == "high"


async def test_finished_is_normal_and_only_kept_briefly(sent) -> None:
    """News only while fresh: a "finished" that turns up an hour late is noise."""
    await push.send(_subscription(), title="t", body="b", kind="idle")

    assert sent[0]["ttl"] == 15 * 60
    assert sent[0]["headers"]["Urgency"] == "normal"


async def test_nothing_is_ever_sent_with_a_ttl_of_zero(sent) -> None:
    """The bug itself: with no kind and no delivery given, it still waits."""
    await push.send(_subscription(), title="t", body="b")

    assert sent[0]["ttl"] > 0


async def test_an_explicit_delivery_wins_over_the_kind(sent) -> None:
    await push.send(
        _subscription(), title="t", body="b", kind="budget",
        delivery=push.Delivery(urgency="low", ttl=123),
    )

    assert sent[0]["ttl"] == 123
    assert sent[0]["headers"]["Urgency"] == "low"


async def test_a_topic_is_sent_only_when_there_is_one(sent) -> None:
    await push.send(_subscription(), title="t", body="b", topic=push.topic_for("session:s1"))
    await push.send(_subscription(), title="t", body="b")

    assert sent[0]["headers"]["Topic"] == push.topic_for("session:s1")
    assert "Topic" not in sent[1]["headers"]


async def test_the_payload_says_when_it_was_sent_and_which_session_it_is_about(sent) -> None:
    """The service worker softens a late delivery ("was waiting 3h ago"), and
    the app closes notifications for sessions that have moved on. Neither can
    do that without these two fields."""
    before = int(time.time() * 1000)
    await push.send(_subscription(), title="t", body="b", kind="idle", session="s1")
    after = int(time.time() * 1000)

    payload = json.loads(sent[0]["data"])
    assert before <= payload["sent_at"] <= after
    assert payload["session"] == "s1"
    assert payload["kind"] == "idle"


def test_a_topic_is_at_most_32_url_safe_characters() -> None:
    """RFC 8030 allows nothing else, and a push service refuses the whole
    message, not just the header, when the topic is malformed."""
    for key in ["session:0b7c1f2e-8a8e-4b5e-9d55-6f0e5b8c2a11", "", "x" * 500]:
        topic = push.topic_for(key)
        assert re.fullmatch(r"[A-Za-z0-9_-]{1,32}", topic), topic


def test_a_topic_is_stable_per_session_and_different_between_sessions() -> None:
    """Stable, so a session's newer push replaces its older one while held.
    Different, so one session's push never replaces another's."""
    assert push.topic_for("session:a") == push.topic_for("session:a")
    assert push.topic_for("session:a") != push.topic_for("session:b")


def test_a_topic_does_not_reveal_the_session_id() -> None:
    """Headers are read by the browser vendor's push service, unlike the
    encrypted payload."""
    session_id = "0b7c1f2e8a8e4b5e9d556f0e5b8c2a11"
    assert session_id not in push.topic_for(f"session:{session_id}")


def test_a_budget_warning_is_kept_until_its_window_resets() -> None:
    now = datetime(2026, 12, 18, 12, 0, tzinfo=UTC)

    soon = push.delivery_until(now + timedelta(hours=2), now)
    assert soon.ttl == 2 * 3600
    assert soon.urgency == "normal"


def test_a_budget_warning_is_never_held_longer_than_twelve_hours() -> None:
    """A weekly window can reset days away; a push service should not be
    holding a warning that long."""
    now = datetime(2026, 12, 18, 12, 0, tzinfo=UTC)

    assert push.delivery_until(now + timedelta(days=5), now).ttl == 12 * 3600
    assert push.delivery_until(None, now).ttl == 12 * 3600


def test_a_budget_warning_past_its_reset_still_gets_a_moment_rather_than_zero() -> None:
    """Zero means "now or never" to a push service, which is the bug this
    file exists for."""
    now = datetime(2026, 12, 18, 12, 0, tzinfo=UTC)

    assert push.delivery_until(now - timedelta(minutes=5), now).ttl == 60
