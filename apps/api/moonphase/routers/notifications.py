"""Push notification subscriptions.

The client half of "you can walk away": a browser registers here, and the
background monitor delivers to it when an agent stops working.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException, status

from .. import push, queries
from ..auth import Principal, current_principal
from ..db import service_session, user_session
from ..schemas import PushRenewIn, PushStatusIn, PushStatusOut, PushSubscriptionIn

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/notifications", tags=["notifications"])


@router.get("", response_model=PushStatusOut)
async def push_status(
    principal: Principal = Depends(current_principal),
) -> PushStatusOut:
    """Whether this deployment can send, and the key a browser subscribes with.

    `subscribed` is always False here: push is per device, and a GET names no
    device. It used to mean "any of your devices", which is how a second
    phone was told it was already on. POST /status answers for one device.
    """
    del principal
    return PushStatusOut(
        configured=push.configured(), public_key=push.public_key() or None
    )


@router.post("/status", response_model=PushStatusOut)
async def device_status(
    payload: PushStatusIn, principal: Principal = Depends(current_principal)
) -> PushStatusOut:
    """Whether the device with this push endpoint is subscribed for the caller.

    A POST so the endpoint travels in the body. It is a long-lived address
    for this one browser, and a URL is copied into logs and histories that a
    body never reaches.
    """
    async with user_session(principal.claims) as conn:
        subscribed = await queries.has_push_subscription(conn, payload.endpoint)
    return PushStatusOut(
        configured=push.configured(),
        public_key=push.public_key() or None,
        subscribed=subscribed,
    )


@router.post("/subscribe", response_model=PushStatusOut)
async def subscribe(
    payload: PushSubscriptionIn, principal: Principal = Depends(current_principal)
) -> PushStatusOut:
    if not push.configured():
        raise HTTPException(
            status_code=409,
            detail=(
                "This deployment has no VAPID keypair, so it cannot send push "
                "notifications. Run scripts/gen_vapid.py and set the keys."
            ),
        )
    async with user_session(principal.claims) as conn:
        await queries.upsert_push_subscription(
            conn,
            user_id=principal.user_id,
            endpoint=payload.endpoint,
            p256dh=payload.p256dh,
            auth=payload.auth,
            user_agent=payload.user_agent,
        )
    return PushStatusOut(
        configured=True, public_key=push.public_key() or None, subscribed=True
    )


@router.post("/unsubscribe", status_code=status.HTTP_204_NO_CONTENT)
async def unsubscribe(
    payload: PushSubscriptionIn, principal: Principal = Depends(current_principal)
) -> None:
    async with user_session(principal.claims) as conn:
        await queries.delete_push_subscription(conn, payload.endpoint)


@router.post("/renew", status_code=status.HTTP_204_NO_CONTENT)
async def renew(payload: PushRenewIn) -> None:
    """Swap in the subscription a browser replaced on its own.

    Browsers rotate or expire a subscription when they choose to and tell only
    the service worker (`pushsubscriptionchange`). Until the server learns
    the new endpoint, every push goes to the old one and is lost, and the
    person may not open the app for days to fix it.

    No bearer token, because a service worker has none: the sign-in lives in
    the page's storage, which a worker cannot read. Knowing the old endpoint
    together with its auth secret is the proof instead (see PushRenewIn), and
    the renewed subscription stays with whoever owned the old one.
    """
    async with service_session() as conn:
        renewed = await queries.renew_push_subscription_privileged(
            conn,
            old_endpoint=payload.old_endpoint,
            old_auth=payload.old_auth,
            endpoint=payload.endpoint,
            p256dh=payload.p256dh,
            auth=payload.auth,
            user_agent=payload.user_agent,
        )
    if not renewed:
        # One answer for an unknown endpoint and for a wrong secret alike:
        # which of the two it was is nothing a caller needs to learn.
        raise HTTPException(status_code=404, detail="No such subscription.")


@router.post("/test", status_code=status.HTTP_202_ACCEPTED)
async def send_test(
    principal: Principal = Depends(current_principal),
) -> dict[str, object]:
    """Send a notification to this user's devices.

    Worth having: push depends on service worker registration, browser
    permission and a reachable endpoint, and a silent failure in any of them
    is otherwise only discovered when a real notification does not arrive —
    which is exactly the failure mode this has to not itself have. A push
    the service rejected (a bad VAPID key, a timeout reaching it) used to
    still count as "delivered" here, so this button could say everything
    was fine while nothing arrived. `delivered` now only counts a push the
    service actually accepted; anything else is named in `errors`.
    """
    if not push.configured():
        raise HTTPException(status_code=409, detail="Push is not configured.")

    async with user_session(principal.claims) as conn:
        subs = await queries.list_own_push_subscriptions(conn)

    delivered = 0
    errors: list[str] = []
    for sub in subs:
        result = await push.send(
            push.Subscription(
                endpoint=sub["endpoint"], p256dh=sub["p256dh"], auth=sub["auth"]
            ),
            title="Moonphase",
            body="Notifications are working. You can close the app now.",
            tag="moonphase-test",
            # Its own kind, so a second test still buzzes (see sw.js): it is
            # checking exactly that a notification is noticed.
            kind="test",
            delivery=push.TEST,
        )
        if result.delivered:
            delivered += 1
        elif result.error:
            errors.append(result.error)
    return {"delivered": delivered, "subscriptions": len(subs), "errors": errors}
