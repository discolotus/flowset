"""Bounded media adapters and durable DJ-set reports; audio is temporary and never exported."""

import hashlib
import json
import math
import os
import shutil
import signal
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import UTC, datetime
from functools import lru_cache
from pathlib import Path
from threading import Event, RLock
from uuid import UUID, uuid4

from fastapi import HTTPException

from playlist_optimizer.api.router import _cached_backend_embeddings
from playlist_optimizer.config import Settings, get_settings
from playlist_optimizer.dj_sets import (
    MAX_DURATION,
    SetInput,
    SetJobInput,
    SetSegment,
    compare_segments,
    excerpt_window,
    merge_recognitions,
    metadata_segments,
    sample_segments,
)
from playlist_optimizer.inference_gate import inference_slot
from playlist_optimizer.local_library import resolve_local_audio_file
from playlist_optimizer.providers.essentia import LazyEssentiaMusicExtractor
from playlist_optimizer.semantic import get_semantic_registry
from playlist_optimizer.semantic_embedding_cache import get_semantic_embedding_cache

TERMINAL = {"complete", "partial", "failed", "cancelled", "interrupted"}
ARCHIVE_PROCESSING = (
    "YouTube is still processing this stream archive. Recheck the archive later, "
    "or use a complete local recording now. No audio was downloaded."
)


class Cancelled(Exception):
    pass


class RecognitionUnavailable(RuntimeError):
    pass


def executable(name: str) -> str | None:
    return shutil.which(name) or next(
        (
            str(p)
            for p in (Path("/opt/homebrew/bin") / name, Path("/usr/local/bin") / name)
            if p.is_file() and os.access(p, os.X_OK)
        ),
        None,
    )


def run_command(
    args: list[str], stop: Event, timeout: float, label: str, download_directory: Path | None = None
) -> str:
    # Files avoid deadlocking on pipe buffers. No shell, cookies, or user yt-dlp config.
    if stop.is_set():
        raise Cancelled()
    with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
        process = subprocess.Popen(args, stdout=output, stderr=errors, start_new_session=True)
        started = time.monotonic()
        try:
            while process.poll() is None:
                if stop.wait(0.2):
                    raise Cancelled()
                if time.monotonic() - started > timeout:
                    raise RuntimeError(f"{label} timed out. Try a local recording.")
                if (
                    download_directory is not None
                    and sum(p.stat().st_size for p in download_directory.rglob("*") if p.is_file())
                    > 500 * 1024 * 1024
                ):
                    raise RuntimeError("Set audio exceeded the 500 MB download limit.")
            if process.returncode:
                if label == "Set audio download":
                    raise RuntimeError(
                        "Set audio download failed or contained missing fragments. "
                        "Wait for the stream archive to finish processing or use a local recording."
                    )
                raise RuntimeError(
                    f"{label} failed. The source may be unavailable or require sign-in; "
                    "update yt-dlp or use a local recording."
                )
            output.seek(0)
            data = output.read(8 * 1024 * 1024 + 1)
            if len(data) > 8 * 1024 * 1024:
                raise RuntimeError(f"{label} returned an oversized response.")
            return data.decode("utf-8")
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()


class SetMedia:
    def inspect(self, payload: SetInput, stop: Event) -> dict:
        ytdlp = executable("yt-dlp")
        if not ytdlp:
            raise RuntimeError("Install yt-dlp to read YouTube set metadata.")
        info = json.loads(
            run_command(
                [
                    ytdlp,
                    "--ignore-config",
                    "--no-playlist",
                    "--skip-download",
                    "--print",
                    "%(.{title,duration,description,chapters,uploader,is_live,live_status})j",
                    "--no-warnings",
                    "--socket-timeout",
                    "15",
                    "--retries",
                    "1",
                    "--",
                    payload.url,
                ],
                stop,
                90,
                "YouTube metadata lookup",
            )
        )
        if not isinstance(info, dict):
            raise ValueError("YouTube returned unreadable metadata.")
        segments = metadata_segments(info, payload.tracklist)
        return {
            "url": payload.url,
            "title": str(info.get("title") or "YouTube DJ set")[:500],
            "uploader": str(info.get("uploader") or "")[:500],
            "duration": info["duration"],
            "live_status": info.get("live_status"),
            "audio_ready": info.get("live_status") != "post_live",
            "segments": [s.model_dump() for s in segments],
        }

    def download(self, url: str, directory: Path, stop: Event) -> Path:
        ytdlp = executable("yt-dlp")
        if not ytdlp:
            raise RuntimeError("Install yt-dlp, or use a local recording.")
        run_command(
            [
                ytdlp,
                "--ignore-config",
                "--no-playlist",
                "--no-progress",
                "--no-warnings",
                "--abort-on-unavailable-fragments",
                "--fragment-retries",
                "3",
                "--socket-timeout",
                "15",
                "--retries",
                "1",
                "--max-filesize",
                "500M",
                "--concurrent-fragments",
                "4",
                "--match-filter",
                f"!is_live & duration <= {MAX_DURATION}",
                "-f",
                "bestaudio[ext=m4a]/bestaudio",
                "-o",
                str(directory / "source.%(ext)s"),
                "--",
                url,
            ],
            stop,
            900,
            "Set audio download",
            download_directory=directory,
        )
        paths = [p for p in directory.glob("source.*") if p.suffix not in {".part", ".ytdl"}]
        if len(paths) != 1 or paths[0].stat().st_size > 500 * 1024 * 1024:
            raise RuntimeError("No complete audio was downloaded within the 500 MB limit.")
        return paths[0]

    def duration(self, path: Path, stop: Event) -> float:
        ffprobe = executable("ffprobe")
        if not ffprobe:
            raise RuntimeError("Install FFmpeg (including ffprobe) to read set audio.")
        value = float(
            run_command(
                [
                    ffprobe,
                    "-v",
                    "error",
                    "-show_entries",
                    "format=duration",
                    "-of",
                    "default=noprint_wrappers=1:nokey=1",
                    str(path),
                ],
                stop,
                30,
                "Audio duration lookup",
            )
        )
        if not math.isfinite(value) or not 0 < value <= MAX_DURATION + 2:
            raise RuntimeError("Choose a finished recording shorter than four hours.")
        return value

    def clip(self, source: Path, target: Path, start: float, length: float, stop: Event):
        ffmpeg = executable("ffmpeg")
        if not ffmpeg:
            raise RuntimeError("Install FFmpeg to analyze excerpts from a DJ set.")
        run_command(
            [
                ffmpeg,
                "-nostdin",
                "-v",
                "error",
                "-y",
                "-ss",
                str(start),
                "-i",
                str(source),
                "-t",
                str(length),
                "-vn",
                "-ac",
                "1",
                "-ar",
                "48000",
                str(target),
            ],
            stop,
            60,
            "Excerpt decoding",
        )


class ShazamRecognizer:
    def __init__(self, settings: Settings):
        self.python = settings.dj_set_recognition_python
        self.root = settings.dj_set_cache_path / "recognition"
        self.root.mkdir(parents=True, exist_ok=True)
        self.lock = RLock()

    def _state(self) -> dict:
        try:
            return json.loads((self.root / "state.json").read_text())
        except (OSError, ValueError):
            return {}

    def _save_state(self, **changes):
        state = self._state() | changes
        target = self.root / "state.json"
        temporary = target.with_suffix(".tmp")
        temporary.write_text(json.dumps(state, allow_nan=False))
        temporary.replace(target)

    def cooldown_seconds(self) -> int:
        # State replacement is atomic; status reads must not wait behind a network call.
        return max(0, math.ceil(self._state().get("cooldown_until", 0) - time.time()))

    def available(self) -> bool:
        if not self.python.is_file():
            return False
        try:
            return (
                subprocess.run(
                    [str(self.python), "-c", "import shazamio"],
                    capture_output=True,
                    timeout=10,
                    check=False,
                ).returncode
                == 0
            )
        except (OSError, subprocess.TimeoutExpired):
            return False

    def recognize(self, path: Path, stop: Event) -> dict | None:
        # Cache exact decoded excerpts, not guessed track identities. Errors are never cached.
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        cache = self.root / f"sample-{digest}.json"
        with self.lock:
            if stop.is_set():
                raise Cancelled()
            try:
                saved = json.loads(cache.read_text())
                if saved["expires_at"] > time.time():
                    return saved["result"]
            except (OSError, ValueError, KeyError):
                pass
            remaining = self.cooldown_seconds()
            if remaining:
                raise RecognitionUnavailable(
                    f"Shazam is cooling down. Retry in {remaining} seconds. "
                    "Local model analysis can still run."
                )
            delay = max(0, self._state().get("next_request_at", 0) - time.time())
            if stop.wait(delay):
                raise Cancelled()
            # Pace requests across jobs and API restarts, not just inside one scan.
            self._save_state(next_request_at=time.time() + 5)
            return self._request(path, cache, stop)

    def _request(self, path: Path, cache: Path, stop: Event) -> dict | None:
        # ShazamIO requires NumPy 2, whereas CLAP requires NumPy 1. Keep runtimes isolated.
        worker = Path(__file__).with_name("dj_set_recognition_worker.py")
        result = json.loads(
            run_command([str(self.python), str(worker), str(path)], stop, 45, "Song recognition")
        )
        if isinstance(result, dict) and result.get("error") == "rate_limited":
            retry_after = max(1, int(result.get("retry_after_seconds", 600)))
            self._save_state(cooldown_until=time.time() + retry_after)
            raise RecognitionUnavailable(
                f"Shazam rate limited this scan. Retry in {retry_after} seconds. "
                "Completed matches are cached; local model analysis can still run."
            )
        if result is not None and (
            not isinstance(result, dict)
            or not result.get("catalog_id")
            or not result.get("title")
            or "artist" not in result
        ):
            raise RuntimeError("Song recognition returned an invalid response.")
        temporary = cache.with_suffix(".tmp")
        # A no-match is worth rechecking sooner than a positive match.
        temporary.write_text(
            json.dumps(
                {"expires_at": time.time() + (7 * 86400 if result else 86400), "result": result}
            )
        )
        temporary.replace(cache)
        for stale in sorted(self.root.glob("sample-*.json"), key=lambda p: p.stat().st_mtime)[
            :-2000
        ]:
            stale.unlink(missing_ok=True)
        return result


@contextmanager
def model_slot(stop: Event):
    # Share the existing process-wide gate with Semantic Lab and library analysis jobs.
    while True:
        if stop.is_set():
            raise Cancelled()
        slot = inference_slot()
        try:
            next(slot)
            break
        except HTTPException as exc:
            if exc.status_code != 429:
                raise
            stop.wait(0.5)
    try:
        yield
    finally:
        slot.close()


class SetAnalyzer:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.essentia = LazyEssentiaMusicExtractor(
            model_dir=settings.essentia_model_dir,
            mood_worker_timeout_seconds=settings.essentia_mood_worker_timeout_seconds,
        )

    def capabilities(self) -> list[dict]:
        return [
            {
                "id": "essentia",
                "name": "Essentia",
                "available": self.essentia.is_available,
                "detail": self.essentia.unavailable_reason
                or self.essentia.model_unavailable_reason
                or "Native DSP and mood models ready.",
            }
        ] + [
            {"id": c.id, "name": c.display_name, "available": c.available, "detail": c.detail}
            for c in get_semantic_registry().infos()
        ]

    def analyze(self, path: Path, root: Path, labels: list[str], stop: Event, save):
        with model_slot(stop):
            if self.essentia.is_available:
                try:
                    result = self.essentia.analyze(path)
                    features = result.features.model_dump()
                    complete = all(
                        features.get(k) is not None
                        for k in ("arousal", "valence", "aggressiveness", "party", "relaxed")
                    )
                    save(
                        "essentia",
                        {
                            "status": "complete" if complete else "partial",
                            "features": features,
                            "model": result.analyzer_version,
                            "notes": list(result.notes),
                        },
                    )
                except Exception:
                    save("essentia", {"status": "failed", "detail": "Essentia inference failed."})
            else:
                save(
                    "essentia",
                    {"status": "unavailable", "detail": self.essentia.unavailable_reason},
                )
        for backend in get_semantic_registry().backends.values():
            if stop.is_set():
                raise Cancelled()
            caps = backend.capabilities()
            if not caps.available:
                save(caps.id, {"status": "unavailable", "detail": caps.detail})
                continue
            result = {
                "status": "complete",
                "model": caps.model,
                "representation": caps.embedding_representation,
            }
            try:
                with model_slot(stop):
                    rows = _cached_backend_embeddings(
                        [path], root, caps, backend, get_semantic_embedding_cache(), self.settings
                    )
                    result.update(
                        embedding=rows[0],
                        dimensions=len(rows[0]),
                        norm=math.sqrt(sum(x * x for x in rows[0])),
                        scores={},
                    )
                    if labels and "text_similarity" in caps.capabilities:
                        # Reuse exactly the same audio embedding for the complete prompt profile.
                        ranked = backend.rank_embeddings([path], rows, labels)
                        scores = ranked[0].scores
                        if set(scores) != set(labels) or not all(
                            math.isfinite(v) for v in scores.values()
                        ):
                            raise ValueError("Malformed text profile")
                        result["scores"] = scores
                save(caps.id, result)
            except Cancelled:
                raise
            except Exception:
                # An embedding remains useful even if a text encoder fails.
                result.update(
                    status="partial" if "embedding" in result else "failed",
                    detail="Model inference failed; check model setup in Semantic Lab.",
                )
                save(caps.id, result)


class SetJobStore:
    def __init__(self, settings: Settings, media=None, recognizer=None, analyzer=None):
        self.settings = settings
        self.root = settings.dj_set_cache_path
        self.root.mkdir(parents=True, exist_ok=True)
        self.media = media or SetMedia()
        self.recognizer = recognizer or ShazamRecognizer(settings)
        self.analyzer = analyzer or SetAnalyzer(settings)
        self.lock = RLock()
        self.worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="dj-set")
        self.stops: dict[str, Event] = {}
        # A restarted process never claims a lost worker is still running.
        for path in self.root.glob("*.json"):
            try:
                job = json.loads(path.read_text())
                if job["status"] not in TERMINAL:
                    job.update(status="interrupted", phase="Interrupted by API restart")
                    self._save(job)
            except (ValueError, KeyError, OSError):
                continue

    def _path(self, job_id: str) -> Path:
        try:
            return self.root / f"{UUID(job_id)}.json"
        except ValueError as exc:
            raise HTTPException(404, "DJ set report not found.") from exc

    def _save(self, job: dict):
        target = self._path(job["id"])
        temporary = target.with_suffix(".tmp")
        temporary.write_text(json.dumps(job, allow_nan=False))
        temporary.replace(target)

    def get(self, job_id: str) -> dict:
        with self.lock:
            try:
                return json.loads(self._path(job_id).read_text())
            except FileNotFoundError as exc:
                raise HTTPException(404, "DJ set report not found.") from exc

    def list(self) -> list[dict]:
        with self.lock:
            jobs = []
            for path in self.root.glob("*.json"):
                try:
                    job = json.loads(path.read_text())
                    jobs.append(
                        {
                            k: job.get(k)
                            for k in ("id", "title", "created_at", "status", "phase", "url")
                        }
                    )
                except (ValueError, OSError):
                    continue
            return sorted(jobs, key=lambda j: j["created_at"], reverse=True)[:50]

    def create(self, payload: SetJobInput) -> dict:
        local_path = None
        if payload.local_audio_path:
            root = self.settings.semantic_audio_root or self.settings.essentia_audio_root
            if root is None:
                raise HTTPException(422, "Choose a local library root first.")
            try:
                local_path = resolve_local_audio_file(root, payload.local_audio_path)
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from exc
        if payload.recognize and not self.recognizer.available():
            raise HTTPException(503, "Install song recognition with make setup-dj-sets.")
        if payload.recognize and (remaining := self.recognizer.cooldown_seconds()):
            raise HTTPException(
                429,
                f"Shazam is cooling down. Retry in {remaining} seconds, "
                "or turn off identification to run local models now.",
                headers={"Retry-After": str(remaining)},
            )
        if not executable("ffmpeg") or not executable("ffprobe"):
            raise HTTPException(503, "Install FFmpeg (ffmpeg and ffprobe) to process set audio.")
        if not local_path and not executable("yt-dlp"):
            raise HTTPException(503, "Install yt-dlp or choose a local recording.")
        with self.lock:
            if self.stops:
                raise HTTPException(409, "A DJ set is already running. Open its report or stop it.")
            job = {
                "id": str(uuid4()),
                "url": payload.url,
                "title": "DJ set",
                "created_at": datetime.now(UTC).isoformat(),
                "status": "queued",
                "phase": "Reading set metadata",
                "completed": 0,
                "total": 0,
                "segments": [],
                "transitions": [],
                "warnings": [],
                "settings": payload.model_dump(exclude={"local_audio_path"}),
                "audio_source": "local_recording" if local_path else "youtube",
                "model_capabilities": self.analyzer.capabilities(),
            }
            self._save(job)
            stop = self.stops[job["id"]] = Event()
            self.worker.submit(self._run, job["id"], payload, local_path, stop)
            return job

    def cancel(self, job_id: str) -> dict:
        with self.lock:
            job = self.get(job_id)
            if job_id in self.stops:
                self.stops[job_id].set()
                job.update(phase="Stopping after the current model or recognition call")
                self._save(job)
            return job

    def _update(self, job_id: str, **changes):
        with self.lock:
            job = self.get(job_id)
            job.update(changes)
            self._save(job)

    def _run(self, job_id: str, payload: SetJobInput, local_path: Path | None, stop: Event):
        segments: list[SetSegment] = []
        try:
            self._update(job_id, status="running")
            with tempfile.TemporaryDirectory(prefix="flowset-set-") as tmp:
                directory = Path(tmp)
                if local_path:
                    # A matching local recording needs no YouTube request or download.
                    duration = self.media.duration(local_path, stop)
                    source = {
                        "url": payload.url,
                        "title": local_path.stem,
                        "duration": duration,
                        "segments": [
                            s.model_dump()
                            for s in metadata_segments({"duration": duration}, payload.tracklist)
                        ],
                    }
                    audio = local_path
                else:
                    source = self.media.inspect(payload, stop)
                    self._update(job_id, title=source["title"], source=source)
                    if source.get("audio_ready") is False:
                        raise RuntimeError(ARCHIVE_PROCESSING)
                    self._update(job_id, title=source["title"], phase="Downloading set audio")
                    audio = self.media.download(payload.url, directory, stop)
                    duration = self.media.duration(audio, stop)
                    if abs(duration - source["duration"]) > 3:
                        raise RuntimeError(
                            "Downloaded audio duration differs from the set metadata. "
                            "YouTube may still be processing the archive. Recheck later "
                            "or use a complete local recording."
                        )
                duration = min(duration, source["duration"])
                self._update(job_id, title=source["title"], source=source, duration=duration)
                segments = [SetSegment.model_validate(s) for s in source["segments"]]
                if payload.recognize:
                    # Uniform coverage does not assume uploader chapters are song boundaries.
                    segments = sample_segments(duration, payload.sample_every_seconds)
                    self._recognize(job_id, segments, audio, directory, stop)
                    segments = merge_recognitions(segments)
                elif not segments:
                    segments = sample_segments(duration, payload.sample_every_seconds)
                for segment in segments:
                    segment.end = min(duration, segment.end)
                self._update(
                    job_id,
                    segments=[s.model_dump() for s in segments],
                    completed=0,
                    total=len(segments),
                )
                if payload.analyze_models:
                    for index, segment in enumerate(segments):
                        if stop.is_set():
                            raise Cancelled()
                        self._update(job_id, phase=f"Analyzing excerpt {index + 1}/{len(segments)}")
                        start, length = excerpt_window(segment)
                        clip = directory / "analysis.wav"
                        self.media.clip(audio, clip, start, length, stop)
                        segment.analysis["excerpt"] = {"start": start, "duration": length}

                        def save(backend, result, segment=segment, index=index):
                            segment.analysis[backend] = result
                            self._update(
                                job_id,
                                segments=[s.model_dump() for s in segments],
                                phase=f"Excerpt {index + 1}/{len(segments)} · {backend}",
                            )

                        self.analyzer.analyze(clip, directory, payload.labels, stop, save)
                        clip.unlink(missing_ok=True)
                        self._update(
                            job_id,
                            completed=index + 1,
                            transitions=[
                                compare_segments(a, b)
                                for a, b in zip(
                                    segments[:index], segments[1 : index + 1], strict=True
                                )
                            ],
                        )
                if stop.is_set():
                    raise Cancelled()
                incomplete = any(
                    s.source == "unidentified" or s.recognition_errors for s in segments
                )
                if payload.analyze_models:
                    incomplete |= any(
                        s.analysis.get(backend, {}).get("status") != "complete"
                        for s in segments
                        for backend in ("essentia", "local-clap", "local-muq-mulan", "local-mert")
                    )
                self._update(
                    job_id,
                    status="partial" if incomplete else "complete",
                    phase="Report ready",
                    completed=len(segments),
                    total=len(segments),
                    transitions=[
                        compare_segments(a, b) for a, b in zip(segments, segments[1:], strict=False)
                    ],
                )
        except Cancelled:
            self._update(job_id, status="cancelled", phase="Stopped; partial evidence retained")
        except Exception as exc:
            self._update(
                job_id,
                status="failed",
                phase="Could not finish",
                error=str(exc)
                if isinstance(exc, (RuntimeError, ValueError))
                else "Set processing failed. Check the media tools and local model setup.",
            )
        finally:
            with self.lock:
                self.stops.pop(job_id, None)

    def _recognize(self, job_id, segments, audio, directory, stop):
        failures = 0
        for index, segment in enumerate(segments):
            if stop.is_set():
                raise Cancelled()
            self._update(
                job_id,
                phase=f"Identifying sample {index + 1}/{len(segments)}",
                completed=index,
                total=len(segments),
            )
            length = min(12, segment.end - segment.start)
            start = segment.start + min(20, (segment.end - segment.start - length) / 2)
            clip = directory / "recognition.wav"
            self.media.clip(audio, clip, start, length, stop)
            try:
                result = self.recognizer.recognize(clip, stop)
                failures = 0
                if result:
                    segment.catalog_id = result["catalog_id"]
                    segment.title = result["title"]
                    segment.artist = result["artist"]
                    segment.source = "shazam"
                    segment.observations.append(start)
            except Cancelled:
                raise
            except RecognitionUnavailable as exc:
                segment.recognition_errors.append(str(exc))
                self._update(
                    job_id,
                    warnings=[str(exc)],
                    segments=[s.model_dump() for s in segments],
                    completed=index + 1,
                )
                break
            except Exception:
                failures += 1
                segment.recognition_errors.append(
                    "Recognition service unavailable for this sample."
                )
            finally:
                clip.unlink(missing_ok=True)
            self._update(job_id, segments=[s.model_dump() for s in segments], completed=index + 1)
            if failures >= 3:
                self._update(
                    job_id,
                    warnings=[
                        "Recognition stopped after three service errors. Remaining passages are "
                        "unidentified; local model analysis can still run."
                    ],
                )
                break
            if stop.wait(1):
                raise Cancelled()


@lru_cache
def get_set_store() -> SetJobStore:
    return SetJobStore(get_settings())
