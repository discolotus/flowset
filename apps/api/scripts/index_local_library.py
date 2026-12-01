#!/usr/bin/env python3
"""Build one Flowset model's library cache, resuming completed files on restart."""

import argparse
import fcntl
import json
import os
import subprocess
import sys
from contextlib import closing
from pathlib import Path

from playlist_optimizer.external_storage import (
    require_on_volume,
    require_volume,
    set_external_runtime,
)

MODELS = ("local-mert", "local-clap", "local-muq-mulan", "essentia")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--volume", type=Path, required=True)
    parser.add_argument("--library", type=Path, required=True)
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument(
        "--model",
        choices=("all", *MODELS),
        required=True,
    )
    parser.add_argument("--limit", type=int, help="Process only this many catalog tracks per run")
    args = parser.parse_args()
    volume = require_volume(args.volume)
    root = require_on_volume(volume, args.library).resolve(strict=True)
    state = require_on_volume(volume, args.state)
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    set_external_runtime(volume, state)
    os.environ.update(ESSENTIA_AUDIO_ROOT=str(root), SEMANTIC_AUDIO_ROOT=str(root))
    os.environ.setdefault("OMP_NUM_THREADS", "2")
    sys.dont_write_bytecode = True
    if args.model == "all":
        run_all(root, volume, state)
    else:
        index(root, volume, state, args.model, args.limit)


def run_all(root: Path, volume: Path, state: Path) -> None:
    """Run models one at a time in fresh processes to bound memory usage."""
    with (
        require_on_volume(volume, state / "index.log").open("a") as output,
        require_on_volume(volume, state / "index-errors.log").open("a") as errors,
    ):
        common = [
            sys.executable,
            "-B",
            "-u",
            __file__,
            "--volume",
            str(volume),
            "--library",
            str(root),
            "--state",
            str(state),
            "--model",
        ]
        results = []
        for engine in MODELS:
            require_volume(volume)
            results.append(
                subprocess.run([*common, engine], stdout=output, stderr=errors).returncode
            )
        print(json.dumps({"models": list(MODELS), "exit_codes": results}), file=output, flush=True)
    if any(results):
        raise SystemExit(1)


def index(root: Path, volume: Path, state: Path, engine: str, limit: int | None) -> None:
    from playlist_optimizer.api.router import _cached_backend_embeddings
    from playlist_optimizer.config import get_settings
    from playlist_optimizer.library_jobs import model_identity
    from playlist_optimizer.library_measurements import open_library_analysis
    from playlist_optimizer.local_library import stream_local_catalog
    from playlist_optimizer.models import AudioFeatureResolutionRequest, Track
    from playlist_optimizer.providers import get_audio_feature_provider_registry
    from playlist_optimizer.semantic import get_semantic_registry
    from playlist_optimizer.semantic_artifacts import PersistentSemanticArtifactStore
    from playlist_optimizer.semantic_embedding_cache import (
        EmbeddingInferenceCache,
        semantic_library_id,
    )

    settings = get_settings()
    library_id = semantic_library_id(root)
    semantic = engine != "essentia"
    backend = get_semantic_registry().get(engine) if semantic else None
    if semantic:
        if backend is None or settings.semantic_cache_path is None:
            raise RuntimeError("Configure the semantic checkpoint and persistent cache.")
        require_on_volume(volume, backend.checkpoint).resolve(strict=True)
        require_on_volume(volume, settings.semantic_cache_path)
        capabilities = backend.capabilities()
        if not capabilities.available:
            raise RuntimeError("The selected model is unavailable.")
        cache = EmbeddingInferenceCache(
            settings.semantic_embedding_cache_entries,
            PersistentSemanticArtifactStore(settings.semantic_cache_path),
            require_persistence=True,
        )
        revision = f"{capabilities.model}|{capabilities.embedding_representation}"
    else:
        if settings.essentia_model_dir is None:
            raise RuntimeError("Configure the external Essentia model directory.")
        require_on_volume(volume, settings.essentia_model_dir).resolve(strict=True)
        registry = get_audio_feature_provider_registry()
        revision = model_identity(engine)

    lock = require_on_volume(volume, state / f"{engine}.lock")
    db_path = require_on_volume(volume, state / "library-analysis.sqlite3")
    with lock.open("a") as guard, closing(open_library_analysis(db_path)) as db:
        fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
        counts = {"complete": 0, "partial": 0, "failed": 0, "resumed": 0, "catalog_skipped": 0}
        visited = 0
        print(json.dumps({"model": engine, "state": "running", **counts}), flush=True)
        for line in stream_local_catalog(root):
            batch = json.loads(line)
            counts["catalog_skipped"] = batch.get("skipped", 0)
            for value in batch["tracks"]:
                if limit is not None and visited >= limit:
                    break
                require_volume(volume)
                visited += 1
                relative = batch["local_audio_paths"][value["id"]]
                path = require_on_volume(volume, root / relative)
                stat = path.stat()
                key = (library_id, relative, engine, revision, stat.st_size, stat.st_mtime_ns)
                if db.execute(
                    """SELECT 1 FROM catalog_analysis WHERE library=? AND path=?
                    AND backend=? AND revision=? AND size=? AND mtime=? AND status='complete'""",
                    key,
                ).fetchone():
                    counts["resumed"] += 1
                    continue
                status, features, provenance, error = "complete", None, None, None
                try:
                    if semantic:
                        _cached_backend_embeddings(
                            [path], root, capabilities, backend, cache, settings
                        )
                    else:
                        track = Track.model_validate(value)
                        result = registry.resolve(
                            AudioFeatureResolutionRequest(
                                provider="essentia",
                                tracks=[track],
                                local_audio_paths={track.id: relative},
                            )
                        )
                        measured = result.tracks[0]
                        if (
                            measured.audio_features is None
                            or measured.audio_feature_provenance is None
                        ):
                            raise ValueError("Essentia returned no measurements")
                        features = measured.audio_features.model_dump_json()
                        provenance = measured.audio_feature_provenance.model_dump_json()
                        if any(
                            getattr(measured.audio_features, field) is None
                            for field in (
                                "arousal",
                                "valence",
                                "aggressiveness",
                                "party",
                                "relaxed",
                            )
                        ):
                            status = "partial"
                    after = path.stat()
                    if (stat.st_size, stat.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
                        raise ValueError("Audio changed during analysis")
                except (OSError, RuntimeError, TypeError, ValueError) as exc:
                    status, error = "failed", type(exc).__name__
                db.execute(
                    "INSERT OR REPLACE INTO catalog_analysis VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (*key, status, features, provenance, error),
                )
                db.commit()
                counts[status] += 1
                if visited <= 3 or visited % 100 == 0:
                    print(json.dumps({"model": engine, "state": "running", **counts}), flush=True)
                if counts["failed"] >= 10 and counts["complete"] + counts["resumed"] == 0:
                    raise RuntimeError(
                        "The first ten tracks failed. Check the model and the source files."
                    )
            if limit is not None and visited >= limit:
                break
        print(
            json.dumps({"model": engine, "state": "limited" if limit else "finished", **counts}),
            flush=True,
        )


if __name__ == "__main__":
    main()
