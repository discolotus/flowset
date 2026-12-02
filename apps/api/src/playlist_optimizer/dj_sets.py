"""DJ set evidence and comparisons. Identification is separate from model similarity."""

import math
import re
from typing import Literal
from urllib.parse import parse_qs, urlparse

from pydantic import BaseModel, Field, field_validator, model_validator

from playlist_optimizer.models import AudioFeatures, Track
from playlist_optimizer.optimization.camelot import camelot_key, camelot_label
from playlist_optimizer.semantic import cosine_similarity

MAX_DURATION = 4 * 60 * 60
DEFAULT_LABELS = [
    "hypnotic repetitive electronic music",
    "driving energetic dance music",
    "warm melodic music",
    "dark tense music",
    "bright euphoric music",
    "percussive rhythmic music",
    "spacious atmospheric music",
    "music with prominent vocals",
]


def youtube_url(value: str) -> str:
    parsed = urlparse(value.strip())
    if parsed.scheme != "https" or parsed.username or parsed.password or parsed.port:
        raise ValueError("Use a public HTTPS YouTube video URL.")
    if parsed.hostname == "youtu.be":
        video_id = parsed.path.removeprefix("/")
    elif parsed.hostname in {"youtube.com", "www.youtube.com", "m.youtube.com"}:
        if parsed.path == "/watch":
            video_id = parse_qs(parsed.query).get("v", [""])[0]
        elif parsed.path.startswith(("/live/", "/shorts/", "/embed/")):
            video_id = parsed.path.split("/")[-1]
        else:
            video_id = ""
    else:
        video_id = ""
    if not re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id):
        raise ValueError("Use a single YouTube video, watch, live, or youtu.be URL.")
    return f"https://www.youtube.com/watch?v={video_id}"


class SetInput(BaseModel):
    url: str = Field(max_length=2048)
    tracklist: str = Field(default="", max_length=30000)

    _url = field_validator("url")(youtube_url)


class SetJobInput(SetInput):
    local_audio_path: str | None = Field(default=None, min_length=1, max_length=2000)
    allow_audio_download: bool = False
    recognize: bool = False
    allow_recognition: bool = False
    sample_every_seconds: int = Field(default=90, ge=30, le=300)
    analyze_models: bool = True
    labels: list[str] = Field(default_factory=lambda: list(DEFAULT_LABELS), max_length=20)

    @field_validator("labels")
    @classmethod
    def validate_labels(cls, values):
        normalized = list(dict.fromkeys(" ".join(v.split()) for v in values))
        if any(not v or len(v) > 100 for v in normalized):
            raise ValueError("Descriptions must contain 1–100 characters.")
        return normalized

    @model_validator(mode="after")
    def consent(self):
        if not self.local_audio_path and not self.allow_audio_download:
            raise ValueError("Allow downloading the public set audio or provide a local recording.")
        if self.recognize and not self.allow_recognition:
            raise ValueError("Song recognition needs permission to send fingerprints to Shazam.")
        if not self.recognize and not self.analyze_models:
            raise ValueError("Choose song recognition or local model analysis.")
        return self


class SetSegment(BaseModel):
    id: str
    start: float
    end: float
    title: str = "Unidentified passage"
    artist: str = ""
    source: Literal["youtube_chapter", "provided_tracklist", "shazam", "unidentified"]
    catalog_id: str | None = None
    observations: list[float] = Field(default_factory=list)
    recognition_errors: list[str] = Field(default_factory=list)
    analysis: dict = Field(default_factory=dict)


def parse_tracklist(text: str, duration: float, source="provided_tracklist") -> list[SetSegment]:
    entries = []
    for line in text.splitlines():
        match = re.match(r"^\s*\[?(\d{1,3}:\d{2}(?::\d{2})?)\]?\s*[-–—|]?\s+(.+?)\s*$", line)
        if not match:
            continue
        parts = [int(p) for p in match[1].split(":")]
        if any(p >= 60 for p in parts[1:]):
            raise ValueError("Tracklist seconds and minutes in HH:MM:SS must be below 60.")
        timestamp = sum(p * 60**i for i, p in enumerate(reversed(parts)))
        if timestamp >= duration:
            raise ValueError("A tracklist timestamp falls outside the recording.")
        if entries and timestamp <= entries[-1][0]:
            raise ValueError("Tracklist timestamps must be unique and strictly increasing.")
        entries.append((timestamp, match[2][:500]))
    if text.strip() and not entries:
        raise ValueError("Use one track per line: 00:00 Artist - Title (or HH:MM:SS).")
    if len(entries) > 500:
        raise ValueError("A set can contain at most 500 tracklist entries.")
    segments = []
    if entries and entries[0][0] > 0:
        segments.append(SetSegment(id="intro", start=0, end=entries[0][0], source="unidentified"))
    for index, (start, title) in enumerate(entries):
        artist, separator, name = title.partition(" - ")
        segments.append(
            SetSegment(
                id=f"track-{index}",
                start=start,
                end=entries[index + 1][0] if index + 1 < len(entries) else duration,
                title=name if separator else title,
                artist=artist if separator else "",
                source=source,
            )
        )
    return segments


def metadata_segments(info: dict, tracklist: str = "") -> list[SetSegment]:
    duration = info.get("duration")
    if not isinstance(duration, (int, float)) or not math.isfinite(duration):
        raise ValueError(
            "This video has no finite duration. Try again after the live set finishes."
        )
    if info.get("is_live") or duration <= 0 or duration > MAX_DURATION:
        raise ValueError("Choose a finished set between 1 second and 4 hours long.")
    if tracklist.strip():
        return parse_tracklist(tracklist, duration)
    chapters = info.get("chapters") or []
    if chapters:
        text = "\n".join(
            f"{int(c['start_time']) // 3600:02}:{int(c['start_time']) // 60 % 60:02}:"
            f"{int(c['start_time']) % 60:02} {c.get('title', 'Untitled chapter')}"
            for c in chapters
        )
        return parse_tracklist(text, duration, "youtube_chapter")
    # A description may have timestamps even when the extractor has no chapter array.
    description = info.get("description") or ""
    if re.search(r"(?m)^\s*\[?\d{1,3}:\d{2}\b", description):
        return parse_tracklist(description, duration, "youtube_chapter")
    return []


def sample_segments(duration: float, step: int) -> list[SetSegment]:
    return [
        SetSegment(
            id=f"sample-{start}",
            start=start,
            end=min(start + step, duration),
            source="unidentified",
        )
        for start in range(0, math.ceil(duration), step)
    ]


def merge_recognitions(segments: list[SetSegment]) -> list[SetSegment]:
    """Only merge consecutive positive identities; unknowns never bridge matching songs."""
    result: list[SetSegment] = []
    for segment in segments:
        if (
            result
            and segment.catalog_id
            and result[-1].catalog_id == segment.catalog_id
            and result[-1].end == segment.start
        ):
            result[-1].end = segment.end
            result[-1].observations.extend(segment.observations)
            result[-1].recognition_errors.extend(segment.recognition_errors)
        else:
            result.append(segment.model_copy(deep=True))
    return result


def excerpt_window(segment: SetSegment) -> tuple[float, float]:
    length = min(30.0, segment.end - segment.start)
    # A recognized sample is better evidence than an arbitrary midpoint of a merged interval.
    anchor = (
        segment.observations[len(segment.observations) // 2]
        if segment.observations
        else (segment.start + (segment.end - segment.start - length) / 2)
    )
    return max(segment.start, min(anchor, segment.end - length)), length


def _key(features: dict):
    if not features:
        return None
    track = Track(
        id="excerpt",
        name="Excerpt",
        artist="",
        album="",
        duration_ms=30000,
        audio_features=AudioFeatures.model_validate(features),
    )
    return camelot_key(track), camelot_label(track)


def compare_segments(left: SetSegment, right: SetSegment) -> dict:
    a = left.analysis.get("essentia", {}).get("features") or {}
    b = right.analysis.get("essentia", {}).get("features") or {}
    deltas = {
        key: b[key] - a[key]
        for key in a
        if key in b
        if key not in {"key", "mode", "time_signature"}
        and a[key] is not None
        and b[key] is not None
    }
    bpm = a.get("tempo")
    next_bpm = b.get("tempo")
    tempo = None
    if bpm and next_bpm:
        factor = min((0.5, 1.0, 2.0), key=lambda f: abs(next_bpm * f - bpm))
        tempo = {
            "from_bpm": bpm,
            "to_bpm": next_bpm,
            "raw_delta": next_bpm - bpm,
            "octave_adjusted_delta": next_bpm * factor - bpm,
            "to_multiplier": factor,
            "pitch_shift_percent": (bpm / next_bpm - 1) * 100,
        }
    harmonic = None
    ka, kb = _key(a), _key(b)
    if ka and kb and ka[1] and kb[1]:
        (an, al), (bn, bl) = ka[0], kb[0]
        distance = min(abs(an - bn), 12 - abs(an - bn))
        relation = (
            "same key"
            if an == bn and al == bl
            else "relative major/minor"
            if an == bn
            else "neighboring Camelot key"
            if distance == 1 and al == bl
            else "non-adjacent Camelot keys"
        )
        harmonic = {"from_key": ka[1], "to_key": kb[1], "relation": relation}
    similarities = {}
    for backend in ("local-clap", "local-muq-mulan", "local-mert"):
        x, y = left.analysis.get(backend, {}), right.analysis.get(backend, {})
        score = None
        if (
            x.get("embedding")
            and y.get("embedding")
            and x.get("model") == y.get("model")
            and x.get("representation") == y.get("representation")
            and len(x["embedding"]) == len(y["embedding"])
            and any(x["embedding"])
            and any(y["embedding"])
        ):
            score = cosine_similarity(x["embedding"], y["embedding"])
        similarities[backend] = score
    return {
        "from_id": left.id,
        "to_id": right.id,
        "at_seconds": right.start,
        "tempo": tempo,
        "harmonic": harmonic,
        "feature_deltas": deltas,
        "similarities": similarities,
    }
