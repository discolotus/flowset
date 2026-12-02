import sqlite3
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field, StringConstraints, TypeAdapter

from playlist_optimizer.api.router import _require_loopback
from playlist_optimizer.config import Settings, get_settings
from playlist_optimizer.local_library import (
    local_library_root_id,
    local_library_track_id,
    resolve_local_audio_file,
)
from playlist_optimizer.models import Track

router = APIRouter(prefix="/api/v1/saved-playlists", dependencies=[Depends(_require_loopback)])
PlaylistName = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)
]
SettingsDependency = Annotated[Settings, Depends(get_settings)]


class SavedTrack(BaseModel):
    track: Track
    path: str = Field(min_length=1, max_length=4096)


class PlaylistNameRequest(BaseModel):
    name: PlaylistName


class CreateSavedPlaylist(PlaylistNameRequest):
    id: UUID
    root_id: str = Field(pattern="^[0-9a-f]{24}$")
    tracks: list[SavedTrack] = Field(min_length=1, max_length=5000)


class SavedPlaylist(BaseModel):
    id: UUID
    name: str
    root_id: str
    created_at: datetime
    tracks: list[SavedTrack]
    audio_available: bool


_TRACKS = TypeAdapter(list[SavedTrack])


def _active_root(settings: Settings) -> Path | None:
    root = settings.essentia_audio_root
    return root.resolve() if root is not None and root.is_dir() else None


def _database(settings: Settings) -> sqlite3.Connection:
    path = settings.flowset_saved_playlists_db
    anchor = settings.flowset_library_analysis_db or settings.semantic_cache_path
    if path is None and anchor is not None:
        path = anchor.with_name("saved-playlists.sqlite3")
    if path is None:
        raise HTTPException(503, "Playlist storage is unavailable.")
    if not path.parent.is_dir():
        # The deployment creates its configured state directory on the mounted volume.
        if settings.flowset_saved_playlists_db or settings.flowset_library_analysis_db:
            raise HTTPException(503, "Playlist storage is unavailable.")
        path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path)
    connection.row_factory = sqlite3.Row
    try:
        connection.execute("""CREATE TABLE IF NOT EXISTS saved_playlists (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, root_id TEXT NOT NULL,
            created_at TEXT NOT NULL, tracks TEXT NOT NULL
        )""")
    except sqlite3.Error:
        connection.close()
        raise
    return connection


def _read(row: sqlite3.Row, root_id: str | None) -> SavedPlaylist:
    return SavedPlaylist(
        id=row["id"], name=row["name"], root_id=row["root_id"], created_at=row["created_at"],
        tracks=_TRACKS.validate_json(row["tracks"]), audio_available=row["root_id"] == root_id,
    )


@router.get("")
def list_saved_playlists(settings: SettingsDependency, response: Response) -> list[SavedPlaylist]:
    root = _active_root(settings)
    root_id = local_library_root_id(root) if root else None
    response.headers["Cache-Control"] = "no-store"
    with closing(_database(settings)) as db:
        rows = db.execute("SELECT * FROM saved_playlists ORDER BY created_at DESC, id").fetchall()
    return [_read(row, root_id) for row in rows]


@router.post("", status_code=201)
def create_saved_playlist(
    payload: CreateSavedPlaylist, settings: SettingsDependency
) -> SavedPlaylist:
    root = _active_root(settings)
    if root is None or local_library_root_id(root) != payload.root_id:
        raise HTTPException(
            409, "The music source changed. Open the source and select the tracks again."
        )
    seen: set[str] = set()
    for entry in payload.tracks:
        try:
            relative = resolve_local_audio_file(root, entry.path).relative_to(root).as_posix()
        except (ValueError, OSError) as exc:
            raise HTTPException(
                422, "A selected audio file is unavailable in this music source."
            ) from exc
        if entry.path != relative or entry.track.id != local_library_track_id(relative):
            raise HTTPException(422, "A selected track does not match its audio file.")
        if relative in seen:
            raise HTTPException(422, "A selected track was included twice.")
        seen.add(relative)
    tracks = _TRACKS.dump_json(payload.tracks).decode()
    with closing(_database(settings)) as db, db:
        db.execute(
            "INSERT INTO saved_playlists VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
            (str(payload.id), payload.name, payload.root_id, datetime.now(UTC).isoformat(), tracks),
        )
        row = db.execute("SELECT * FROM saved_playlists WHERE id=?", (str(payload.id),)).fetchone()
        if row["root_id"] != payload.root_id or row["tracks"] != tracks:
            raise HTTPException(409, "That playlist ID is already in use.")
    return _read(row, payload.root_id)


@router.patch("/{playlist_id}")
def rename_saved_playlist(
    playlist_id: UUID, payload: PlaylistNameRequest, settings: SettingsDependency
) -> SavedPlaylist:
    root = _active_root(settings)
    root_id = local_library_root_id(root) if root else None
    with closing(_database(settings)) as db, db:
        update = db.execute(
            "UPDATE saved_playlists SET name=? WHERE id=?", (payload.name, str(playlist_id))
        )
        if not update.rowcount:
            raise HTTPException(404, "That playlist no longer exists.")
        row = db.execute("SELECT * FROM saved_playlists WHERE id=?", (str(playlist_id),)).fetchone()
    return _read(row, root_id)


@router.delete("/{playlist_id}", status_code=204)
def delete_saved_playlist(playlist_id: UUID, settings: SettingsDependency) -> Response:
    with closing(_database(settings)) as db, db:
        db.execute("DELETE FROM saved_playlists WHERE id=?", (str(playlist_id),))
    return Response(status_code=204)
