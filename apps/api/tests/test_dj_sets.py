import json
import math
import time
from threading import Event
from uuid import uuid4

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

from playlist_optimizer.api import dj_set_router
from playlist_optimizer.config import Settings
from playlist_optimizer.dj_set_service import SetJobStore, SetMedia, run_command
from playlist_optimizer.dj_sets import (
    SetInput,
    SetJobInput,
    SetSegment,
    compare_segments,
    excerpt_window,
    merge_recognitions,
    metadata_segments,
    parse_tracklist,
    sample_segments,
    youtube_url,
)
from playlist_optimizer.main import app

URL = "https://www.youtube.com/live/ubF2KCtsxY4?is=example"


@pytest.fixture(autouse=True)
def fake_media_tools(monkeypatch):
    # These tests use fake media or intercept subprocesses, including tool discovery.
    tools = {"ffmpeg", "ffprobe", "yt-dlp"}
    monkeypatch.setattr(
        "playlist_optimizer.dj_set_service.executable",
        lambda name: f"/fixture-tools/{name}" if name in tools else None,
    )


@pytest.mark.parametrize(
    "url", [URL, "https://youtu.be/ubF2KCtsxY4", "https://www.youtube.com/watch?v=ubF2KCtsxY4&t=50"]
)
def test_canonical_video_url(url):
    assert youtube_url(url) == "https://www.youtube.com/watch?v=ubF2KCtsxY4"


@pytest.mark.parametrize(
    "url",
    [
        "http://www.youtube.com/watch?v=ubF2KCtsxY4",
        "https://youtube.com.evil.test/watch?v=ubF2KCtsxY4",
        "https://youtube.com@127.0.0.1/watch?v=ubF2KCtsxY4",
        "file:///tmp/audio.wav",
        "https://www.youtube.com/playlist?list=whatever",
        "https://www.youtube.com:444/watch?v=ubF2KCtsxY4",
        "https://youtu.be/ubF2KCtsxY4/extra",
        "https://localhost/watch?v=ubF2KCtsxY4",
    ],
)
def test_rejects_nonvideo_or_arbitrary_urls(url):
    with pytest.raises(ValueError):
        youtube_url(url)


def test_download_and_recognition_consent_are_independent():
    with pytest.raises(ValidationError):
        SetJobInput(url=URL)
    with pytest.raises(ValidationError):
        SetJobInput(url=URL, allow_audio_download=True, recognize=True)
    assert SetJobInput(url=URL, local_audio_path="set.wav").analyze_models
    with pytest.raises(ValidationError):
        SetJobInput(url=URL, allow_audio_download=True, labels=[" "])


def test_timestamp_parser_preserves_unknown_intro_and_repeated_tracks():
    rows = parse_tracklist(
        "Tracklist:\n00:20 Fictional A - Song A\n02:30 Fictional B - Song B\n"
        "01:00:00 Fictional A - Song A",
        4000,
    )
    assert [(s.start, s.end) for s in rows] == [(0, 20), (20, 150), (150, 3600), (3600, 4000)]
    assert rows[0].source == "unidentified"
    assert rows[1].title == rows[3].title == "Song A"
    assert rows[1].source == "provided_tracklist"
    assert len({s.id for s in rows}) == len(rows)


@pytest.mark.parametrize(
    "text", ["00:30 A\n00:20 B", "00:00 A\n00:00 B", "00:60 A", "10:00 A", "No timestamps"]
)
def test_invalid_tracklists_are_not_silently_reordered(text):
    with pytest.raises(ValueError):
        parse_tracklist(text, 600)


def test_metadata_chapters_and_live_rejection():
    rows = metadata_segments(
        {"duration": 100, "chapters": [{"start_time": 0, "title": "Fictional A - B"}]}
    )
    assert rows[0].source == "youtube_chapter"
    assert metadata_segments({"duration": 100, "description": "No tracklist"}) == []
    for duration in (None, math.nan, 20000):
        with pytest.raises(ValueError):
            metadata_segments({"duration": duration})
    with pytest.raises(ValueError):
        metadata_segments({"duration": 100, "is_live": True})


def test_recognition_conserves_coverage_and_does_not_bridge_unknowns():
    rows = sample_segments(401, 90)
    for i in (0, 1, 3):
        rows[i].catalog_id = "fictional-song"
        rows[i].source = "shazam"
        rows[i].observations = [rows[i].start + 20]
    merged = merge_recognitions(rows)
    assert [(s.start, s.end) for s in merged] == [(0, 180), (180, 270), (270, 360), (360, 401)]
    assert merged[0].observations == [20, 110]
    assert sum(s.end - s.start for s in merged) == 401
    assert rows[0].end == 90  # caller evidence is not mutated
    assert excerpt_window(merged[0]) == (110, 30)
    assert excerpt_window(SetSegment(id="short", start=20, end=23, source="unidentified")) == (
        20,
        3,
    )


def segment(id, features, embedding=None):
    row = SetSegment(
        id=id,
        start=0,
        end=90,
        source="unidentified",
        analysis={
            "essentia": {"features": features},
        },
    )
    if embedding:
        row.analysis["local-mert"] = {
            "embedding": embedding,
            "model": "fictional",
            "representation": "test",
        }
    return row


def test_comparison_keeps_raw_and_octave_adjusted_tempos_and_models_separate():
    a = segment("a", {"tempo": 80, "key": 0, "mode": 0, "arousal": 0.2, "loudness": -12}, [1, 0])
    b = segment("b", {"tempo": 160, "key": 3, "mode": 1, "arousal": 0.8, "loudness": -9}, [0, 1])
    result = compare_segments(a, b)
    assert result["tempo"]["raw_delta"] == 80
    assert result["tempo"]["octave_adjusted_delta"] == 0
    assert result["tempo"]["to_multiplier"] == 0.5
    assert result["harmonic"]["relation"] == "relative major/minor"
    assert result["feature_deltas"]["arousal"] == pytest.approx(0.6)
    assert result["feature_deltas"]["loudness"] == 3
    assert "key" not in result["feature_deltas"]
    assert result["similarities"] == {"local-clap": None, "local-muq-mulan": None, "local-mert": 0}


def test_missing_features_and_incompatible_representations_are_not_zero_scores():
    a = segment("a", {"tempo": 0, "key": -1}, [0, 0])
    b = segment("b", {}, [1, 0])
    result = compare_segments(a, b)
    assert result["tempo"] is None and result["harmonic"] is None
    assert result["similarities"]["local-mert"] is None
    a.analysis["local-mert"].update(embedding=[1, 0], model="different-model")
    assert compare_segments(a, b)["similarities"]["local-mert"] is None


class FakeMedia:
    def inspect(self, payload, stop):
        return {"url": payload.url, "title": "Fictional set", "duration": 180, "segments": []}

    def download(self, url, directory, stop):
        return directory / "audio.wav"

    def duration(self, path, stop):
        return 180

    def clip(self, source, target, start, length, stop):
        target.write_bytes(b"fictional test audio")


class FakeAnalyzer:
    def capabilities(self):
        return []

    def analyze(self, path, root, labels, stop, save):
        save("essentia", {"status": "complete", "features": {"tempo": 120}})
        for backend in ["local-clap", "local-muq-mulan", "local-mert"]:
            save(backend, {"status": "unavailable", "detail": "Fictional test backend"})


class FakeRecognizer:
    def available(self):
        return True

    def cooldown_seconds(self):
        return 0

    def recognize(self, path, stop):
        return {
            "catalog_id": "fictional-song",
            "title": "Fictional song",
            "artist": "Fictional artist",
        }


def store(tmp_path, **kwargs):
    return SetJobStore(
        Settings(
            dj_set_cache_path=tmp_path, essentia_audio_root=tmp_path, semantic_audio_root=tmp_path
        ),
        media=kwargs.get("media", FakeMedia()),
        analyzer=kwargs.get("analyzer", FakeAnalyzer()),
        recognizer=kwargs.get("recognizer", FakeRecognizer()),
    )


def wait(store, job_id):
    until = time.monotonic() + 8
    while time.monotonic() < until:
        job = store.get(job_id)
        if job["status"] not in {"queued", "running"}:
            store.worker.shutdown(wait=True)
            return job
        time.sleep(0.02)
    pytest.fail("job did not finish")


def test_job_persists_all_passages_partial_results_and_transitions(tmp_path):
    service = store(tmp_path)
    job = service.create(SetJobInput(url=URL, allow_audio_download=True))
    done = wait(service, job["id"])
    assert done["status"] == "partial"
    assert len(done["segments"]) == 2 and len(done["transitions"]) == 1
    assert done["segments"][0]["analysis"]["essentia"]["features"]["tempo"] == 120
    assert done["transitions"][0]["similarities"]["local-clap"] is None
    assert service.list()[0]["id"] == job["id"]
    assert "embedding" not in json.dumps(service.list())
    assert list(tmp_path.iterdir()) == [tmp_path / f"{job['id']}.json"]


def test_recognition_merges_consecutive_matches_without_fabricated_confidence(tmp_path):
    service = store(tmp_path)
    job = service.create(
        SetJobInput(
            url=URL,
            allow_audio_download=True,
            recognize=True,
            allow_recognition=True,
            analyze_models=False,
        )
    )
    done = wait(service, job["id"])
    assert done["status"] == "complete"
    assert len(done["segments"]) == 1
    assert done["segments"][0]["observations"] == [20, 110]
    assert "confidence" not in done["segments"][0]


def test_cancellation_and_single_job_gate(tmp_path):
    entered = Event()

    class BlockingMedia(FakeMedia):
        def inspect(self, payload, stop):
            from playlist_optimizer.dj_set_service import Cancelled

            entered.set()
            stop.wait(5)
            raise Cancelled()

    service = store(tmp_path, media=BlockingMedia())
    job = service.create(SetJobInput(url=URL, allow_audio_download=True))
    assert entered.wait(2)
    with pytest.raises(HTTPException) as failure:
        service.create(SetJobInput(url=URL, allow_audio_download=True))
    assert failure.value.status_code == 409
    service.cancel(job["id"])
    assert wait(service, job["id"])["status"] == "cancelled"


def test_restart_and_path_safety(tmp_path):
    id = str(uuid4())
    (tmp_path / f"{id}.json").write_text(json.dumps({"id": id, "status": "running"}))
    service = store(tmp_path)
    assert service.get(id)["status"] == "interrupted"
    with pytest.raises(HTTPException):
        service.get("../../secret")
    with pytest.raises(HTTPException):
        service.create(SetJobInput(url=URL, local_audio_path="../outside.wav"))
    service.worker.shutdown()


def test_loopback_and_http_validation(monkeypatch, tmp_path):
    service = store(tmp_path)
    monkeypatch.setattr(dj_set_router, "get_set_store", lambda: service)
    with TestClient(app, client=("203.0.113.2", 10)) as client:
        assert client.get("/api/v1/dj-sets/jobs").status_code == 403
    with TestClient(app) as client:
        assert client.post("/api/v1/dj-sets/jobs", json={"url": URL}).status_code == 422
        assert (
            client.post("/api/v1/dj-sets/inspect", json={"url": "https://localhost"}).status_code
            == 422
        )
        assert client.get("/api/v1/dj-sets/jobs").json() == []
    service.worker.shutdown()


def test_media_invokes_only_canonical_url_and_no_user_config(monkeypatch):
    calls = []

    def command(args, stop, timeout, label):
        calls.append(args)
        return json.dumps({"title": "Fictional set", "duration": 180})

    monkeypatch.setattr("playlist_optimizer.dj_set_service.run_command", command)
    monkeypatch.setattr("playlist_optimizer.dj_set_service.executable", lambda name: f"/bin/{name}")
    result = SetMedia().inspect(SetInput(url=URL), Event())
    assert result["segments"] == []
    assert "--ignore-config" in calls[0] and "--skip-download" in calls[0]
    assert calls[0][-2:] == ["--", youtube_url(URL)]


def test_subprocess_timeout_is_bounded():
    import sys

    with pytest.raises(RuntimeError, match="timed out"):
        run_command([sys.executable, "-c", "import time; time.sleep(10)"], Event(), 0.1, "Test")


def test_recognition_outage_retains_unexamined_passages(tmp_path):
    class LongMedia(FakeMedia):
        def inspect(self, payload, stop):
            return {"url": payload.url, "title": "Fictional set", "duration": 450, "segments": []}

        def duration(self, path, stop):
            return 450

    class OfflineRecognizer(FakeRecognizer):
        def recognize(self, path, stop):
            raise RuntimeError("Fictional outage")

    service = store(tmp_path, media=LongMedia(), recognizer=OfflineRecognizer())
    job = service.create(
        SetJobInput(
            url=URL,
            allow_audio_download=True,
            recognize=True,
            allow_recognition=True,
            analyze_models=False,
        )
    )
    done = wait(service, job["id"])
    assert done["status"] == "partial"
    assert len(done["segments"]) == 5
    assert sum(bool(s["recognition_errors"]) for s in done["segments"]) == 3
    assert done["warnings"] and done["segments"][-1]["end"] == 450


def test_local_recording_never_fetches_youtube(tmp_path):
    class LocalOnlyMedia(FakeMedia):
        def inspect(self, payload, stop):
            pytest.fail("local recording should not fetch metadata")

        def download(self, url, directory, stop):
            pytest.fail("local recording should not download")

    (tmp_path / "set.wav").write_bytes(b"fictional audio")
    service = store(tmp_path, media=LocalOnlyMedia())
    job = service.create(
        SetJobInput(
            url=URL,
            local_audio_path="set.wav",
            tracklist="00:00 Fictional A - A\n01:00 Fictional B - B",
        )
    )
    done = wait(service, job["id"])
    assert done["audio_source"] == "local_recording"
    assert done["segments"][0]["source"] == "provided_tracklist"
    assert (tmp_path / "set.wav").read_bytes() == b"fictional audio"


def test_media_failure_does_not_claim_report_completion(tmp_path):
    class BrokenMedia(FakeMedia):
        def download(self, url, directory, stop):
            raise RuntimeError("Fictional download failure")

    service = store(tmp_path, media=BrokenMedia())
    job = service.create(SetJobInput(url=URL, allow_audio_download=True))
    done = wait(service, job["id"])
    assert done["status"] == "failed" and done["error"] == "Fictional download failure"
    assert done["segments"] == []


def test_subprocess_cancellation_and_download_size_limit(tmp_path):
    import sys

    from playlist_optimizer.dj_set_service import Cancelled

    stop = Event()
    stop.set()
    with pytest.raises(Cancelled):
        run_command([sys.executable, "-c", "import time; time.sleep(10)"], stop, 5, "Test")
    with (tmp_path / "oversized.part").open("wb") as output:
        output.truncate(501 * 1024 * 1024)  # sparse, no large allocation
    with pytest.raises(RuntimeError, match="500 MB"):
        run_command(
            [sys.executable, "-c", "import time; time.sleep(10)"],
            Event(),
            5,
            "Test",
            download_directory=tmp_path,
        )


def test_rate_limit_stops_recognition_immediately_and_keeps_coverage(tmp_path):
    from playlist_optimizer.dj_set_service import RecognitionUnavailable

    class LimitedRecognizer(FakeRecognizer):
        calls = 0

        def recognize(self, path, stop):
            self.calls += 1
            raise RecognitionUnavailable("Shazam rate limited this scan. Try again later.")

    recognizer = LimitedRecognizer()
    service = store(tmp_path, recognizer=recognizer)
    job = service.create(
        SetJobInput(
            url=URL,
            allow_audio_download=True,
            recognize=True,
            allow_recognition=True,
            analyze_models=False,
        )
    )
    done = wait(service, job["id"])
    assert recognizer.calls == 1
    assert len(done["segments"]) == 2 and done["status"] == "partial"
    assert "rate limited" in done["warnings"][0]
    assert done["segments"][1]["source"] == "unidentified"


def test_download_rejects_missing_fragments_and_bounds_concurrency(monkeypatch, tmp_path):
    calls = []

    def command(args, *rest, **kwargs):
        calls.append((args, kwargs))
        (tmp_path / "source.m4a").write_bytes(b"fictional audio")
        return ""

    monkeypatch.setattr("playlist_optimizer.dj_set_service.run_command", command)
    monkeypatch.setattr("playlist_optimizer.dj_set_service.executable", lambda name: f"/bin/{name}")
    assert SetMedia().download(youtube_url(URL), tmp_path, Event()).name == "source.m4a"
    args, kwargs = calls[0]
    assert "--abort-on-unavailable-fragments" in args
    assert args[args.index("--concurrent-fragments") + 1] == "4"
    assert kwargs["download_directory"] == tmp_path


def test_processing_archive_reports_readiness_and_never_downloads(monkeypatch, tmp_path):
    monkeypatch.setattr(
        "playlist_optimizer.dj_set_service.run_command",
        lambda *a, **kw: json.dumps(
            {"title": "Fictional processing stream", "duration": 180, "live_status": "post_live"}
        ),
    )
    monkeypatch.setattr("playlist_optimizer.dj_set_service.executable", lambda name: f"/bin/{name}")
    source = SetMedia().inspect(SetInput(url=URL), Event())
    assert source["audio_ready"] is False and source["live_status"] == "post_live"

    class ProcessingMedia(FakeMedia):
        def inspect(self, payload, stop):
            return source

        def download(self, *args):
            pytest.fail("processing archives must be rejected before download")

    service = store(tmp_path, media=ProcessingMedia())
    done = wait(service, service.create(SetJobInput(url=URL, allow_audio_download=True))["id"])
    assert done["status"] == "failed"
    assert "still processing" in done["error"]
    assert done["source"]["audio_ready"] is False


def test_cooldown_rejects_job_before_any_media_access(tmp_path):
    class CoolingRecognizer(FakeRecognizer):
        def cooldown_seconds(self):
            return 123

    service = store(tmp_path, recognizer=CoolingRecognizer())
    with pytest.raises(HTTPException) as failure:
        service.create(
            SetJobInput(url=URL, allow_audio_download=True, recognize=True, allow_recognition=True)
        )
    assert failure.value.status_code == 429
    assert failure.value.headers == {"Retry-After": "123"}
    assert not service.list()
    # The provider's cooldown does not prevent independent local analysis.
    done = wait(service, service.create(SetJobInput(url=URL, allow_audio_download=True))["id"])
    assert done["segments"][0]["analysis"]["essentia"]["status"] == "complete"


@pytest.mark.parametrize(
    "candidate",
    [None, {"catalog_id": "fictional-id", "title": "Fictional song", "artist": "Fictional artist"}],
)
def test_recognition_cache_survives_restart_without_network(monkeypatch, tmp_path, candidate):
    from playlist_optimizer.dj_set_service import ShazamRecognizer

    settings = Settings(dj_set_cache_path=tmp_path)
    clip = tmp_path / "clip.wav"
    clip.write_bytes(b"fictional audio")
    calls = []

    def request(*args, **kwargs):
        calls.append(True)
        return json.dumps(candidate)

    monkeypatch.setattr("playlist_optimizer.dj_set_service.run_command", request)
    assert ShazamRecognizer(settings).recognize(clip, Event()) == candidate
    assert ShazamRecognizer(settings).recognize(clip, Event()) == candidate
    assert len(calls) == 1


def test_shazam_throttle_persists_without_caching_error_or_retrying(monkeypatch, tmp_path):
    from playlist_optimizer.dj_set_service import RecognitionUnavailable, ShazamRecognizer

    settings = Settings(dj_set_cache_path=tmp_path)
    clip = tmp_path / "clip.wav"
    clip.write_bytes(b"fictional audio")
    calls = []

    def request(*args, **kwargs):
        calls.append(True)
        return json.dumps({"error": "rate_limited", "retry_after_seconds": 120})

    monkeypatch.setattr("playlist_optimizer.dj_set_service.run_command", request)
    monkeypatch.setattr("playlist_optimizer.dj_set_service.time.time", lambda: 1000)
    with pytest.raises(RecognitionUnavailable, match="rate limited"):
        ShazamRecognizer(settings).recognize(clip, Event())
    restarted = ShazamRecognizer(settings)
    assert restarted.cooldown_seconds() == 120
    with pytest.raises(RecognitionUnavailable, match="cooling down"):
        restarted.recognize(clip, Event())
    assert len(calls) == 1
    assert not list(restarted.root.glob("sample-*.json"))
    monkeypatch.setattr("playlist_optimizer.dj_set_service.time.time", lambda: 1121)
    assert restarted.cooldown_seconds() == 0


def test_recognition_pacing_is_cancellable_across_instances(monkeypatch, tmp_path):
    from playlist_optimizer.dj_set_service import Cancelled, ShazamRecognizer

    settings = Settings(dj_set_cache_path=tmp_path)
    clip = tmp_path / "clip.wav"
    clip.write_bytes(b"fictional audio")
    monkeypatch.setattr("playlist_optimizer.dj_set_service.time.time", lambda: 1000)
    monkeypatch.setattr("playlist_optimizer.dj_set_service.run_command", lambda *a: "null")
    ShazamRecognizer(settings).recognize(clip, Event())
    clip.write_bytes(b"a different fictional excerpt")

    class StopWhileWaiting:
        def is_set(self):
            return False

        def wait(self, seconds):
            assert seconds == 5
            return True

    with pytest.raises(Cancelled):
        ShazamRecognizer(settings).recognize(clip, StopWhileWaiting())


def test_retry_after_header_supports_seconds_dates_and_fallback():
    from datetime import UTC, datetime, timedelta
    from email.utils import format_datetime

    from playlist_optimizer.dj_set_recognition_worker import retry_after_seconds

    assert retry_after_seconds("120") == 120
    assert retry_after_seconds(None) == retry_after_seconds("bad value") == 600
    date = format_datetime(datetime.now(UTC) + timedelta(seconds=120))
    assert 119 <= retry_after_seconds(date) <= 121
