from pathlib import Path

import httpx
from fastapi.testclient import TestClient
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route

from playlist_optimizer.tailnet_pilot import TailnetPilot

_ORIGIN = "https://flowset.example.ts.net:8443"
_OWNER_HEADER = {"Tailscale-User-Login": "owner@example.test"}


def pilot_client(tmp_path: Path, *, web_origin: str | None = None) -> TestClient:
    async def api(request):
        return JSONResponse({"path": request.url.path})

    (tmp_path / "assets").mkdir()
    (tmp_path / "index.html").write_text("<title>Flowset</title>")
    api_app = Starlette(
        routes=[Route("/{path:path}", api, methods=["GET", "POST", "PATCH", "DELETE"])]
    )
    pilot = TailnetPilot(
        api_app, tmp_path, login="owner@example.test", origin=_ORIGIN, web_origin=web_origin
    )
    return TestClient(pilot, client=("127.0.0.1", 12345))


def test_only_the_owner_via_a_local_proxy_can_access_flowset(tmp_path):
    client = pilot_client(tmp_path)
    assert client.get("/").status_code == 403
    assert (
        client.get("/", headers={"Tailscale-User-Login": "guest@example.test"}).status_code == 403
    )
    assert client.get("/", headers=list(_OWNER_HEADER.items()) * 2).status_code == 403
    assert client.get("/", headers=_OWNER_HEADER).status_code == 200
    link = client.get("/", headers={**_OWNER_HEADER, "Sec-Fetch-Site": "cross-site"})
    assert link.status_code == 200 and link.headers["x-frame-options"] == "DENY"
    assert client.get("/api/v1/health", headers=_OWNER_HEADER).status_code == 200
    remote_client = TestClient(client.app, client=("100.64.0.10", 12345))
    assert remote_client.get("/", headers=_OWNER_HEADER).status_code == 403


def test_analysis_requires_same_origin_and_host_controls_are_excluded(tmp_path):
    client = pilot_client(tmp_path)
    headers = {**_OWNER_HEADER, "Origin": _ORIGIN}
    endpoint = "/api/v1/semantic/embeddings"
    assert client.post(endpoint, headers=_OWNER_HEADER).status_code == 403
    assert (
        client.post(endpoint, headers={**headers, "Origin": "https://other.test"}).status_code
        == 403
    )
    assert client.post(endpoint, headers=headers).status_code == 200
    assert client.post("/api/v1/local-library/root", headers=headers).status_code == 404
    assert client.post("/api/v1/semantic/cache/prune", headers=headers).status_code == 404
    assert client.post("/api/v1/spotify/playlists", headers=headers).status_code == 404
    assert (
        client.get(
            "/api/v1/local-library/audio", headers={**_OWNER_HEADER, "Sec-Fetch-Site": "cross-site"}
        ).status_code
        == 403
    )


def test_saved_playlist_mutations_require_owner_and_same_origin(tmp_path):
    client = pilot_client(tmp_path)
    collection = "/api/v1/saved-playlists"
    detail = collection + "/123e4567-e89b-12d3-a456-426614174000"
    headers = {**_OWNER_HEADER, "Origin": _ORIGIN}
    assert client.get(collection, headers=_OWNER_HEADER).status_code == 200
    assert client.post(collection, headers=headers).status_code == 200
    for method in ("PATCH", "DELETE"):
        assert client.request(method, detail, headers=_OWNER_HEADER).status_code == 403
        assert client.request(method, detail, headers={"Origin": _ORIGIN}).status_code == 403
        assert client.request(method, detail, headers=headers).status_code == 200
        outside = client.request(method, "/api/v1/library-jobs/123", headers=headers)
        assert outside.status_code == 404


def test_background_analysis_controls_stay_behind_tailnet_identity_and_origin(tmp_path):
    client = pilot_client(tmp_path)
    endpoint = "/api/v1/library-jobs/automatic"
    assert client.get(endpoint, headers=_OWNER_HEADER).status_code == 200
    assert client.post(endpoint, headers=_OWNER_HEADER).status_code == 403
    assert client.post(endpoint + "/queue", headers={"Origin": _ORIGIN}).status_code == 403
    auth = {**_OWNER_HEADER, "Origin": _ORIGIN}
    assert client.post(endpoint, headers=auth).status_code == 200
    assert client.post(endpoint + "/queue", headers=auth).status_code == 200


def test_static_web_server_stays_behind_auth_and_falls_back(monkeypatch, tmp_path):
    requests: list[httpx.Request] = []
    online = True

    def mock_web(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if not online:
            raise httpx.ConnectError("Web container unavailable", request=request)
        return httpx.Response(200, text="<title>OrbStack build</title>")

    http_client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: http_client(transport=httpx.MockTransport(mock_web), **kwargs),
    )
    client = pilot_client(tmp_path, web_origin="http://127.0.0.1:8767")
    assert client.get("/").status_code == 403
    assert client.get("/api/v1/health", headers=_OWNER_HEADER).status_code == 200
    assert not requests

    page = client.get("/", headers=_OWNER_HEADER)
    assert page.headers["x-flowset-web"] == "orbstack"
    assert page.headers["x-frame-options"] == "DENY"
    assert page.text == "<title>OrbStack build</title>"
    assert requests[0].url == "http://127.0.0.1:8767/"
    assert "tailscale-user-login" not in requests[0].headers

    online = False
    fallback = client.get("/", headers=_OWNER_HEADER)
    assert fallback.status_code == 200
    assert fallback.text == "<title>Flowset</title>"
