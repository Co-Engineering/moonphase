"""Push status is about the device asking, not about the person.

The status endpoint used to answer "subscribed" when any of the caller's
devices was. A second phone was then shown "Turn off on this device" and
could never turn itself on. These pin the wiring in the router: the device's
own endpoint goes to the query, and a renewal from the service worker reaches
the database untouched. What the SQL itself does is in
test_harness_accounts_db.py, which needs Postgres.
"""

from __future__ import annotations

import base64
import contextlib
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import HTTPException

from moonphase import push, queries
from moonphase.auth import Principal
from moonphase.config import get_settings
from moonphase.routers import notifications
from moonphase.schemas import PushRenewIn, PushStatusIn

ENDPOINT = "https://fcm.googleapis.com/fcm/send/this-phone"
PRINCIPAL = Principal(user_id="u1", email="me@example.com", claims={"sub": "u1"})


@pytest.fixture(autouse=True)
def _configured(monkeypatch):
    get_settings.cache_clear()
    key = base64.urlsafe_b64encode(b"x" * 32).decode()
    monkeypatch.setenv("MOONPHASE_SECRET_KEY", key)
    public, private = push.generate_keypair()
    monkeypatch.setenv("MOONPHASE_VAPID_PUBLIC_KEY", public)
    monkeypatch.setenv("MOONPHASE_VAPID_PRIVATE_KEY", private)
    get_settings.cache_clear()

    @contextlib.asynccontextmanager
    async def session(*_: Any):
        yield object()

    monkeypatch.setattr(notifications, "user_session", session)
    monkeypatch.setattr(notifications, "service_session", session)
    yield
    get_settings.cache_clear()


async def test_status_answers_for_the_endpoint_the_device_sent(monkeypatch) -> None:
    asked: list[str | None] = []

    async def has(_conn: Any, endpoint: str | None) -> bool:
        asked.append(endpoint)
        return endpoint == ENDPOINT

    monkeypatch.setattr(notifications.queries, "has_push_subscription", has)

    mine = await notifications.device_status(PushStatusIn(endpoint=ENDPOINT), PRINCIPAL)
    other = await notifications.device_status(
        PushStatusIn(endpoint="https://fcm.googleapis.com/fcm/send/second-phone"), PRINCIPAL
    )

    assert asked[0] == ENDPOINT
    assert mine.subscribed is True
    assert other.subscribed is False
    assert mine.configured is True and mine.public_key


async def test_a_device_with_no_subscription_is_not_subscribed(monkeypatch) -> None:
    """The second phone's case: the browser holds nothing yet, so there is
    nothing to turn off, whatever the person's other devices are doing."""

    async def has(_conn: Any, endpoint: str | None) -> bool:
        return endpoint is not None

    monkeypatch.setattr(notifications.queries, "has_push_subscription", has)

    status = await notifications.device_status(PushStatusIn(endpoint=None), PRINCIPAL)

    assert status.subscribed is False


async def test_the_plain_get_never_claims_this_device_is_subscribed() -> None:
    """It names no device, so "subscribed" there could only ever mean "some
    other device of yours", which is the answer that misled the second phone."""
    status = await notifications.push_status(PRINCIPAL)

    assert status.subscribed is False
    assert status.configured is True and status.public_key


def _renewal(**over: str) -> PushRenewIn:
    fields = {
        "old_endpoint": ENDPOINT,
        "old_auth": "old-auth-secret",
        "endpoint": "https://fcm.googleapis.com/fcm/send/rotated",
        "p256dh": "new-p256dh-key",
        "auth": "new-auth-secret",
        **over,
    }
    return PushRenewIn(**fields)


async def test_a_renewal_with_the_right_proof_is_stored(monkeypatch) -> None:
    seen: dict[str, Any] = {}

    async def renew(_conn: Any, **kwargs: Any) -> bool:
        seen.update(kwargs)
        return True

    monkeypatch.setattr(notifications.queries, "renew_push_subscription_privileged", renew)

    await notifications.renew(_renewal())

    assert seen["old_endpoint"] == ENDPOINT
    assert seen["old_auth"] == "old-auth-secret"
    assert seen["endpoint"].endswith("/rotated")


async def test_a_renewal_without_the_right_proof_is_refused(monkeypatch) -> None:
    async def renew(_conn: Any, **_: Any) -> bool:
        return False

    monkeypatch.setattr(notifications.queries, "renew_push_subscription_privileged", renew)

    with pytest.raises(HTTPException) as refused:
        await notifications.renew(_renewal())

    assert refused.value.status_code == 404


class _Result:
    def __init__(self, row: Any) -> None:
        self._row = row

    def first(self) -> Any:
        return self._row


class _Subscriptions:
    """A push_subscriptions table, answering the statements renewal makes.

    Only so the order of those statements can be checked here, where there
    is no Postgres: a refusal must come before anything is deleted. The SQL
    itself is tested in test_harness_accounts_db.py.
    """

    def __init__(self, rows: dict[str, tuple[str, str]]) -> None:
        self.rows = dict(rows)  # endpoint -> (user_id, auth)

    async def execute(self, statement: Any, params: dict[str, Any]) -> _Result:
        sql = " ".join(str(statement).split())
        if sql.startswith("select user_id, auth"):
            row = self.rows.get(params["e"])
            return _Result(SimpleNamespace(user_id=row[0], auth=row[1]) if row else None)
        if sql.startswith("insert"):
            # What `on conflict (endpoint) do update ... where` does.
            assert "where push_subscriptions.user_id = excluded.user_id" in sql
            held = self.rows.get(params["endpoint"])
            if held and held[0] != params["user_id"]:
                return _Result(None)
            self.rows[params["endpoint"]] = (params["user_id"], params["auth"])
            return _Result((1,))
        if sql.startswith("delete"):
            self.rows.pop(params["e"], None)
            return _Result(None)
        raise AssertionError(f"unexpected statement: {sql}")


async def _renew_in(table: _Subscriptions, *, endpoint: str, old: str = ENDPOINT) -> bool:
    return await queries.renew_push_subscription_privileged(
        table,  # type: ignore[arg-type]
        old_endpoint=old,
        old_auth="mine-secret",
        endpoint=endpoint,
        p256dh="chosen-p256dh",
        auth="chosen-auth",
        user_agent=None,
    )


async def test_a_renewal_onto_someone_elses_endpoint_changes_nothing() -> None:
    """Renewal has no sign-in and so no RLS. Anyone can subscribe a made-up
    endpoint and so know its secret; without this check they could then
    "renew" it onto another person's real endpoint and take that row over
    with keys the person's phone cannot decrypt."""
    victim = "https://fcm.googleapis.com/fcm/send/victims-phone"
    table = _Subscriptions(
        {ENDPOINT: ("attacker", "mine-secret"), victim: ("victim", "victims-secret")}
    )

    assert not await _renew_in(table, endpoint=victim)
    # Refused means refused: their own made-up row is not deleted either.
    assert table.rows == {
        ENDPOINT: ("attacker", "mine-secret"),
        victim: ("victim", "victims-secret"),
    }


async def test_a_renewal_moves_the_owners_row_to_the_new_endpoint() -> None:
    rotated = "https://fcm.googleapis.com/fcm/send/rotated"
    table = _Subscriptions({ENDPOINT: ("u1", "mine-secret")})

    assert await _renew_in(table, endpoint=rotated)
    assert table.rows == {rotated: ("u1", "chosen-auth")}


async def test_a_renewal_onto_the_same_endpoint_keeps_the_row() -> None:
    """Only the keys changed. Deleting the old endpoint after writing the
    new one would then delete the very row just written."""
    table = _Subscriptions({ENDPOINT: ("u1", "mine-secret")})

    assert await _renew_in(table, endpoint=ENDPOINT)
    assert table.rows == {ENDPOINT: ("u1", "chosen-auth")}


def test_a_renewal_cannot_point_the_server_at_an_arbitrary_url() -> None:
    """The new endpoint is checked like any subscription, or an unsigned-in
    caller could make the server POST wherever it liked."""
    with pytest.raises(ValueError):
        _renewal(endpoint="https://169.254.169.254/latest/meta-data")


async def test_the_test_push_is_urgent_and_short_lived(monkeypatch) -> None:
    """Someone is holding the phone waiting for it. It should wake the
    phone, and not turn up an hour later when nobody remembers asking."""

    async def subs(_conn: Any) -> list[dict[str, str]]:
        return [{"endpoint": ENDPOINT, "p256dh": "p", "auth": "a"}]

    sent: list[dict[str, Any]] = []

    async def send(_subscription: Any, **kwargs: Any) -> push.SendResult:
        sent.append(kwargs)
        return push.SendResult(delivered=True, alive=True)

    monkeypatch.setattr(notifications.queries, "list_own_push_subscriptions", subs)
    monkeypatch.setattr(notifications.push, "send", send)

    result = await notifications.send_test(PRINCIPAL)

    assert result["delivered"] == 1
    assert sent[0]["delivery"] == push.TEST
    assert sent[0]["delivery"].urgency == "high"
    # Its own kind, so the worker lets a second test buzz like the first.
    assert sent[0]["kind"] == "test"
