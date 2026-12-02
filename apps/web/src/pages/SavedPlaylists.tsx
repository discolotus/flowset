import { useEffect, useState, type FormEvent } from "react";

import { localAudioPreviewUrl } from "../lib/api";
import { duration } from "../lib/format";
import {
  deleteSavedPlaylist, listSavedPlaylists, renameSavedPlaylist, type SavedPlaylist,
} from "../lib/savedPlaylists";

export function SavedPlaylists({ initialId, onBrowse, onCurate }: {
  initialId: string | null;
  onBrowse: () => void;
  onCurate: (playlist: SavedPlaylist) => void;
}) {
  const [playlists, setPlaylists] = useState<SavedPlaylist[]>([]);
  const [activeId, setActiveId] = useState(initialId);
  const [load, setLoad] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState<"rename" | "delete" | null>(null);
  const [name, setName] = useState("");
  const [previewId, setPreviewId] = useState<string | null>(null);
  const active = playlists.find(({ id }) => id === activeId);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    listSavedPlaylists(controller.signal).then((items) => {
      if (!controller.signal.aborted) setPlaylists(items);
    }).catch(() => {
      if (!controller.signal.aborted) setError("Could not load your saved playlists.");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [load]);

  function choose(id: string | null) {
    setActiveId(id);
    setEdit(null);
    setPreviewId(null);
    setError("");
    setFeedback("");
  }

  async function submitEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!active || !edit || busy) return;
    setBusy(true);
    setError("");
    setFeedback("");
    try {
      if (edit === "rename") {
        const renamed = await renameSavedPlaylist(active.id, name.trim());
        setPlaylists((items) => items.map((item) => item.id === renamed.id ? renamed : item));
        setFeedback(`Renamed to “${renamed.name}”.`);
        setEdit(null);
      } else {
        await deleteSavedPlaylist(active.id);
        setPlaylists((items) => items.filter(({ id }) => id !== active.id));
        choose(null);
        setFeedback(`Deleted “${active.name}”.`);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not update the playlist.");
    } finally {
      setBusy(false);
    }
  }

  return <div className="grid min-w-0 gap-6">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="font-display text-3xl font-semibold sm:text-4xl">My playlists</h1>
      <button type="button" className="secondary-button min-h-11" onClick={onBrowse}>Browse Library</button>
    </div>
    {loading && <p role="status">Loading saved playlists…</p>}
    {error && <div className="notice" role="alert">{error}{!active && <button type="button" className="secondary-button ml-2" onClick={() => setLoad((value) => value + 1)}>Retry</button>}</div>}
    {feedback && <p role="status" className="text-sm text-acid">{feedback}</p>}
    {!loading && !error && !playlists.length && <p className="text-sm text-mist/75">Select tracks in Library and tap Create playlist. Your playlists will appear here.</p>}
    {!active && playlists.length > 0 && <ul aria-label="Saved playlists" className="grid gap-2">
      {playlists.map((playlist) => <li key={playlist.id}>
        <button type="button" className="flex min-h-14 w-full flex-wrap items-center justify-between gap-x-4 rounded-lg border border-line p-3 text-left hover:border-acid/60" onClick={() => choose(playlist.id)}>
          <strong className="min-w-0 break-words">{playlist.name}</strong>
          <span className="text-sm text-mist/70">{playlist.tracks.length} {playlist.tracks.length === 1 ? "track" : "tracks"}</span>
        </button>
      </li>)}
    </ul>}
    {active && <section className="min-w-0 rounded-lg border border-line p-4" aria-labelledby="saved-playlist-title">
      <button type="button" className="secondary-button min-h-11" disabled={busy} onClick={() => choose(null)}>All playlists</button>
      <h2 id="saved-playlist-title" className="mt-4 break-words font-display text-2xl font-semibold">{active.name}</h2>
      <p className="mt-1 text-sm text-mist/70">{active.tracks.length} {active.tracks.length === 1 ? "track" : "tracks"}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" className="primary-button min-h-11" disabled={busy || !active.audio_available} onClick={() => onCurate(active)}>Curate a copy</button>
        <button type="button" className="secondary-button min-h-11" disabled={busy} onClick={() => { setName(active.name); setEdit("rename"); }}>Rename</button>
        <button type="button" className="secondary-button min-h-11" disabled={busy} onClick={() => setEdit("delete")}>Delete</button>
      </div>
      {edit && <form className="mt-4 rounded-lg border border-line p-3" onSubmit={submitEdit}>
        {edit === "rename" ? <label className="control-field"><span>Playlist name</span>
          <input value={name} maxLength={160} required onChange={(event) => setName(event.target.value)} />
        </label> : <p className="text-sm">Delete “{active.name}” from My playlists?</p>}
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="submit" className="primary-button min-h-11" disabled={busy || (edit === "rename" && !name.trim())}>
            {edit === "rename" ? "Save name" : "Delete playlist"}
          </button>
          <button type="button" className="secondary-button min-h-11" disabled={busy} onClick={() => setEdit(null)}>Cancel</button>
        </div>
      </form>}
      {!active.audio_available && <p className="mt-4 text-sm text-mist/75">Open this playlist’s music source to preview or curate its tracks.</p>}
      <ol aria-label="Playlist tracks" className="mt-4 divide-y divide-line">
        {active.tracks.map(({ track, path }, index) => <li key={track.id} className="grid gap-2 py-3">
          <div className="flex items-center gap-3">
            <span className="min-w-4 text-right text-xs text-mist/65">{index + 1}</span>
            <div className="min-w-0 flex-1 break-words"><strong className="text-sm">{track.name}</strong><p className="text-xs text-mist/65">{track.artist} · {duration(track.duration_ms)}</p></div>
            {active.audio_available && <button type="button" className="secondary-button min-h-11" aria-label={`${previewId === track.id ? "Close preview for" : "Preview"} ${track.name}`} onClick={() => setPreviewId(previewId === track.id ? null : track.id)}>
              {previewId === track.id ? "Close" : "Preview"}
            </button>}
          </div>
          {active.audio_available && previewId === track.id && <audio className="w-full" aria-label={`Audio for ${track.name}`} controls preload="none" src={localAudioPreviewUrl(path)} />}
        </li>)}
      </ol>
    </section>}
  </div>;
}
