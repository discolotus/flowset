import json
import threading
import time
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from playlist_optimizer import library_jobs
from playlist_optimizer.api.router import router
from playlist_optimizer.config import Settings, get_settings
from playlist_optimizer.library_jobs import FULL_ANALYSIS_BACKENDS, JobInput, JobStore
from playlist_optimizer.local_library import LocalTrackMetadata
from playlist_optimizer.models import AudioFeatures
from playlist_optimizer.semantic_embedding_cache import semantic_library_id


def payload(count=12):
    return dict(
        name="Test job",
        backend="local-clap",
        labels=["bass"],
        tracks=[{"id": str(i)} for i in range(count)],
        audio_paths={str(i): str(i) for i in range(count)},
    )


def identity(job):
    return "root", {key: [1, 2] for key in job["audio_paths"]}


def wait(store, key, status):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        value = store.get(key)
        if value["status"] in status:
            return value
        time.sleep(0.01)
    raise AssertionError(store.get(key))


def test_batches_are_bounded_and_summaries_omit_snapshots(tmp_path):
    batches = []

    def run(job, ids):
        batches.append(ids)
        return {key: {"status": "complete", "scores": []} for key in ids}

    store = JobStore(tmp_path / "jobs.db", run, identity, lambda _: "v1")
    try:
        job = store.create(payload())
        result = wait(store, job["id"], {"complete"})
        assert [len(batch) for batch in batches] == [5, 5, 2]
        assert len(result["results"]) == 12
        assert "tracks" not in store.list()[0]
        assert "results" not in store.list()[0]
    finally:
        store.executor.shutdown()


def test_stop_and_resume_keeps_completed_batches(tmp_path):
    entered, release = threading.Event(), threading.Event()
    batches = []

    def run(job, ids):
        batches.append(ids)
        entered.set()
        assert release.wait(3)
        return {key: {"status": "complete"} for key in ids}

    store = JobStore(tmp_path / "jobs.db", run, identity, lambda _: "v1")
    try:
        key = store.create(payload())["id"]
        assert entered.wait(3)
        store.control(key, "stop")
        release.set()
        assert wait(store, key, {"cancelled"})["completed"] == 5
        store.control(key, "resume")
        assert wait(store, key, {"complete"})["completed"] == 12
        assert [i for batch in batches for i in batch] == [str(i) for i in range(12)]
    finally:
        release.set()
        store.executor.shutdown()


def test_restart_and_changed_source_block_resume(tmp_path):
    path = tmp_path / "jobs.db"
    store = JobStore(path, validator=identity, model_validator=lambda _: "v1")
    store.save(
        dict(
            payload(1),
            id="old",
            status="running",
            root_id="root",
            fingerprints={"0": [1, 2]},
            model="v1",
            results={},
            completed=0,
        )
    )
    store.executor.shutdown()
    recovered = JobStore(
        path, validator=lambda _: ("root", {"0": [1, 3]}), model_validator=lambda _: "v1"
    )
    try:
        assert recovered.get("old")["status"] == "interrupted"
        with pytest.raises(ValueError, match="Source files changed"):
            recovered.control("old", "resume")
        assert recovered.get("old")["results"] == {}
    finally:
        recovered.executor.shutdown()


def test_missing_result_is_partial_not_success(tmp_path):
    store = JobStore(tmp_path / "jobs.db", lambda job, ids: {}, identity, lambda _: "v1")
    try:
        key = store.create(payload(1))["id"]
        assert wait(store, key, {"partial"})["results"]["0"]["status"] == "failed"
    finally:
        store.executor.shutdown()


def test_import_requests_queue_only_new_file_versions_and_store_preference(tmp_path, monkeypatch):
    root = tmp_path / "music"
    folder = root / "Imported"
    folder.mkdir(parents=True)
    audio = folder / "Fictional song.wav"
    audio.write_bytes(b"one")
    settings = Settings(essentia_audio_root=root, semantic_audio_root=root)
    monkeypatch.setattr(library_jobs, "get_settings", lambda: settings)
    monkeypatch.setattr(
        "playlist_optimizer.local_library.read_local_track_metadata",
        lambda path: LocalTrackMetadata(path.stem, "Fixture", "Fixture", 1000),
    )
    db = tmp_path / "jobs.db"
    store = JobStore(
        db, lambda job, ids: {key: {"status": "complete"} for key in ids},
        library_jobs.identity, lambda _: "test-v1",
    )
    monkeypatch.setattr(library_jobs, "get_job_store", lambda: store)
    app = FastAPI()
    app.include_router(router)
    app.include_router(library_jobs.router)
    app.dependency_overrides[get_settings] = lambda: settings
    client = TestClient(app)
    route = "/api/v1/local-library/import"
    preference = "/api/v1/library-jobs/automatic"
    automatic = {"source_path": "Imported", "analyze_in_background": True}
    try:
        assert client.post(route, json={"source_path": "Imported"}).status_code == 200
        assert store.list() == []
        first = client.post(route, json=automatic).json()
        assert first["background_tracks_queued"] == 1, first["warnings"]
        key = first["background_job_ids"][0]
        assert wait(store, key, {"complete"})["automatic"] is True
        same = client.post(route, json=automatic).json()
        assert same["background_job_ids"] == [key]
        assert same["background_tracks_queued"] == 0
        assert client.post(preference, json={"enabled": False}).json() == {"enabled": False}
        audio.write_bytes(b"different audio content")
        disabled = client.post(route, json=automatic).json()
        assert disabled["background_job_ids"] == []
        assert len(store.list()) == 1
        queued = client.post(preference + "/queue", json={
            "root_id": semantic_library_id(root)[:24],
            "playlist": disabled["playlist"], "audio_paths": disabled["local_audio_paths"],
        }).json()
        assert queued["background_tracks_queued"] == 1
        assert queued["background_job_ids"] != [key]
        assert len(store.list()) == 2
    finally:
        store.executor.shutdown()
        store.db.close()
    reopened = JobStore(db, validator=identity, model_validator=lambda _: "test-v1")
    try:
        assert reopened.automatic_enabled() is False
    finally:
        reopened.executor.shutdown()
        reopened.db.close()


def test_recovery_restarts_automatic_jobs_without_repeating_completed_tracks(tmp_path, monkeypatch):
    path = tmp_path / "jobs.db"
    library = semantic_library_id(tmp_path)

    def fingerprint(job):
        return library, identity(job)[1]

    before = JobStore(path, validator=fingerprint, model_validator=lambda _: "test-v1")
    before.save(dict(
        payload(2), id="recovered", automatic=True, backend="full", labels=[],
        status="running", root_id=library, total=2, model="test-v1",
        fingerprints={"0": [1, 2], "1": [1, 2]},
        results={"0": {"status": "complete"}}, completed=1,
    ))
    before.executor.shutdown()
    before.db.close()
    calls = []

    def measure(job, ids):
        calls.extend(ids)
        return {key: {"status": "complete"} for key in ids}

    recovered = JobStore(path, measure, fingerprint, lambda _: "test-v1")
    monkeypatch.setenv("FLOWSET_JOBS_PATH", str(path))
    monkeypatch.setattr(library_jobs, "get_job_store", lambda: recovered)
    try:
        assert recovered.get("recovered")["status"] == "interrupted"
        other = tmp_path / "other"
        other.mkdir()
        library_jobs.resume_automatic_jobs(other)
        assert recovered.get("recovered")["status"] == "interrupted"
        library_jobs.resume_automatic_jobs(tmp_path)
        assert wait(recovered, "recovered", {"complete"})["completed"] == 2
        assert calls == ["1"]
    finally:
        recovered.executor.shutdown()
        recovered.db.close()


def test_full_analysis_accepts_audio_without_a_prompt_and_retries_only_missing_checks(
    tmp_path,
    monkeypatch,
):
    source = tmp_path / "audio.wav"
    source.touch()
    track = dict(id="one", name="Test song", artist="Test", album="Test", duration_ms=1000)
    request = JobInput(
        name="Full analysis", backend="full", tracks=[track], audio_paths={"one": source.name}
    )
    assert request.labels == [] and request.reference_id is None
    measured = request.tracks[0].model_copy(update={"audio_features": AudioFeatures(tempo=130)})
    monkeypatch.setattr(
        library_jobs, "get_settings", lambda: SimpleNamespace(semantic_audio_root=tmp_path)
    )
    monkeypatch.setattr(library_jobs, "_resolve_semantic_paths", lambda *_: [source])
    monkeypatch.setattr(
        library_jobs, "measure_full_analysis_track", lambda *_: (measured, "complete")
    )
    monkeypatch.setattr(library_jobs, "full_analysis_embedding_cache", lambda: object())
    monkeypatch.setattr(
        library_jobs,
        "get_semantic_registry",
        lambda: SimpleNamespace(get=lambda name: SimpleNamespace(capabilities=lambda: name)),
    )
    attempts = []

    def extract(_, _root, name, *_args):
        attempts.append(name)
        if name == "local-clap" and attempts.count(name) == 1:
            raise RuntimeError("decode failed")

    monkeypatch.setattr(library_jobs, "_cached_backend_embeddings", extract)
    revisions = json.dumps(dict.fromkeys(FULL_ANALYSIS_BACKENDS, "test-v1"))
    store = JobStore(tmp_path / "jobs.db", validator=identity, model_validator=lambda _: revisions)
    try:
        key = store.create(request.model_dump(mode="json"))["id"]
        result = wait(store, key, {"partial"})["results"]["one"]
        assert result["track"]["audio_features"]["tempo"] == 130
        assert result["checks"]["local-clap"] == "failed"
        assert result["checks"]["local-mert"] == "complete"
        assert "scores" not in result
        store.control(key, "resume")
        assert wait(store, key, {"complete"})["results"]["one"]["checks"] == dict.fromkeys(
            FULL_ANALYSIS_BACKENDS, "complete"
        )
        assert attempts == ["local-mert", "local-muq-mulan", "local-clap", "local-clap"]
    finally:
        store.executor.shutdown()
