"""Serve a production Flowset build to one Tailscale identity."""

import os
import re
from ipaddress import ip_address
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from starlette.applications import Starlette
from starlette.datastructures import Headers
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles
from starlette.types import ASGIApp, Receive, Scope, Send

_READ_ROUTES = frozenset(
    {
        "/api/v1/health",
        "/api/v1/capabilities",
        "/api/v1/demo/playlists",
        "/api/v1/audio-features/providers",
        "/api/v1/local-library/audio",
        "/api/v1/local-library/catalog",
        "/api/v1/local-library/folders",
        "/api/v1/local-library/playlists",
        "/api/v1/semantic/backends",
        "/api/v1/semantic/capabilities",
        "/api/v1/library-jobs",
        "/api/v1/library-jobs/automatic",
        "/api/v1/saved-playlists",
    }
)
_POST_ROUTES = frozenset(
    {
        "/api/v1/local-library/import",
        "/api/v1/optimize",
        "/api/v1/recipes/preview",
        "/api/v1/semantic/embeddings",
        "/api/v1/semantic/neighbors",
        "/api/v1/semantic/rank",
        "/api/v1/semantic/reference-rank",
        "/api/v1/library-jobs",
        "/api/v1/library-jobs/automatic",
        "/api/v1/library-jobs/automatic/queue",
        "/api/v1/saved-playlists",
    }
)
_JOB_PATTERN = r"/api/v1/library-jobs/[\w-]+"
_SAVED_PLAYLIST_PATTERN = r"/api/v1/saved-playlists/[0-9a-f-]{36}"
_STATIC_RESPONSE_HEADERS = (
    "cache-control",
    "content-length",
    "content-type",
    "etag",
    "last-modified",
)


def _accessible_api_route(method: str, path: str) -> bool:
    if method == "GET":
        return path in _READ_ROUTES or re.fullmatch(_JOB_PATTERN, path) is not None
    if method == "POST":
        return (
            path in _POST_ROUTES or re.fullmatch(f"{_JOB_PATTERN}/(stop|resume)", path) is not None
        )
    if method in {"PATCH", "DELETE"}:
        return re.fullmatch(_SAVED_PLAYLIST_PATTERN, path) is not None
    return False


class TailnetPilot:
    def __init__(
        self, api: ASGIApp, dist: Path, *, login: str, origin: str, web_origin: str | None = None
    ) -> None:
        self.api = api
        self.login = login.casefold()
        self.origin = origin
        self.web_origin = None
        if web_origin:
            parsed = urlsplit(web_origin)
            if (
                parsed.scheme != "http"
                or parsed.hostname != "127.0.0.1"
                or parsed.port is None
                or parsed.netloc != f"127.0.0.1:{parsed.port}"
                or parsed.path not in ("", "/")
                or parsed.query
                or parsed.fragment
            ):
                raise ValueError("The optional web server must have a loopback HTTP origin.")
            self.web_origin = httpx.URL(web_origin)

        async def index(request: Request) -> FileResponse:
            return FileResponse(
                dist / "index.html",
                headers={"Cache-Control": "no-cache", "X-Frame-Options": "DENY"},
            )

        async def icon(request: Request) -> FileResponse:
            return FileResponse(dist / "flowset-icon.png")

        self.web = Starlette(
            routes=[
                Route("/", index),
                Route("/flowset-icon.png", icon),
                Mount("/assets", app=StaticFiles(directory=dist / "assets")),
            ]
        )

    async def _orb_web_response(self, request: Request) -> Response | None:
        path = request.url.path
        if self.web_origin is None or request.method not in ("GET", "HEAD"):
            return None
        if path not in ("/", "/flowset-icon.png") and not path.startswith("/assets/"):
            return None
        request_headers = {"accept-encoding": "identity"}
        for name in ("if-modified-since", "if-none-match"):
            if name in request.headers:
                request_headers[name] = request.headers[name]
        try:
            async with httpx.AsyncClient(timeout=0.75, trust_env=False) as client:
                upstream = await client.request(
                    request.method, self.web_origin.copy_with(path=path), headers=request_headers
                )
        except httpx.RequestError:
            return None
        if upstream.status_code not in (200, 304) or "content-encoding" in upstream.headers:
            return None
        response_headers = {
            name: upstream.headers[name]
            for name in _STATIC_RESPONSE_HEADERS
            if name in upstream.headers
        }
        response_headers.update({"X-Flowset-Web": "orbstack", "X-Frame-Options": "DENY"})
        return Response(
            upstream.content, status_code=upstream.status_code, headers=response_headers
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "lifespan":
            await self.api(scope, receive, send)
            return
        if scope["type"] != "http":
            await send({"type": "websocket.close", "code": 1008})
            return

        headers = Headers(scope=scope)
        client = scope.get("client")
        logins = headers.getlist("tailscale-user-login")
        local_connection = client is not None and ip_address(client[0]).is_loopback
        if not local_connection or len(logins) != 1 or logins[0].casefold() != self.login:
            response = JSONResponse(
                {"detail": "Flowset requires the configured tailnet account."}, 403
            )
            await response(scope, receive, send)
            return

        method, path = scope["method"], scope["path"]
        if path.startswith("/api/"):
            trusted_origin = headers.getlist("origin") == [self.origin]
            if headers.get("sec-fetch-site") in {"cross-site", "same-site"} or (
                method in {"POST", "PATCH", "DELETE"} and not trusted_origin
            ):
                response = JSONResponse({"detail": "Flowset requires a same-origin request."}, 403)
                await response(scope, receive, send)
                return
            if not _accessible_api_route(method, path):
                response = JSONResponse(
                    {"detail": "This route is unavailable in the tailnet pilot."}, 404
                )
                await response(scope, receive, send)
                return
            await self.api(scope, receive, send)
        else:
            response = await self._orb_web_response(Request(scope))
            if response is None:
                await self.web(scope, receive, send)
            else:
                await response(scope, receive, send)


def create_app() -> TailnetPilot:
    """Run Uvicorn on 127.0.0.1 with proxy-header processing disabled."""
    login = os.environ["FLOWSET_TAILNET_LOGIN"].strip()
    origin = os.environ["FLOWSET_TAILNET_ORIGIN"].rstrip("/")
    parsed = urlsplit(origin)
    if (
        not login
        or parsed.scheme != "https"
        or not parsed.hostname
        or not parsed.hostname.endswith(".ts.net")
        or parsed.path
        or parsed.query
        or parsed.fragment
        or parsed.username is not None
    ):
        raise ValueError("Configure one tailnet login and the HTTPS .ts.net origin for Flowset.")

    root = Path(os.environ["FLOWSET_TAILNET_LIBRARY"]).resolve(strict=True)
    data = Path(os.environ["FLOWSET_TAILNET_DATA"]).resolve()
    if not root.is_dir():
        raise ValueError("The tailnet pilot library must be a directory.")
    data.mkdir(parents=True, exist_ok=True)
    default_dist = Path(__file__).resolve().parents[4] / "apps" / "web" / "dist"
    dist = Path(os.environ.get("FLOWSET_TAILNET_WEB_DIST", str(default_dist))).resolve()
    if not (dist / "index.html").is_file():
        raise ValueError("Run make build before starting the Flowset tailnet pilot.")
    os.environ.update(
        {
            "APP_ORIGIN": origin,
            "ESSENTIA_AUDIO_ROOT": str(root),
            "SEMANTIC_AUDIO_ROOT": str(root),
            "SEMANTIC_CACHE_PATH": os.environ.get(
                "FLOWSET_TAILNET_SEMANTIC_CACHE", str(data / "semantic.sqlite3")
            ),
            "FLOWSET_JOBS_PATH": str(data / "jobs.sqlite3"),
            "FLOWSET_SAVED_PLAYLISTS_DB": str(data / "saved-playlists.sqlite3"),
            "SPOTIFY_CLIENT_ID": "",
        }
    )
    from playlist_optimizer.main import app

    return TailnetPilot(
        app,
        dist,
        login=login,
        origin=origin,
        web_origin=os.environ.get("FLOWSET_TAILNET_WEB_ORIGIN"),
    )
