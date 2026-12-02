import { request } from "./api";
import type { Track } from "./types";

interface SavedTrack {
  track: Track;
  path: string;
}

export interface SavedPlaylist {
  id: string;
  name: string;
  root_id: string;
  created_at: string;
  tracks: SavedTrack[];
  audio_available: boolean;
}

const endpoint = "/api/v1/saved-playlists";
const headers = { "Content-Type": "application/json" };

export function listSavedPlaylists(signal: AbortSignal) {
  return request<SavedPlaylist[]>(endpoint, { signal });
}

export function createSavedPlaylist(
  rootId: string, name: string, tracks: readonly Track[], paths: Record<string, string>,
) {
  return request<SavedPlaylist>(endpoint, {
    method: "POST", headers,
    body: JSON.stringify({
      id: crypto.randomUUID(),
      root_id: rootId,
      name: name.trim().slice(0, 160),
      tracks: tracks.map((track) => ({ track, path: paths[track.id] })),
    }),
  });
}

export function renameSavedPlaylist(id: string, name: string) {
  return request<SavedPlaylist>(`${endpoint}/${id}`, {
    method: "PATCH", headers, body: JSON.stringify({ name }),
  });
}

export function deleteSavedPlaylist(id: string) {
  return request<void>(`${endpoint}/${id}`, { method: "DELETE" });
}
