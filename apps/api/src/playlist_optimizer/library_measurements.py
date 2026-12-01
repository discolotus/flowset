"""Persistent library-wide measurements and resumable analysis checkpoints."""

import sqlite3
from pathlib import Path

from playlist_optimizer.models import AudioFeatureProvenance, AudioFeatures, Track


def open_library_analysis(path: Path) -> sqlite3.Connection:
    db = sqlite3.connect(path, timeout=30)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("""CREATE TABLE IF NOT EXISTS catalog_analysis (
        library TEXT NOT NULL, path TEXT NOT NULL, backend TEXT NOT NULL,
        revision TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL,
        status TEXT NOT NULL, features TEXT, provenance TEXT, error TEXT,
        PRIMARY KEY (library, path, backend)
    )""")
    return db


def overlay_library_measurements(
    db: sqlite3.Connection, library: str, audio_path: Path, relative: str, track: Track
) -> Track:
    try:
        stat = audio_path.stat()
        row = db.execute(
            """SELECT features, provenance FROM catalog_analysis
               WHERE library=? AND path=? AND backend='essentia'
               AND status IN ('complete','partial') AND size=? AND mtime=?""",
            (library, relative, stat.st_size, stat.st_mtime_ns),
        ).fetchone()
        if row:
            return track.model_copy(
                update={
                    "audio_features": AudioFeatures.model_validate_json(row[0]),
                    "audio_feature_provenance": AudioFeatureProvenance.model_validate_json(row[1]),
                }
            )
    except (OSError, sqlite3.Error, ValueError):
        pass
    return track
