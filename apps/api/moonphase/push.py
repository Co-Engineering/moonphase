"""Web push notifications.

The one message worth interrupting someone for: the agent stopped needing to be
left alone. Everything else can wait until they open the app.

Web Push rather than a native mobile app because the client is already a web
page, and VAPID needs no third-party service — a self-hosted deployment sends
directly to the browser vendor's endpoint with its own keypair.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import time
from dataclasses import dataclass
from datetime import datetime
from typing import Literal
from urllib.parse import urlsplit

from cryptography.hazmat.primitives import serialization
from py_vapid import Vapid01
from pywebpush import WebPushException, webpush

from .config import get_settings

log = logging.getLogger(__name__)

# A browser only ever hands out an endpoint on one of its vendor's own push
# services — never an arbitrary URL of the page's choosing. `endpoint` still
# arrives here as a string a caller wrote by hand, and `send()` below is a
# server-side POST to whatever it says: an unchecked value turns this into an
# SSRF primitive any signed-in user can point at the internal network, cloud
# metadata endpoints, or anything else this container can reach.
#
# A domain allowlist beats a private-IP blocklist here: this is a closed set
# (every push service in real use), and unlike a blocklist it is not a race
# against redirects, decimal/octal IP encodings, or DNS rebinding — there is
# no "safe" IP address to rebind an allowed hostname's own DNS to.
ALLOWED_PUSH_ENDPOINT_SUFFIXES = (
    "fcm.googleapis.com",  # Chrome, Edge, Opera, Firefox on Android
    "updates.push.services.mozilla.com",  # Firefox desktop
    "web.push.apple.com",  # Safari
    "notify.windows.com",  # legacy Edge / WNS
)


class InvalidPushEndpoint(ValueError):
    """`endpoint` is not a real push service, or not shaped like a URL at all."""


def validate_endpoint(endpoint: str) -> None:
    """Raise unless `endpoint` is a plausible browser push-service URL.

    Called both when a subscription is stored and again immediately before
    `send()` posts to it, so a row that reached the table some other way
    (a direct DB write, an older client) cannot use this as a delivery path.
    """
    parsed = urlsplit(endpoint)
    host = parsed.hostname
    if parsed.scheme != "https" or not host:
        raise InvalidPushEndpoint("Push endpoint must be an https:// URL.")
    if not any(
        host == suffix or host.endswith(f".{suffix}")
        for suffix in ALLOWED_PUSH_ENDPOINT_SUFFIXES
    ):
        raise InvalidPushEndpoint(
            f"{host!r} is not a recognized push service endpoint."
        )


@dataclass
class Subscription:
    endpoint: str
    p256dh: str
    auth: str

    def to_info(self) -> dict[str, object]:
        return {
            "endpoint": self.endpoint,
            "keys": {"p256dh": self.p256dh, "auth": self.auth},
        }


class PushNotConfigured(RuntimeError):
    """No VAPID keypair, so pushes cannot be signed."""


@dataclass(frozen=True)
class Delivery:
    """How hard the push service should try, and for how long.

    Without these, pywebpush sends `TTL: 0`, which tells the push service to
    deliver now or never: a phone that is asleep, in a tunnel or saving
    battery at that moment simply never hears that an agent needed it. `ttl`
    is how many seconds the service keeps the message for a device it cannot
    reach yet, and `urgency` is whether it may wake a device that is saving
    battery to deliver it (RFC 8030, section 5.3).
    """

    urgency: Literal["very-low", "low", "normal", "high"]
    ttl: int


# A question blocks the agent until someone answers, so it is worth waking the
# phone for, and still worth showing hours later: the session is most likely
# still sitting there. Four hours covers a commute or a meeting without a
# question from yesterday turning up the next morning.
AWAITING_INPUT = Delivery(urgency="high", ttl=4 * 3600)

# "Finished" is news only while it is fresh. A quarter of an hour later the
# person has either looked already or will see it when they next open the
# app, and a late one buzzing is just noise.
FINISHED = Delivery(urgency="normal", ttl=15 * 60)

# Someone pressed "Send a test" and is watching the phone. Waking it is the
# point; a test arriving an hour later would only confuse.
TEST = Delivery(urgency="high", ttl=5 * 60)

# A budget warning stays true until its window resets, but is never held
# longer than this, so a weekly one cannot sit in a push service for days.
BUDGET_TTL_CAP = 12 * 3600


def delivery_for(kind: str | None) -> Delivery:
    """The delivery a session notification of this kind deserves."""
    return AWAITING_INPUT if kind == "awaiting_input" else FINISHED


def delivery_until(resets_at: datetime | None, now: datetime) -> Delivery:
    """A budget warning, kept until the window it is about resets.

    Not urgent, since nothing stops until the limit is actually reached, and
    capped (see BUDGET_TTL_CAP). An unknown reset time gets the cap. A reset
    already past gets a minute rather than nothing, because the push service
    reads 0 as "now or never", which is the very thing this module avoids.
    """
    if resets_at is None:
        return Delivery(urgency="normal", ttl=BUDGET_TTL_CAP)
    remaining = int((resets_at - now).total_seconds())
    return Delivery(urgency="normal", ttl=max(60, min(remaining, BUDGET_TTL_CAP)))


def topic_for(key: str) -> str:
    """A push `Topic` for `key`: 32 URL-safe characters, as RFC 8030 requires.

    A push service holding an undelivered message replaces it with a newer
    one of the same topic, so a phone that comes back online gets a session's
    latest state once instead of every state it missed.

    Hashed rather than the session id itself: the payload is encrypted end to
    end, but headers are read by the browser vendor's push service, which has
    no reason to learn which session is which. URL-safe base64 is exactly the
    alphabet the header allows.
    """
    digest = hashlib.sha256(f"moonphase:{key}".encode()).digest()
    return base64.urlsafe_b64encode(digest).decode().rstrip("=")[:32]


@dataclass
class SendResult:
    """What actually happened, not just whether to keep the subscription.

    `delivered` is the only field a human waiting on "Send a test" should be
    told about. `alive` is what the monitor's silent background sends care
    about: a subscription the push service has confirmed is gone (404/410)
    should be pruned; one that merely failed this time (a timeout, a bad
    VAPID key, a payload the service rejected) should not be — that is a
    reason to say so, not a reason to forget the device.
    """

    delivered: bool
    alive: bool
    error: str | None = None


def configured() -> bool:
    settings = get_settings()
    return bool(
        settings.moonphase_vapid_public_key and settings.moonphase_vapid_private_key
    )


def public_key() -> str:
    """The application server key a browser needs to subscribe."""
    return get_settings().moonphase_vapid_public_key


def generate_keypair() -> tuple[str, str]:
    """A VAPID keypair as (applicationServerKey, private PEM).

    The public half must be the raw uncompressed EC point, base64url without
    padding — that is the only form `pushManager.subscribe` accepts. py_vapid
    exposes PEM, so derive the point directly.
    """
    vapid = Vapid01()
    vapid.generate_keys()

    raw = vapid.public_key.public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    public = base64.urlsafe_b64encode(raw).decode().rstrip("=")
    private = vapid.private_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode().strip()
    return public, private


async def send(
    subscription: Subscription,
    *,
    title: str,
    body: str,
    url: str | None = None,
    tag: str | None = None,
    kind: str | None = None,
    session: str | None = None,
    topic: str | None = None,
    delivery: Delivery | None = None,
) -> SendResult:
    """Deliver one notification.

    `delivery` defaults to what a session notification of `kind` deserves
    (see `delivery_for`). `session` is the session's id, carried in the
    payload so an open app can close the notification once that session has
    moved on.

    Never raises for a delivery failure — a push must never break a caller
    that is, say, notifying twenty subscriptions in a loop — but it also
    never claims success it cannot back up. `alive=False` (the push service
    itself confirmed the subscription is gone) is the only case a caller
    should prune on; every other failure is `delivered=False` with `error`
    set to why, and the subscription is left alone since the same device
    may well work again next time.
    """
    settings = get_settings()
    if not configured():
        raise PushNotConfigured(
            "MOONPHASE_VAPID_PUBLIC_KEY and MOONPHASE_VAPID_PRIVATE_KEY are not set."
        )
    try:
        validate_endpoint(subscription.endpoint)
    except InvalidPushEndpoint as exc:
        # Should not be reachable — subscribe() already validates — but a row
        # from before this check existed, or written some other way, must be
        # pruned rather than used to make a request on the caller's behalf.
        # A real SendResult, not a bare bool: every caller reads .alive/
        # .delivered/.error off whatever this returns, and alive=False is
        # exactly what tells them to prune it.
        log.warning("refusing to deliver to a bad push endpoint: %s", exc)
        return SendResult(delivered=False, alive=False, error=str(exc))

    delivery = delivery or delivery_for(kind)
    headers = {"Urgency": delivery.urgency}
    if topic:
        headers["Topic"] = topic

    payload = json.dumps(
        {
            "title": title,
            "body": body,
            "url": url,
            "tag": tag or "moonphase",
            # Lets the worker treat a question differently from an
            # announcement: one needs answering and should stay on screen
            # until it is, the other can fade.
            "kind": kind,
            "session": session,
            # Milliseconds, like a JavaScript Date. A push held for a phone
            # that was offline can arrive hours late, and the worker says so
            # ("was waiting 3h ago") rather than presenting it as news.
            "sent_at": int(time.time() * 1000),
        }
    )

    def _send() -> None:
        # Not the raw PEM string: pywebpush only treats `vapid_private_key` as
        # PEM when it is already a `Vapid01` instance. A plain string that
        # isn't a file path goes through `Vapid.from_string()` instead, which
        # expects a bare base64/DER key with no PEM armor — handed a real PEM
        # block, it fails deep inside `cryptography` with an opaque "ASN.1
        # parsing error: invalid length", for every key, valid or not.
        # Parsing it ourselves and passing the object sidesteps that branch
        # entirely.
        vapid = Vapid01.from_pem(settings.moonphase_vapid_private_key.encode())
        webpush(
            subscription_info=subscription.to_info(),
            data=payload,
            vapid_private_key=vapid,
            vapid_claims={"sub": settings.moonphase_vapid_subject},
            timeout=15,
            ttl=delivery.ttl,
            headers=headers,
        )

    try:
        # pywebpush is synchronous; keep it off the event loop, which is also
        # serving live terminals.
        await asyncio.to_thread(_send)
        return SendResult(delivered=True, alive=True)
    except WebPushException as exc:
        status = getattr(exc.response, "status_code", None)
        if status in (404, 410):
            log.info("push subscription gone (%s), will prune", status)
            return SendResult(delivered=False, alive=False, error=f"subscription gone ({status})")
        detail = _response_detail(exc)
        log.warning("push failed (%s): %s", status, detail)
        return SendResult(
            delivered=False, alive=True, error=f"push service answered {status}: {detail}"
        )
    except Exception as exc:  # noqa: BLE001 — a push must never break a caller
        log.warning("push error: %s", exc)
        return SendResult(delivered=False, alive=True, error=str(exc))


def _response_detail(exc: WebPushException) -> str:
    """Whatever the push service said about why, not just its status code.

    A VAPID key mismatch, an expired subscription the service has not yet
    fully forgotten, a payload it refused — the status code alone reads the
    same ("push failed (400)") for all of them, and that is not enough to
    act on. The body usually says which.
    """
    response = getattr(exc, "response", None)
    if response is None:
        return str(exc)
    try:
        text = response.text
    except Exception:  # noqa: BLE001 — best-effort diagnostics only
        text = None
    return (text or str(exc))[:300]
