"""Durable, single-worker local analysis jobs, independent of browser navigation."""

import json
import logging
import os
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from functools import lru_cache
from hashlib import sha256
from importlib.metadata import version
from pathlib import Path
from threading import RLock
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, model_validator

from playlist_optimizer.api.router import (
    _cached_backend_embeddings,
    _require_loopback,
    _resolve_semantic_paths,
    rank_semantic_audio,
    rank_semantic_reference,
)
from playlist_optimizer.config import Settings, get_settings
from playlist_optimizer.inference_gate import inference_slot
from playlist_optimizer.library_measurements import (
    open_library_analysis,
    overlay_library_measurements,
    save_library_measurements,
)
from playlist_optimizer.local_library import local_library_root_id, local_library_track_id
from playlist_optimizer.models import (
    AudioFeatureResolutionRequest,
    InputPlaylist,
    SemanticRankRequest,
    SemanticReferenceRankRequest,
    Track,
)
from playlist_optimizer.providers import get_audio_feature_provider_registry
from playlist_optimizer.semantic import get_semantic_backend, get_semantic_registry
from playlist_optimizer.semantic_embedding_cache import (
    EmbeddingInferenceCache,
    get_semantic_embedding_cache,
    semantic_library_id,
)

FULL_ANALYSIS_BACKENDS = ("essentia", "local-mert", "local-muq-mulan", "local-clap")
logger = logging.getLogger(__name__)


class JobInput(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    backend: Literal["full", "local-clap", "local-muq-mulan", "local-mert", "essentia"]
    tracks: list[Track] = Field(min_length=1, max_length=5000)
    audio_paths: dict[str, str]
    labels: list[str] = Field(default_factory=list, max_length=20)
    reference_id: str | None = None

    @model_validator(mode="after")
    def validate_input(self):
        ids = [t.id for t in self.tracks]
        if len(set(ids)) != len(ids) or set(ids) != set(self.audio_paths):
            raise ValueError("Every selected track needs a unique ID and local audio path.")
        if self.backend == "full" and (self.labels or self.reference_id is not None):
            raise ValueError("Full analysis uses only the selected audio files.")
        if self.backend == "local-mert" and self.reference_id not in self.audio_paths:
            raise ValueError("Select a reference from the job tracks.")
        if self.backend in ("local-clap", "local-muq-mulan"):
            SemanticRankRequest(
                backend_id=self.backend,
                labels=self.labels,
                audio_paths={ids[0]: self.audio_paths[ids[0]]},
            )
        return self


def identity(payload):
    settings = get_settings()
    paths = _resolve_semantic_paths(payload["audio_paths"], settings)
    root = settings.semantic_audio_root or settings.clap_audio_root or settings.essentia_audio_root
    stats = {}
    for key, path in zip(payload["audio_paths"], paths, strict=True):
        stat = path.stat()
        stats[key] = [stat.st_size, stat.st_mtime_ns]
    return semantic_library_id(root.resolve()), stats


def model_identity(backend):
    if backend == "full":
        return json.dumps({item: available_model_identity(item) for item in FULL_ANALYSIS_BACKENDS})
    if backend == "essentia":
        settings = get_settings()
        model_dir = settings.essentia_model_dir
        assets = (
            []
            if model_dir is None
            else [
                (p.name, p.stat().st_size, p.stat().st_mtime_ns)
                for p in sorted(model_dir.iterdir())
                if p.is_file()
            ]
        )
        try:
            runtime = version("essentia-tensorflow")
        except Exception:
            runtime = "unavailable"
        return "essentia-" + runtime + "-" + sha256(json.dumps(assets).encode()).hexdigest()[:16]
    model = get_semantic_registry().get(backend)
    if model is None or not model.capabilities().available:
        raise HTTPException(
            422, "This model is not available. Check model setup in Learn / model tools."
        )
    caps = model.capabilities()
    representation = caps.default_representation
    return caps.model + ("|" + representation.model_dump_json() if representation else "")


def available_model_identity(backend: str) -> str | None:
    try:
        return model_identity(backend)
    except (HTTPException, OSError):
        return None


@lru_cache
def full_analysis_embedding_cache() -> EmbeddingInferenceCache:
    cache = get_semantic_embedding_cache()
    return EmbeddingInferenceCache(cache.capacity, cache.persistent, require_persistence=True)


def measure_full_analysis_track(job, track_id, path, revision):
    settings = get_settings()
    relative = job["audio_paths"][track_id]
    # Clear snapshot features before looking up measurements for the current audio and model.
    track = next(Track.model_validate(row) for row in job["tracks"] if row["id"] == track_id)
    track.audio_features = None
    track.audio_feature_provenance = None
    database = settings.flowset_library_analysis_db
    if database is not None:
        with closing(open_library_analysis(database)) as db:
            track = overlay_library_measurements(
                db, job["root_id"], path, relative, track, revision=revision
            )
        if track.audio_features is not None:
            return track, "complete"
    result = get_audio_feature_provider_registry().resolve(
        AudioFeatureResolutionRequest(
            provider="essentia",
            tracks=[track],
            local_audio_paths={track_id: relative},
        )
    )
    measured = result.tracks[0]
    features = measured.audio_features
    if features is None or measured.audio_feature_provenance is None:
        return None, "unavailable" if result.status == "unavailable" else "failed"
    mood_fields = ("arousal", "valence", "aggressiveness", "party", "relaxed")
    status = (
        "complete"
        if all(getattr(features, field) is not None for field in mood_fields)
        else "partial"
    )
    stat = path.stat()
    if [stat.st_size, stat.st_mtime_ns] != job["fingerprints"][track_id]:
        raise ValueError("Audio changed during analysis.")
    if database is not None:
        with closing(open_library_analysis(database)) as db:
            save_library_measurements(
                db,
                job["root_id"],
                relative,
                revision,
                job["fingerprints"][track_id],
                status,
                measured,
            )
    return measured, status


def run_full_analysis_track(job, track_id):
    settings = get_settings()
    paths = {track_id: job["audio_paths"][track_id]}
    (path,) = _resolve_semantic_paths(paths, settings)
    root = settings.semantic_audio_root or settings.clap_audio_root or settings.essentia_audio_root
    assert root is not None
    revisions = json.loads(job["model"])
    previous = job["results"].get(track_id, {})
    checks = dict(previous.get("checks", {}))
    measured = previous.get("track")
    for backend_id, revision in revisions.items():
        if checks.get(backend_id) == "complete":
            continue
        if revision is None:
            checks[backend_id] = "unavailable"
            continue
        try:
            if backend_id == "essentia":
                track, status = measure_full_analysis_track(job, track_id, path, revision)
                checks[backend_id] = status
                if track is not None:
                    measured = track.model_dump(mode="json")
            else:
                backend = get_semantic_registry().get(backend_id)
                assert backend is not None
                _cached_backend_embeddings(
                    [path],
                    root.resolve(),
                    backend.capabilities(),
                    backend,
                    full_analysis_embedding_cache(),
                    settings,
                )
                checks[backend_id] = "complete"
        except (OSError, RuntimeError, TypeError, ValueError, sqlite3.Error):
            checks[backend_id] = "failed"
    status = "complete" if all(value == "complete" for value in checks.values()) else "partial"
    return {"status": status, "checks": checks, "track": measured}


def run_batch(job, ids):
    if job["backend"] == "full":
        return {key: run_full_analysis_track(job, key) for key in ids}
    paths = {key: job["audio_paths"][key] for key in ids}
    request = Request({"type": "http", "client": ("127.0.0.1", 0), "headers": []})
    settings = get_settings()
    if job["backend"] == "essentia":
        tracks = [Track.model_validate(t) for t in job["tracks"] if t["id"] in ids]
        response = get_audio_feature_provider_registry().resolve(
            AudioFeatureResolutionRequest(
                provider="essentia",
                tracks=tracks,
                local_audio_paths=paths,
            )
        )
        return {
            t.id: {
                "status": "complete"
                if t.id not in response.unavailable_track_ids and t.audio_features is not None
                else "failed",
                "track": t.model_dump(mode="json"),
            }
            for t in response.tracks
        }
    registry, cache = get_semantic_registry(), get_semantic_embedding_cache()
    if job["backend"] == "local-mert":
        paths[job["reference_id"]] = job["audio_paths"][job["reference_id"]]
        response = rank_semantic_reference(
            SemanticReferenceRankRequest(
                backend_id=job["backend"],
                reference_track_id=job["reference_id"],
                audio_paths=paths,
            ),
            request,
            settings,
            registry,
            cache,
        )
    else:
        response = rank_semantic_audio(
            SemanticRankRequest(
                backend_id=job["backend"],
                labels=job["labels"],
                audio_paths=paths,
            ),
            request,
            settings,
            get_semantic_backend(),
            registry,
            cache,
        )
    if model_identity(job["backend"]) != job["model"]:
        raise ValueError("Model changed during analysis. Start a new job.")
    return {r.track_id: r.model_dump(mode="json") for r in response.results if r.track_id in ids}


class JobStore:
    def __init__(
        self, path: Path, runner=run_batch, validator=identity, model_validator=model_identity
    ):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.execute("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, body TEXT NOT NULL)")
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS job_preferences "
            "(key TEXT PRIMARY KEY, value INTEGER NOT NULL)"
        )
        self.db.execute("""CREATE TABLE IF NOT EXISTS automatic_tracks (
            root TEXT NOT NULL, path TEXT NOT NULL, model TEXT NOT NULL,
            size INTEGER NOT NULL, mtime INTEGER NOT NULL, job TEXT NOT NULL,
            PRIMARY KEY (root, path, model, size, mtime)
        )""")
        self.lock = RLock()
        self.runner, self.validator, self.model_validator = runner, validator, model_validator
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="flowset-job")
        for summary in self.list():
            if summary["status"] in ("queued", "running", "stopping"):
                job = self.get(summary["id"])
                stopped = job.get("automatic") and job["status"] == "stopping"
                job["status"] = "cancelled" if stopped else "interrupted"
                self.save(job)

    def save(self, job):
        with self.lock:
            self.db.execute(
                "INSERT OR REPLACE INTO jobs VALUES (?, ?)", (job["id"], json.dumps(job))
            )
            self.db.commit()

    def get(self, key):
        with self.lock:
            row = self.db.execute("SELECT body FROM jobs WHERE id=?", (key,)).fetchone()
        if not row:
            raise HTTPException(404, "Job not found")
        return json.loads(row[0])

    def list(self, full=False):
        # Strip large snapshots inside SQLite so polling history never loads them into Python.
        expression = (
            "body"
            if full
            else "json_remove(body, '$.tracks', '$.audio_paths', '$.results', '$.fingerprints')"
        )
        with self.lock:
            return [
                json.loads(row[0])
                for row in self.db.execute(f"SELECT {expression} FROM jobs ORDER BY rowid DESC")
            ]

    @staticmethod
    def summary(job):
        return {
            k: v
            for k, v in job.items()
            if k not in ("tracks", "audio_paths", "results", "fingerprints")
        }

    def _new_job(self, payload, root, fingerprints, model):
        return dict(
            payload,
            id=uuid4().hex,
            root_id=root,
            fingerprints=fingerprints,
            model=model,
            results={},
            completed=0,
            total=len(payload["tracks"]),
            status="queued",
            created_at=datetime.now(UTC).isoformat(),
        )

    def create(self, payload):
        root, fingerprints = self.validator(payload)
        job = self._new_job(payload, root, fingerprints, self.model_validator(payload["backend"]))
        self.save(job)
        self.executor.submit(self.work, job["id"])
        return self.summary(job)

    def automatic_enabled(self):
        with self.lock:
            row = self.db.execute(
                "SELECT value FROM job_preferences WHERE key='automatic_imports'"
            ).fetchone()
            return row is None or bool(row[0])

    def set_automatic_enabled(self, enabled):
        with self.lock, self.db:
            self.db.execute(
                "INSERT OR REPLACE INTO job_preferences VALUES ('automatic_imports', ?)",
                (enabled,),
            )

    def enqueue_import(self, payload, *, explicit=False, expected_root=None):
        if not explicit and not self.automatic_enabled():
            return [], 0
        root, fingerprints = self.validator(payload)
        if expected_root is not None and root != expected_root:
            raise ValueError("The imported music source is no longer active.")
        model = self.model_validator("full")
        with self.lock, self.db:
            if not explicit and not self.automatic_enabled():
                return [], 0
            previous = set()
            pending = []
            for track in payload["tracks"]:
                key = track["id"]
                file_version = (root, payload["audio_paths"][key], model, *fingerprints[key])
                row = self.db.execute(
                    "SELECT job FROM automatic_tracks WHERE root=? AND path=? AND model=? "
                    "AND size=? AND mtime=?",
                    file_version,
                ).fetchone()
                if row:
                    previous.add(row[0])
                else:
                    pending.append((track, file_version))
            if not pending:
                return sorted(previous), 0
            tracks = [track for track, _ in pending]
            paths = {track["id"]: payload["audio_paths"][track["id"]] for track in tracks}
            batch = dict(payload, tracks=tracks, audio_paths=paths, automatic=True)
            job = self._new_job(batch, root, {key: fingerprints[key] for key in paths}, model)
            self.db.execute("INSERT INTO jobs VALUES (?, ?)", (job["id"], json.dumps(job)))
            self.db.executemany(
                "INSERT INTO automatic_tracks VALUES (?, ?, ?, ?, ?, ?)",
                [(*file_version, job["id"]) for _, file_version in pending],
            )
        self.executor.submit(self.work, job["id"])
        return [job["id"], *sorted(previous)], len(pending)

    def resume_automatic(self, root):
        with self.lock:
            for summary in reversed(self.list()):
                if (
                    summary.get("automatic")
                    and summary["status"] == "interrupted"
                    and summary["root_id"] == root
                ):
                    job = self.get(summary["id"])
                    job["status"] = "queued"
                    self.save(job)
                    self.executor.submit(self.work, job["id"])

    def control(self, key, action):
        with self.lock:
            job = self.get(key)
            if action == "stop":
                if job["status"] in ("queued", "running"):
                    job["status"] = "stopping"
                    self.save(job)
            elif job["status"] in ("interrupted", "cancelled", "failed", "partial"):
                self.check_identity(job)
                if job["backend"] != "full":
                    job["results"] = {
                        k: v for k, v in job["results"].items() if v["status"] == "complete"
                    }
                job["status"], job["error"] = "queued", ""
                job["completed"] = sum(v["status"] == "complete" for v in job["results"].values())
                self.save(job)
                self.executor.submit(self.work, key)
            return self.summary(job)

    def check_identity(self, job, ids=None):
        paths = job["audio_paths"] if ids is None else {key: job["audio_paths"][key] for key in ids}
        root, fingerprints = self.validator(dict(job, audio_paths=paths))
        expected = {key: job["fingerprints"][key] for key in paths}
        if root != job["root_id"] or fingerprints != expected:
            raise ValueError("Source files changed or the drive is unavailable. Start a new job.")
        if self.model_validator(job["backend"]) != job["model"]:
            raise ValueError("Model changed. Start a new job.")

    def check_batch_source(self, job, ids):
        try:
            self.check_identity(job, ids)
        except (ValueError, OSError, HTTPException):
            if not job.get("automatic"):
                raise
            # An individual file can disappear from an imported folder without invalidating it.
            self.check_identity(job, [])
            return False
        return True

    def work(self, key):
        try:
            job = self.get(key)
            self.check_identity(job, [] if job.get("automatic") else None)
            pending = [
                t["id"]
                for t in job["tracks"]
                if job["results"].get(t["id"], {}).get("status") != "complete"
            ]
            size = {"full": 1, "essentia": 1, "local-mert": 4}.get(job["backend"], 5)
            for offset in range(0, len(pending), size):
                while True:
                    with self.lock:
                        job = self.get(key)
                        if job["status"] == "stopping":
                            job["status"] = "cancelled"
                            self.save(job)
                            return
                        job["status"] = "running"
                        self.save(job)
                    try:
                        with contextmanager(inference_slot)():
                            ids = pending[offset : offset + size]
                            checked = list(
                                dict.fromkeys(
                                    ids + ([job["reference_id"]] if job.get("reference_id") else [])
                                )
                            )
                            results = None
                            if self.check_batch_source(job, checked):
                                results = self.runner(job, ids)
                                if not self.check_batch_source(job, checked):
                                    results = None
                            if results is None:
                                results = {
                                    key: {
                                        "status": "failed",
                                        "error": "Audio changed or is unavailable.",
                                    }
                                    for key in ids
                                }
                        break
                    except HTTPException as exc:
                        if exc.status_code != 429:
                            raise
                        time.sleep(1)
                with self.lock:
                    job = self.get(key)
                    for track_id in ids:
                        job["results"][track_id] = results.get(
                            track_id, {"status": "failed", "error": "No result returned"}
                        )
                    job["completed"] = job["total"] - len(pending) + offset + len(ids)
                    self.save(job)
            with self.lock:
                job = self.get(key)
                job["status"] = (
                    "cancelled"
                    if job["status"] == "stopping"
                    else (
                        "complete"
                        if all(r["status"] == "complete" for r in job["results"].values())
                        else "partial"
                    )
                )
                self.save(job)
        except Exception as exc:
            with self.lock:
                job = self.get(key)
                job["status"] = "failed"
                job["error"] = str(exc.detail) if isinstance(exc, HTTPException) else str(exc)
                self.save(job)


@lru_cache
def get_job_store():
    return JobStore(job_store_path())


def job_store_path():
    return Path(os.environ.get("FLOWSET_JOBS_PATH", ".flowset/jobs.sqlite3"))


def resume_automatic_jobs(root: Path | None):
    path = job_store_path()
    if root is None or not root.is_dir() or not path.is_file():
        return
    library = semantic_library_id(root)
    try:
        # Ordinary browsing and startup do not need to open or migrate a job store for writing.
        with closing(sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)) as db:
            interrupted = db.execute(
                "SELECT 1 FROM jobs WHERE json_extract(body, '$.automatic')=1 "
                "AND json_extract(body, '$.root_id')=? "
                "AND json_extract(body, '$.status') IN ('queued','running','interrupted') LIMIT 1",
                (library,),
            ).fetchone()
        if interrupted:
            get_job_store().resume_automatic(library)
    except (OSError, sqlite3.Error):
        logger.warning("Could not recover the background analysis queue", exc_info=True)


def enqueue_playlist_import(playlist, paths, root, *, explicit=False):
    if any(
        track.id != local_library_track_id(paths.get(track.id, "")) for track in playlist.tracks
    ):
        raise ValueError("Imported tracks must match their audio paths.")
    payload = JobInput(
        name=f"Background · {playlist.name}"[:120], backend="full",
        tracks=playlist.tracks, audio_paths=paths,
    ).model_dump(mode="json")
    return get_job_store().enqueue_import(
        payload, explicit=explicit, expected_root=semantic_library_id(root)
    )


router = APIRouter(prefix="/api/v1/library-jobs")


@router.get("")
def list_jobs(request: Request):
    _require_loopback(request)
    return get_job_store().list()


class ImportAnalysisPreference(BaseModel):
    enabled: bool


class QueueImportedTracks(BaseModel):
    root_id: str
    playlist: InputPlaylist
    audio_paths: dict[str, str]


@router.get("/automatic")
def read_automatic_preference(request: Request):
    _require_loopback(request)
    return ImportAnalysisPreference(enabled=get_job_store().automatic_enabled())


@router.post("/automatic")
def update_automatic_preference(payload: ImportAnalysisPreference, request: Request):
    _require_loopback(request)
    get_job_store().set_automatic_enabled(payload.enabled)
    return payload


@router.post("/automatic/queue")
def queue_imported_tracks(
    payload: QueueImportedTracks, request: Request,
    settings: Annotated[Settings, Depends(get_settings)],
):
    _require_loopback(request)
    root = settings.essentia_audio_root
    if root is None or not root.is_dir() or local_library_root_id(root) != payload.root_id:
        raise HTTPException(409, "Reopen the music source before queuing these tracks.")
    try:
        job_ids, queued = enqueue_playlist_import(
            payload.playlist, payload.audio_paths, root, explicit=True
        )
    except (OSError, ValueError) as exc:
        raise HTTPException(422, str(exc)) from exc
    except sqlite3.Error as exc:
        raise HTTPException(503, "Background analysis storage is unavailable.") from exc
    return {"background_job_ids": job_ids, "background_tracks_queued": queued}


@router.post("")
def create_job(payload: JobInput, request: Request):
    _require_loopback(request)
    try:
        return get_job_store().create(payload.model_dump(mode="json"))
    except (ValueError, OSError) as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("/{key}")
def read_job(key: str, request: Request):
    _require_loopback(request)
    store = get_job_store()
    job = store.get(key)
    try:
        store.check_identity(job)
        job["stale"] = False
    except (ValueError, OSError, HTTPException):
        job["stale"] = True
    return job


@router.post("/{key}/{action}")
def control_job(key: str, action: Literal["stop", "resume"], request: Request):
    _require_loopback(request)
    try:
        return get_job_store().control(key, action)
    except (ValueError, OSError) as exc:
        raise HTTPException(409, str(exc)) from exc
