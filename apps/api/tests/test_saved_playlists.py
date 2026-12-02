from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from playlist_optimizer.api.saved_playlists import router
from playlist_optimizer.config import Settings, get_settings
from playlist_optimizer.local_library import local_library_root_id, local_library_track_id

ENDPOINT = "/api/v1/saved-playlists"


def playlist_client(settings):
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_settings] = lambda: settings
    return TestClient(app)


def test_saved_playlists_persist_track_order_and_support_rename_and_delete(tmp_path):
    root = tmp_path / "music"
    root.mkdir()
    settings = Settings(essentia_audio_root=root, flowset_saved_playlists_db=tmp_path / "lists.db")
    tracks = []
    for path, name in (("b.mp3", "Slow Orbit"), ("a.mp3", "Soft Light")):
        (root / path).touch()
        tracks.append({"path": path, "track": {
            "id": local_library_track_id(path), "name": name, "artist": "Fixture",
            "album": "Test data", "duration_ms": 10000,
        }})
    playlist_id = str(uuid4())
    data = {
        "id": playlist_id, "root_id": local_library_root_id(root), "name": "Demo", "tracks": tracks,
    }
    client = playlist_client(settings)
    assert client.get(ENDPOINT).json() == []
    assert client.post(ENDPOINT, json=data).status_code == 201
    assert client.post(ENDPOINT, json=data).status_code == 201

    reopened = playlist_client(settings)
    (saved,) = reopened.get(ENDPOINT).json()
    assert saved["audio_available"] is True
    assert [entry["track"]["name"] for entry in saved["tracks"]] == ["Slow Orbit", "Soft Light"]
    renamed = reopened.patch(f"{ENDPOINT}/{playlist_id}", json={"name": " New name "})
    assert renamed.json()["name"] == "New name"

    settings.essentia_audio_root = tmp_path
    assert reopened.get(ENDPOINT).json()[0]["audio_available"] is False
    assert reopened.post(ENDPOINT, json=data).status_code == 409
    settings.essentia_audio_root = root
    data["tracks"][0]["path"] = "../outside.mp3"
    (tmp_path / "outside.mp3").touch()
    assert reopened.post(ENDPOINT, json=data).status_code == 422

    assert reopened.delete(f"{ENDPOINT}/{playlist_id}").status_code == 204
    assert reopened.get(ENDPOINT).json() == []
