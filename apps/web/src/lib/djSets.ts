import { request } from "./api";

export const EXAMPLE_SET_URL = "https://www.youtube.com/watch?v=ubF2KCtsxY4";
export const SET_MODEL_IDS = ["essentia", "local-clap", "local-muq-mulan", "local-mert"] as const;
export const SET_MODEL_NAMES: Record<string, string> = { essentia: "Essentia", "local-clap": "CLAP", "local-muq-mulan": "MuQ-MuLan", "local-mert": "MERT" };
export interface SetModelResult {
  status: "complete" | "partial" | "unavailable" | "failed";
  model?: string;
  representation?: string;
  detail?: string;
  notes?: string[];
  features?: Record<string, number | null>;
  scores?: Record<string, number>;
  dimensions?: number;
  norm?: number;
  embedding?: number[];
}
export interface SetSegment {
  id: string; start: number; end: number; title: string; artist: string;
  source: "youtube_chapter" | "provided_tracklist" | "shazam" | "unidentified";
  catalog_id: string | null; observations: number[]; recognition_errors: string[];
  analysis: Partial<Record<typeof SET_MODEL_IDS[number], SetModelResult>> & { excerpt?: { start: number; duration: number } };
}
export interface SetSource {
  url: string; title: string; uploader?: string; duration: number; segments: SetSegment[];
  live_status?: string; audio_ready?: boolean;
}
export interface SetTransition {
  from_id: string; to_id: string; at_seconds: number;
  tempo: { from_bpm: number; to_bpm: number; raw_delta: number; octave_adjusted_delta: number; to_multiplier: number; pitch_shift_percent: number } | null;
  harmonic: { from_key: string; to_key: string; relation: string } | null;
  feature_deltas: Record<string, number>;
  similarities: Record<string, number | null>;
}
export interface SetJobSummary {
  id: string; title: string; url: string; created_at: string;
  status: "queued" | "running" | "complete" | "partial" | "failed" | "cancelled" | "interrupted";
  phase: string;
}
export interface SetJob extends SetJobSummary {
  source?: SetSource; duration?: number; completed: number; total: number;
  segments: SetSegment[]; transitions: SetTransition[]; warnings: string[]; error?: string;
  audio_source: string;
  settings: { recognize: boolean; analyze_models: boolean; sample_every_seconds: number };
}
export interface SetCapabilities {
  youtube: boolean; audio: boolean; recognition: boolean;
  recognition_retry_after?: number;
  models: { id: string; name: string; available: boolean; detail: string }[];
}
export interface SetJobInput {
  url: string; tracklist: string; local_audio_path?: string;
  allow_audio_download: boolean; recognize: boolean; allow_recognition: boolean;
  sample_every_seconds: number; analyze_models: boolean; labels: string[];
}
export const activeSetJob = (job: SetJobSummary) => job.status === "queued" || job.status === "running";
export function setTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
    .slice(total >= 3600 ? 0 : 1).map((n) => String(n).padStart(2, "0")).join(":");
}
export function setTimestampUrl(url: string, seconds: number): string {
  const parsed = new URL(url);
  parsed.searchParams.set("t", String(Math.floor(seconds)));
  return parsed.toString();
}
const post = <T,>(path: string, body: unknown) => request<T>(`/api/v1/dj-sets/${path}`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
}, { retryNetworkErrors: false });
export const getSetCapabilities = () => request<SetCapabilities>("/api/v1/dj-sets/capabilities");
export const inspectSet = (url: string, tracklist: string) => post<SetSource>("inspect", { url, tracklist });
export const listSetJobs = () => request<SetJobSummary[]>("/api/v1/dj-sets/jobs");
export const getSetJob = (id: string) => request<SetJob>(`/api/v1/dj-sets/jobs/${encodeURIComponent(id)}`);
export const startSetJob = (input: SetJobInput) => post<SetJob>("jobs", input);
export const cancelSetJob = (id: string) => post<SetJob>(`jobs/${encodeURIComponent(id)}/cancel`, {});
