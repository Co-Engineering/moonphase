"""Every route asks who is calling, unless it is on a short, written-down public list.

Row-level security only protects a request that has an identity for it to apply
to. A handler that never depends on `current_principal` has no claims to push
into Postgres, and if it reaches for `service_session()` it sees every tenant.
Leaving that one parameter out is a one-line mistake no other test notices,
because every other test calls its handler with a principal already in hand.

So this walks the route table the app actually serves, built the way an
install builds it (web app included), and fails naming every route that
depends on neither `current_principal` nor, for a WebSocket,
`websocket_principal`. A route that is public on purpose goes in
PUBLIC_ROUTES, with the reason next to it where a reviewer will read it.
"""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path

import pytest
from fastapi import APIRouter, Depends, FastAPI
from fastapi.dependencies.models import Dependant
from fastapi.testclient import TestClient
from starlette.routing import Mount, WebSocketRoute

from moonphase import main
from moonphase.auth import Principal, current_principal, websocket_principal

try:
    from fastapi.routing import iter_route_contexts
except ImportError:  # older FastAPI copied included routes up into app.routes itself

    def iter_route_contexts(routes: Iterable) -> Iterable:  # type: ignore[no-redef]
        return routes


# websocket_principal redeems a single-use ticket minted by an authenticated
# HTTP request, so it is the WebSocket form of the same check, not a way round it.
IDENTITY_CHECKS = {current_principal, websocket_principal}

_BEFORE_SIGN_IN = "asked before anyone has signed in, so there is nobody to authenticate"
_SCHEMA = (
    "FastAPI's schema and its viewers: they describe the routes, which "
    "docs/reference/api.md publishes anyway, and return no data"
)
_WEB_APP = "the built web app, which has to load before its sign-in screen can"

PUBLIC_ROUTES: dict[str, str] = {
    "GET /api/health": "liveness for the proxy and for whoever is debugging an install",
    "GET /api/config": "how a client that only has an address finds this instance's auth",
    "GET /api/setup": f"whether to show the setup screen; {_BEFORE_SIGN_IN}",
    "GET /api/setup/methods": (
        f"which sign-in buttons to draw; {_BEFORE_SIGN_IN}. It also hands anyone the "
        "admin form's SMTP host, user and sender, OAuth client IDs and setup problems, "
        "which should move behind an admin route once the desktop app's bundled admin "
        "screen reads from one (an older build would show them blank and save blanks)"
    ),
    "GET /api/setup/signup-allowed": "asked by Caddy for each signup, which has no account yet",
    "GET /api/setup/tls-allowed": "asked by Caddy before it obtains a certificate",
    "GET /api/profile/github/available": (
        "says only whether GitHub's device flow is configured. Nothing calls it before "
        "sign-in, so it could ask for a principal; that would be a behaviour change"
    ),
    "POST /api/notifications/renew": (
        "called by the service worker when the browser replaces a push subscription, "
        "and a worker cannot read the page's sign-in. The old endpoint with its auth "
        "secret is the proof instead: 16 random bytes only that browser and this server "
        "hold (the push service never sees them), compared in constant time, one 404 "
        "for every miss, and the renewed subscription stays with whoever owned the old"
    ),
    "GET /openapi.json": _SCHEMA,
    "GET /docs": _SCHEMA,
    "GET /docs/oauth2-redirect": _SCHEMA,
    "GET /redoc": _SCHEMA,
    "GET /manifest.webmanifest": _WEB_APP,
    "GET /sw.js": _WEB_APP,
    "MOUNT /assets": _WEB_APP,
    "GET /{path:path}": _WEB_APP,
}


Served = dict[str, list[Dependant | None]]


def _served_routes(app: FastAPI) -> Served:
    """Every route the app serves, named "METHOD /path", with its dependency trees.

    Walking `app.routes` directly saw nothing at all: FastAPI 0.141 keeps an
    included router as one nested entry instead of copying its routes up, so
    every check here passed over an empty list. `iter_route_contexts` is what
    FastAPI's own OpenAPI generation uses to see through that nesting.

    A name can be registered more than once, so each keeps every registration.
    Starlette answers with the first, and a walk that kept only the last let an
    open route hide behind an authenticated duplicate registered after it.
    """
    served: Served = {}
    for context in iter_route_contexts(app.routes):
        original = getattr(context, "original_route", context)
        # An included router's WebSocket is rebuilt with the router's prefix and
        # dependencies as `starlette_route`; an HTTP route carries both itself.
        route = getattr(context, "starlette_route", None) or context
        dependant = getattr(route, "dependant", None)
        if isinstance(original, WebSocketRoute):
            served.setdefault(f"WEBSOCKET {route.path}", []).append(dependant)
        elif isinstance(original, Mount):
            # Whatever is mounted is a whole app this walk cannot see into, so
            # it is open until someone lists it.
            served.setdefault(f"MOUNT {route.path}", []).append(None)
        else:
            # A route that names no methods answers every one of them.
            methods = set(getattr(route, "methods", None) or {"ANY"})
            # Starlette adds HEAD to a GET route on its own, as GET without the
            # body, so it is the GET's to account for. A route asking for HEAD
            # and nothing else is a handler of its own and has to be walked.
            if "GET" in methods:
                methods.discard("HEAD")
            for method in sorted(methods):
                served.setdefault(f"{method} {route.path}", []).append(dependant)
    return served


def _asks_who_is_calling(dependant: Dependant | None) -> bool:
    if dependant is None:
        return False
    return any(
        sub.call in IDENTITY_CHECKS or _asks_who_is_calling(sub)
        for sub in dependant.dependencies
    )


def _unauthenticated(served: Served) -> set[str]:
    """Names where any registration answers without asking.

    Any rather than the first: a duplicate that Starlette never reaches today
    is reached the moment the routers are included in another order.
    """
    return {
        name
        for name, dependants in served.items()
        if not all(_asks_who_is_calling(dependant) for dependant in dependants)
    }


@pytest.fixture
def served(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Served:
    """The route table of an install, built web app included.

    `_serve_web_app` adds the service worker, the manifest, the assets and the
    catch-all app shell only when `apps/web/dist` exists, which it does in
    every install and rarely in a test run. Pointing the module at a stand-in
    build keeps those routes in the walk, rather than in it only for whoever
    happened to run `vite build` first.
    """
    dist = tmp_path / "web" / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<!doctype html>")
    monkeypatch.setattr(main, "__file__", str(tmp_path / "api" / "moonphase" / "main.py"))
    return _served_routes(main.create_app())


def test_every_route_asks_who_is_calling_unless_it_is_public_on_purpose(
    served: Served,
) -> None:
    unexpected = sorted(_unauthenticated(served) - PUBLIC_ROUTES.keys())

    assert not unexpected, (
        "These routes answer without asking who is calling: "
        f"{unexpected}. Add `principal: Principal = Depends(current_principal)` "
        "(websocket_principal for a WebSocket), or, if a route really is public, "
        "add it to PUBLIC_ROUTES in this file with the reason."
    )


def test_every_route_on_the_public_list_is_still_served_and_still_public(
    served: Served,
) -> None:
    """A stale entry would quietly pre-approve whatever next takes that path."""
    stale = sorted(PUBLIC_ROUTES.keys() - _unauthenticated(served))

    assert not stale, f"Remove these from PUBLIC_ROUTES, they are gone or now checked: {stale}"


def test_the_walk_reaches_routes_inside_included_routers_and_websockets(
    served: Served,
) -> None:
    """Guards the guard: a walk that finds nothing passes every check above.

    That is not hypothetical. It is what the first version of this walk did.
    """
    deep = {
        "GET /api/servers",
        "POST /api/projects/{project_id}/sessions/keys",
        "WEBSOCKET /ws/projects/{project_id}/terminal",
        "WEBSOCKET /ws/projects/{project_id}/feed",
    }

    assert deep <= served.keys()
    assert not deep & _unauthenticated(served)


def test_a_new_open_route_is_reported_by_path_and_a_router_wide_check_counts() -> None:
    """The check notices the mistake it exists for, wherever the route lives.

    A router-wide `dependencies=[Depends(current_principal)]` is a reasonable
    way to protect a whole router, so it must count, or the first refactor to
    use it would fail this file for no reason.
    """
    things = APIRouter(prefix="/api/things")

    @things.get("/open")
    async def forgot_the_principal() -> None:
        return None

    @things.get("/closed")
    async def asked(principal: Principal = Depends(current_principal)) -> None:
        del principal

    guarded = APIRouter(prefix="/api/guarded", dependencies=[Depends(current_principal)])

    @guarded.post("/item")
    async def protected_by_its_router() -> None:
        return None

    app = FastAPI()
    app.include_router(things)
    app.include_router(guarded)

    open_routes = _unauthenticated(_served_routes(app))

    assert "GET /api/things/open" in open_routes
    assert "GET /api/things/closed" not in open_routes
    assert "POST /api/guarded/item" not in open_routes


def test_a_route_that_answers_only_head_is_walked_like_any_other() -> None:
    """HEAD is folded into GET only where there is a GET to fold it into.

    The walk used to drop HEAD everywhere, so a route registered for HEAD
    alone vanished from it while its handler still ran for anyone who asked.
    """
    app = FastAPI()

    @app.api_route("/api/probe", methods=["HEAD"])
    async def head_only() -> None:
        return None

    @app.get("/api/page")
    async def page() -> None:
        return None

    served = _served_routes(app)

    assert "HEAD /api/probe" in _unauthenticated(served)
    assert "HEAD /api/page" not in served


def test_an_open_route_cannot_hide_behind_a_checked_one_on_the_same_path() -> None:
    """Starlette serves the first registration, so the open one answers here.

    The walk used to keep only the last registration for a name, which was the
    checked one, and reported the path as safe while anyone could call it.
    """
    first = APIRouter(prefix="/api/twice")

    @first.get("/thing")
    async def forgot_the_principal() -> dict[str, int]:
        return {"secret": 1}

    second = APIRouter(prefix="/api/twice")

    @second.get("/thing")
    async def asked(principal: Principal = Depends(current_principal)) -> dict[str, int]:
        del principal
        return {"secret": 2}

    app = FastAPI()
    app.include_router(first)
    app.include_router(second)

    assert TestClient(app).get("/api/twice/thing").json() == {"secret": 1}
    assert "GET /api/twice/thing" in _unauthenticated(_served_routes(app))
