import type { SemanticBackendCapabilities, SemanticEmbeddingResponse, SemanticRankResponse, Track } from "../types";
import { normalizeSemanticPrompt } from "./prompts";
import { createTextRankingRun } from "./runs";

const representation = { layer: "fixture", pooling: "none", segment: "fictional_features" };
export const demoBackends: SemanticBackendCapabilities[] = [{
  id: "demo-analysis", model: "fictional-v1", display_name: "Demo fixture",
  available: true, requires_local_audio: false,
  capabilities: ["text_similarity", "reference_similarity", "embedding_extraction"],
  max_tracks: 100, max_labels: 8, max_embedding_batch: 20,
  default_representation: representation, supported_representations: [representation],
}];

function features(track: Track) {
  const value = track.audio_features;
  return [(value?.tempo ?? 120) / 200, value?.energy ?? 0.5,
    value?.danceability ?? 0.5, value?.valence ?? 0.5];
}

function likeness(left: number[], right: number[]) {
  const distance = Math.hypot(...left.map((value, i) => value - right[i]));
  return 1 - distance / Math.sqrt(left.length);
}

function descriptionTarget(label: string) {
  const calm = /calm|gentle|soft|warm|acoustic|hazy|slow/.test(label);
  const driving = /driving|fast|heavy|bass|hypnotic|energetic|dance/.test(label);
  const dark = /dark|moody|late.night/.test(label);
  const bright = /bright|happy|sunrise|upbeat/.test(label);
  return [calm ? .45 : driving ? .72 : .6, calm ? .3 : driving ? .86 : .6,
    calm ? .4 : driving ? .85 : .6, dark ? .25 : bright || calm ? .76 : .5];
}

export function demoRank(tracks: readonly Track[], labels: readonly string[], reference?: Track): SemanticRankResponse {
  const backend = demoBackends[0];
  const queries = labels.map((label) => {
    const normalized = normalizeSemanticPrompt(label);
    return { label, normalized, key: `${backend.id}:${reference?.id ?? "description"}:${normalized}`,
      values: reference ? features(reference) : descriptionTarget(normalized) };
  });
  return {
    backend, score_key: queries[0].key,
    score_keys_by_normalized_label: Object.fromEntries(queries.map(({ normalized, key }) => [normalized, key])),
    representation: reference ? representation : null, missing_track_ids: [],
    results: tracks.map((track) => ({
      track_id: track.id, status: "complete", scores: queries.map(({ label, normalized, key, values }) => ({
        label, normalized_label: normalized, key, score: likeness(features(track), values),
        provenance: { backend: backend.id, model: backend.model, representation: reference ? representation : null },
      })),
    })),
  };
}

export function demoEmbeddings(tracks: readonly Track[]): SemanticEmbeddingResponse {
  return {
    backend: demoBackends[0], representation: "fictional-features", dimension: 4, failed_track_ids: [],
    embeddings: tracks.map((track) => ({ track_id: track.id, status: "complete", values: features(track) })),
    cache: { hits: 0, misses: 0, deduplicated: 0, evictions: 0, entries: 0, capacity: 0 },
  };
}

export function exampleDemoRuns(tracks: readonly Track[]) {
  const examples = tracks.slice(0, 8);
  if (examples.length < 2) return [];
  return ["Dark driving bass", "Warm acoustic afternoon"].map((label, index) => {
    const timestamp = new Date(Date.UTC(2020, 0, 1, 0, index)).toISOString();
    return createTextRankingRun({
      id: `demo-example-${index}`, labels: [label], tracks: examples, sourceTrackIds: tracks.map(({ id }) => id),
      backend: demoBackends[0], response: demoRank(examples, [label]), createdAt: timestamp, completedAt: timestamp,
    });
  });
}
