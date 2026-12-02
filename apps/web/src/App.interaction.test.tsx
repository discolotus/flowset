// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DemoPlaylist, RecipePreviewResponse, Track } from "./lib/types";
import type { SavedPlaylist } from "./lib/savedPlaylists";
import { WORKSPACE_STATE_STORAGE_KEY } from "./lib/workspaceState";

vi.mock("./components/DistributionChart", () => ({
  DistributionChart: ({ distribution }: { distribution: { parameter: string } }) => (
    <div aria-label={`${distribution.parameter} distribution`}>Chart</div>
  ),
  DistributionLegend: ({ parameter }: { parameter: string }) => (
    <span>Equal-width bins across observed {parameter}</span>
  ),
}));

import App from "./App";

const sharedTrack: Track = {
  id: "shared",
  name: "Shared Signal",
  artist: "Sequence QA Artist",
  album: "Fictional Fixture",
  duration_ms: 180_000,
  explicit: false,
  genres: ["fixture"],
  audio_features: { energy: 0.55, danceability: 0.72, tempo: 124, valence: 0.61 },
  audio_feature_provenance: { provider: "fixture" },
};

const uniqueTrack: Track = {
  ...sharedTrack,
  id: "unique",
  name: "Unique Signal",
  audio_features: { energy: 0.8, danceability: 0.4, tempo: 118, valence: 0.3 },
};

const localTrack: Track = {
  ...sharedTrack,
  id: "local-main-track",
  name: "Local Main Track",
  genres: [],
  audio_features: null,
  audio_feature_provenance: null,
};

const demoPlaylists: DemoPlaylist[] = [
  {
    id: "fixture-a",
    name: "Fixture A",
    description: "First fictional source",
    tracks: [sharedTrack, uniqueTrack],
    summary: {
      song_count: 2,
      duration_ms: 360_000,
      average_energy: 0.675,
      average_bpm: 121,
      average_danceability: 0.56,
      energy_range: [0.55, 0.8],
    },
  },
  {
    id: "fixture-b",
    name: "Fixture B",
    description: "Second fictional source with one duplicate",
    tracks: [sharedTrack],
    summary: {
      song_count: 1,
      duration_ms: 180_000,
      average_energy: 0.55,
      average_bpm: 124,
      average_danceability: 0.72,
      energy_range: [0.55, 0.55],
    },
  },
];

const previewRequests: Array<Record<string, unknown>> = [];
const playlistDiscoveryPaths: string[] = [];
const localPlaylistImportRequests: Array<Record<string, unknown>> = [];
let savedPlaylists: SavedPlaylist[] = [];
const storageValues = new Map<string, string>();
const testStorage: Storage = {
  get length() { return storageValues.size; },
  clear: () => storageValues.clear(),
  getItem: (key) => storageValues.get(key) ?? null,
  key: (index) => [...storageValues.keys()][index] ?? null,
  removeItem: (key) => { storageValues.delete(key); },
  setItem: (key, value) => { storageValues.set(key, value); },
};

function previewFor(request: Record<string, unknown>): RecipePreviewResponse {
  const inputPlaylists = request.input_playlists as Array<{ tracks: Track[] }>;
  const allTracks = inputPlaylists.flatMap(({ tracks }) => tracks);
  const uniqueTracks = [...new Map(allTracks.map((track) => [track.id, track])).values()]
    .sort((left, right) => (left.audio_features?.tempo ?? 0) - (right.audio_features?.tempo ?? 0));
  const distributionParameter = request.distribution_parameter as "energy";
  const requestedBinCount = request.distribution_bin_count as number;
  return {
    recipe_name: String(request.name),
    input_playlist_count: inputPlaylists.length,
    input_track_count: allTracks.length,
    deduplicated_track_count: uniqueTracks.length,
    duplicate_track_count: allTracks.length - uniqueTracks.length,
    distribution: {
      parameter: distributionParameter,
      requested_bin_count: requestedBinCount,
      minimum: 0.55,
      maximum: 0.8,
      bins: [{
        id: "energy-1",
        index: 0,
        label: "Fixture range",
        range: { minimum: 0.55, maximum: 0.8, maximum_inclusive: true },
        track_count: uniqueTracks.length,
        percentage: 100,
      }],
      unavailable_track_count: 0,
    },
    split_distributions: [],
    factorial_combination_count: 3,
    populated_combination_count: 1,
    empty_combination_count: 2,
    factor_unavailable_track_count: 0,
    outputs: [{
      id: "fixture-output",
      name: `${String(request.name)} — Fixture basis`,
      split_parameter: "energy",
      bin_index: 0,
      range: { minimum: 0.55, maximum: 0.8, maximum_inclusive: true },
      split_assignments: [{
        factor_index: 0,
        parameter: "energy",
        bin_id: "energy-1",
        bin_index: 0,
        label: "Fixture energy",
        range: { minimum: 0.55, maximum: 0.8, maximum_inclusive: true },
        unavailable: false,
      }],
      track_count: uniqueTracks.length,
      tracks: uniqueTracks,
      groups: [{
        id: "fixture-group",
        label: "Fixture danceability section",
        parameter: "danceability",
        bin_index: 0,
        range: { minimum: 0.4, maximum: 0.72, maximum_inclusive: true },
        start_index: 0,
        end_index_exclusive: uniqueTracks.length,
        track_count: uniqueTracks.length,
        tracks: uniqueTracks,
      }],
      summary: {
        song_count: uniqueTracks.length,
        duration_ms: uniqueTracks.reduce((sum, track) => sum + track.duration_ms, 0),
        average_energy: 0.675,
        average_bpm: 121,
        average_danceability: 0.56,
        energy_range: [0.55, 0.8],
      },
    }],
    warnings: [],
  };
}

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

beforeEach(() => {
  previewRequests.length = 0;
  playlistDiscoveryPaths.length = 0;
  localPlaylistImportRequests.length = 0;
  savedPlaylists = [];
  storageValues.clear();
  vi.spyOn(window, "scrollTo").mockImplementation(() => Promise.resolve());
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: testStorage,
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.includes("/api/v1/audio-features/providers")) {
      return jsonResponse({ providers: [{
        id: "reccobeats",
        display_name: "ReccoBeats",
        status: "available",
        requires_local_audio: false,
        detail: "Fixture provider boundary",
      }] });
    }
    if (path.includes("/api/v1/semantic/backends")) return jsonResponse([{
      id: "local-clap",
      display_name: "Local CLAP",
      model: "clap-v1",
      available: true,
      requires_local_audio: true,
      max_tracks: 20,
      max_labels: 1,
      max_embedding_batch: 20,
      capabilities: ["text_similarity"],
      detail: "Runs on loopback over authorized paths.",
    }]);
    if (path.includes("/api/v1/semantic/rank")) return jsonResponse({
      backend: {
        id: "local-clap",
        display_name: "Local CLAP",
        model: "clap-v1",
        available: true,
        requires_local_audio: true,
        max_tracks: 20,
        max_labels: 1,
        max_embedding_batch: 20,
        capabilities: ["text_similarity"],
      },
      score_key: "semantic:local-clap:clap-v1:focus",
      score_keys_by_normalized_label: { focus: "semantic:local-clap:clap-v1:focus" },
      results: [{
        track_id: localTrack.id,
        status: "complete",
        scores: [{
          key: "semantic:local-clap:clap-v1:focus",
          label: "focus",
          normalized_label: "focus",
          score: 0.75,
          provenance: { backend: "local-clap", model: "clap-v1" },
        }],
      }],
      missing_track_ids: [],
    });
    if (path.includes("/api/v1/demo/playlists")) return jsonResponse(demoPlaylists);
    if (path.includes("/api/v1/local-library/catalog")) {
      const batch = { tracks: [localTrack], local_audio_paths: { [localTrack.id]: "Audio/House/Local Main Track.mp3" } };
      const end = { tracks: [], local_audio_paths: {}, skipped: 0 };
      return new Response(`${JSON.stringify(batch)}\n${JSON.stringify(end)}\n`);
    }
    if (path.includes("/api/v1/local-library/folders")) {
      return jsonResponse({
        root_id: "fictitious-root",
        root_name: "Music",
        current_path: "",
        current_name: "Music",
        parent_path: null,
        folders: [],
      });
    }
    if (path === "/api/v1/saved-playlists") {
      if (init?.method === "POST") {
        const saved = { ...JSON.parse(String(init.body)), audio_available: true, created_at: "2026-12-01T12:00:00Z" } as SavedPlaylist;
        savedPlaylists.push(saved);
        return jsonResponse(saved);
      }
      return jsonResponse(savedPlaylists);
    }
    if (path.startsWith("/api/v1/saved-playlists/")) {
      const id = path.split("/").at(-1);
      if (init?.method === "PATCH") {
        const names = JSON.parse(String(init.body)) as { name: string };
        savedPlaylists = savedPlaylists.map((playlist) => playlist.id === id ? { ...playlist, name: names.name } : playlist);
        return jsonResponse(savedPlaylists.find((playlist) => playlist.id === id));
      }
      if (init?.method === "DELETE") {
        savedPlaylists = savedPlaylists.filter((playlist) => playlist.id !== id);
        return new Response(null, { status: 204 });
      }
    }
    if (path.includes("/api/v1/local-library/playlists")) {
      playlistDiscoveryPaths.push(path);
      return jsonResponse({
        root_name: "Music",
        search_path: "",
        search_name: "Music",
        playlists: [{
          path: "Playlists/2026/August/Main Set.m3u8",
          name: "Main Set",
          source_kind: "m3u8",
        }],
      });
    }
    if (path.includes("/api/v1/local-library/import")) {
      localPlaylistImportRequests.push(
        JSON.parse(String(init?.body)) as Record<string, unknown>,
      );
      return jsonResponse({
        source_kind: "m3u8",
        playlist: {
          id: "local-main-set",
          name: "Main Set",
          tracks: [localTrack],
        },
        local_audio_paths: {
          [localTrack.id]: "Audio/House/Local Main Track.mp3",
        },
        analysis_cache_directory: "Playlists/2026/August",
        cached_track_count: 0,
        skipped_files: [],
        warnings: [],
      });
    }
    if (path.includes("/api/v1/recipes/preview")) {
      const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
      previewRequests.push(request);
      return jsonResponse(previewFor(request));
    }
    throw new Error(`Unexpected request: ${path}`);
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  storageValues.clear();
});

async function openFixtureWorkspace(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Find & curate" }));
  await user.selectOptions(screen.getByLabelText("Search in"), "sources");
  await screen.findByRole("button", { name: /Demo playlists/ });
  await user.click(screen.getByRole("button", { name: /Demo playlists/ }));
  await screen.findByRole("heading", { name: /1 basis playlist/ }, { timeout: 2_000 });
}

function persistedSemanticRun(id: string, query: string, createdAt: string) {
  const scoreKey = `semantic:local-clap:clap-v1:${query}`;
  return {
    schemaVersion: 1,
    id,
    createdAt,
    completedAt: createdAt,
    durationMs: 0,
    kind: "text-ranking",
    status: "complete",
    backend: {
      id: "local-clap",
      display_name: "Local CLAP",
      model: "clap-v1",
      available: true,
      requires_local_audio: true,
      max_tracks: 20,
      max_labels: 3,
      max_embedding_batch: 20,
      capabilities: ["text_similarity"],
    },
    prompts: [query],
    scoreKeysByNormalizedLabel: { [query]: scoreKey },
    query,
    scoreKey,
    trackIds: [localTrack.id],
    trackSetFingerprint: "fnv1a32:run-source",
    sourceTrackSetFingerprint: "fnv1a32:workspace-source",
    trackSnapshots: [{ trackId: localTrack.id, name: localTrack.name, artist: localTrack.artist, album: localTrack.album, durationMs: localTrack.duration_ms }],
    results: [{ trackId: localTrack.id, status: "complete", scores: [{ key: scoreKey, label: query, normalized_label: query, score: 0.75, provenance: { backend: "local-clap", model: "clap-v1" } }] }],
    missingTrackIds: [],
    warnings: [],
  };
}

describe("App behavior", () => {
  it("opens discovery on the full library without importing a source playlist", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Find & curate" }));
    expect(screen.getByLabelText("Search in")).toHaveProperty("value", "library");
    await screen.findByText("1 track in your local library");
    expect(screen.queryByRole("button", { name: "Playlist files" })).toBeNull();
    expect(localPlaylistImportRequests).toEqual([]);

    await user.selectOptions(screen.getByLabelText("Search in"), "sources");
    expect(screen.getByRole("button", { name: "Playlist files" })).toBeTruthy();
  });

  it("preserves selected playlists and a customized recipe across Builder → Lab → Builder", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openFixtureWorkspace(user);
    expect(screen.getByLabelText("Combined source summary").textContent).toContain("2 sources");
    const recipeName = screen.getByRole("textbox", { name: "Output name" }) as HTMLInputElement;
    await user.click(screen.getByText("Advanced"));
    const histogramBins = screen.getByLabelText("Histogram bins") as HTMLSelectElement;
    await user.clear(recipeName);
    await user.type(recipeName, "Customized Audit Recipe");
    await user.selectOptions(histogramBins, "12");

    await user.click(screen.getByRole("button", { name: "Analysis tools" }));
    expect(await screen.findByRole("heading", { name: "Analysis tools" })).not.toBeNull();
    expect(screen.getAllByText("Demo fixture").length).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: "Find & curate" }));
    expect(screen.getByLabelText("Combined source summary").textContent).toContain("2 sources");
    expect((screen.getByRole("textbox", { name: "Output name" }) as HTMLInputElement).value).toBe("Customized Audit Recipe");
    await user.click(screen.getByText("Advanced"));
    expect((screen.getByLabelText("Histogram bins") as HTMLSelectElement).value).toBe("12");
  });

  it("runs every Analysis tools mode with fictional tracks, without sending audio to a model", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Analysis tools" }));
    await user.click(screen.getByRole("button", { name: "Demo tracks" }));
    await screen.findByRole("group", { name: "Tracks to analyze (2)" });
    await user.click(screen.getByRole("button", { name: "Clear track selection" }));
    await user.type(screen.getByRole("searchbox", { name: "Find tracks" }), "Shared");
    await user.click(screen.getByRole("button", { name: "Select all matches" }));
    expect(screen.getByRole("group", { name: "Tracks to analyze (1)" })).toBeTruthy();
    await user.clear(screen.getByRole("searchbox", { name: "Find tracks" }));
    await user.click(screen.getByRole("button", { name: "Select all matches" }));
    await user.click(screen.getByRole("button", { name: "Run prompt matrix" }));
    await screen.findByText(/2 ranked · 0 unavailable/);
    await user.click(screen.getByRole("button", { name: /^Compare with a track/ }));
    await user.click(screen.getByRole("button", { name: "Inspect nearest neighbors" }));
    await screen.findByRole("table", { name: "Nearest-neighbor results" });
    await user.click(screen.getByRole("button", { name: /^Explore sound groups/ }));
    await user.click(await screen.findByRole("button", { name: "Run embedding explorer" }));
    await screen.findByText("Coverage 2/2");
    await user.click(screen.getByRole("button", { name: /^Compare past searches/ }));
    await screen.findByRole("table", { name: "Side-by-side scalar run comparison" });
    await user.click(screen.getByRole("button", { name: "Promote selected winner" }));
    await screen.findByText(/score promoted/);
    const calls = vi.mocked(fetch).mock.calls.map(([input]) => String(input));
    expect(calls.some((url) => /\/semantic\/(rank|reference|embeddings)/.test(url))).toBe(false);
  });

  it("hydrates bounded recent Semantic Lab history and selects an older run", async () => {
    const user = userEvent.setup();
    storageValues.set(WORKSPACE_STATE_STORAGE_KEY, JSON.stringify({
      schemaVersion: 2,
      savedRecipes: [],
      recentLibraryRoots: [],
      lastMp3Export: null,
      semanticRuns: [
        persistedSemanticRun("newer-run", "newer focus", "2026-08-22T11:00:00.000Z"),
        persistedSemanticRun("older-run", "older warmth", "2026-08-22T10:00:00.000Z"),
      ],
    }));
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Analysis tools" }));
    expect(await screen.findByRole("heading", { name: "newer focus", level: 2 })).not.toBeNull();
    await user.selectOptions(screen.getByLabelText("Recent experiment run"), "older-run");
    expect(await screen.findByRole("heading", { name: "older warmth", level: 2 })).not.toBeNull();
    const persistedSourceRuns = storageValues.get(WORKSPACE_STATE_STORAGE_KEY);
    await user.click(screen.getByRole("button", { name: /^Compare past searches/ }));
    const comparisonSection = screen.getByRole("heading", { name: "Pin two scalar runs" }).closest("section");
    expect(comparisonSection).not.toBeNull();
    await user.selectOptions(screen.getByLabelText("Pinned left run"), "older-run");
    expect(within(comparisonSection!).getByRole("alert").textContent).toContain("two different completed runs");
    await user.selectOptions(screen.getByLabelText("Pinned left run"), "newer-run");
    await user.click(screen.getByRole("radio", { name: "Right" }));
    await user.click(screen.getByRole("button", { name: "Promote selected winner" }));
    expect(storageValues.get(WORKSPACE_STATE_STORAGE_KEY)).toBe(persistedSourceRuns);
  });

  it("discovers, imports, selects, and readies a playlist-file source", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Find & curate" }));
    await user.selectOptions(screen.getByLabelText("Search in"), "sources");
    const playlistFiles = await screen.findByRole("button", { name: "Playlist files" });
    expect(playlistFiles.getAttribute("aria-pressed")).toBe("false");
    await user.click(playlistFiles);
    expect(playlistFiles.getAttribute("aria-pressed")).toBe("true");

    await user.click(await screen.findByRole("button", { name: /Search.*Music/ }));
    const addPlaylist = await screen.findByRole("button", { name: "Add playlist" });
    expect(screen.getByTitle("Playlists/2026/August/Main Set.m3u8")).not.toBeNull();
    expect(playlistDiscoveryPaths).toEqual(["/api/v1/local-library/playlists?path="]);

    await user.click(addPlaylist);
    await waitFor(() => expect(localPlaylistImportRequests).toEqual([{
      source_path: "Playlists/2026/August/Main Set.m3u8",
      recursive: false,
      analyze_in_background: true,
    }]));

    const importedSources = await screen.findAllByRole("checkbox", { name: /Main Set/ });
    expect(importedSources).toHaveLength(2);
    expect(importedSources.every((source) => source.getAttribute("aria-checked") === "true")).toBe(true);
    const summary = screen.getByLabelText("Combined source summary");
    expect(summary.textContent).toContain("1 sources");
    expect(summary.textContent).toContain("1 input tracks");
    const analyze = screen.getByRole("button", { name: "Analyze selected tracks" });
    expect(analyze).toHaveProperty("disabled", false);
    await user.click(screen.getByRole("button", { name: "Change folder" }));
    expect(screen.getByLabelText("Combined source summary").textContent).toContain("1 sources");
    expect(screen.getAllByRole("checkbox", { name: /Main Set/ })).toHaveLength(2);
    expect(screen.getByRole("button", { name: /Search.*Music/ })).toBeTruthy();

    await user.click(await screen.findByRole("button", { name: "Save to My playlists" }));
    expect(savedPlaylists[0].tracks.map(({ track }) => track.id)).toEqual([localTrack.id]);
    await user.click(await screen.findByRole("button", { name: "View playlist" }));
    const saved = await screen.findByRole("list", { name: "Playlist tracks" });
    expect(within(saved).getByText(localTrack.name)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Rename" }));
    const name = screen.getByRole("textbox", { name: "Playlist name" });
    await user.clear(name);
    await user.type(name, "Saved fixture");
    await user.click(screen.getByRole("button", { name: "Save name" }));
    expect(await screen.findByRole("heading", { name: "Saved fixture" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /^Delete$/ }));
    await user.click(screen.getByRole("button", { name: "Delete playlist" }));
    expect(await screen.findByText(/Your playlists will appear here/)).toBeTruthy();
    expect(savedPlaylists).toEqual([]);
  });

  it("keeps Lab inference isolated until explicit recipe promotion", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Find & curate" }));
    await user.selectOptions(screen.getByLabelText("Search in"), "sources");
    await user.click(await screen.findByRole("button", { name: "Playlist files" }));
    await user.click(await screen.findByRole("button", { name: /Search.*Music/ }));
    await user.click(await screen.findByRole("button", { name: "Add playlist" }));
    await screen.findByLabelText("Combined source summary");
    await waitFor(() => expect(previewRequests.length).toBeGreaterThan(0));

    await user.click(screen.getByRole("button", { name: "Analysis tools" }));
    expect((await screen.findByRole("checkbox", { name: /Local Main Track/ }) as HTMLInputElement).checked).toBe(true);
    await user.type(screen.getByLabelText("Prompt 1"), "focus");
    const previewsBeforeRun = previewRequests.length;
    await user.click(screen.getByRole("button", { name: "Run prompt matrix" }));
    await screen.findByText(/Recipe unchanged/);
    expect(previewRequests).toHaveLength(previewsBeforeRun);
    expect(previewRequests.at(-1)).not.toHaveProperty("distribution_semantic_score_key");
    const persistedWorkspace = JSON.parse(storageValues.get(WORKSPACE_STATE_STORAGE_KEY) ?? "null");
    expect(persistedWorkspace.schemaVersion).toBe(2);
    expect(persistedWorkspace.semanticRuns[0]).toMatchObject({ query: "focus", trackSnapshots: [{ name: "Local Main Track" }] });
    expect(JSON.stringify(persistedWorkspace.semanticRuns[0])).not.toContain("Audio/House/Local Main Track.mp3");

    await user.click(screen.getByRole("button", { name: "Promote selected score to recipe" }));
    await waitFor(() => expect(previewRequests.at(-1)).toHaveProperty(
      "distribution_semantic_score_key",
      "semantic:local-clap:clap-v1:focus",
    ));
    const promotedTrack = (previewRequests.at(-1)?.input_playlists as Array<{ tracks: Track[] }>)[0].tracks[0];
    expect(promotedTrack.semantic_scores?.[0].score).toBe(0.75);
  });

  it("runs the visible source, deduplication, split, subgroup, scoped-sort, and output flow", async () => {
    const user = userEvent.setup();
    render(<App />);

    expect(screen.queryByRole("button", { name: /^Export/ })).toBeNull();
    await openFixtureWorkspace(user);

    const summary = screen.getByLabelText("Combined source summary");
    expect(summary.textContent).toContain("2 sources");
    expect(summary.textContent).toContain("3 input tracks");
    expect(summary.textContent).toContain("2 unique");
    expect(summary.textContent).toContain("1 duplicates removed");
    expect(screen.getByRole("note", { name: "Fixture measurement source" }).textContent)
      .toContain("ReccoBeats and Essentia are not queried");
    expect(screen.queryByText("Choose where musical measurements come from")).toBeNull();

    await waitFor(() => expect(previewRequests.length).toBeGreaterThan(0));
    const request = previewRequests.at(-1)!;
    expect(request.split_factors).toEqual([{ parameter: "energy", bin_count: 3 }]);
    expect(request.subgroup).toEqual({ parameter: "danceability", bin_count: 2 });
    expect(request.sort).toEqual({ parameter: "tempo", direction: "asc" });

    expect(screen.getByText("Night Drive Levels — Fixture basis")).not.toBeNull();
    expect(screen.getByText("Unique Signal")).not.toBeNull();
    expect(screen.getByText("Shared Signal")).not.toBeNull();
    expect(document.querySelector(".recipe-sentence")?.textContent)
      .toContain("sort inside each section by tempo (bpm) low to high");

    const advanced = screen.getByText("Advanced").closest("details");
    expect(advanced?.open).toBe(false);
    await user.click(screen.getByText("Advanced"));
    expect(advanced?.open).toBe(true);
    expect(within(advanced!).getByRole("combobox", { name: "Histogram bins" })).not.toBeNull();

    const exportButton = screen.getByRole("button", { name: "Export 1 playlist…" });
    expect(exportButton).not.toHaveProperty("disabled", true);
    await user.click(exportButton);
    expect(screen.getByRole("heading", { name: "Choose a destination" })).not.toBeNull();
    expect(screen.getAllByRole("button", { name: /^Configure / })).toHaveLength(5);
  });

  it("persists a saved recipe through save, rename, mutation, apply, reload, and delete", async () => {
    const user = userEvent.setup();
    const firstRender = render(<App />);
    await openFixtureWorkspace(user);

    const outputName = screen.getByRole("textbox", { name: "Output name" });
    await user.clear(outputName);
    await user.type(outputName, "Sequence QA reusable");
    await user.click(screen.getByRole("button", { name: "Save current recipe" }));
    await screen.findByRole("combobox", { name: "Recipe history" });

    const renameInput = screen.getByRole("textbox", { name: "Recipe name" });
    await user.clear(renameInput);
    await user.type(renameInput, "Sequence QA renamed");
    await user.click(screen.getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Recipe history" }).textContent)
      .toContain("Sequence QA renamed"));

    const levels = screen.getByRole("combobox", { name: "Levels" });
    await user.selectOptions(levels, "5");
    expect((levels as HTMLSelectElement).value).toBe("5");
    await user.click(screen.getByRole("button", { name: "Apply recipe" }));
    expect((screen.getByRole("combobox", { name: "Levels" }) as HTMLSelectElement).value).toBe("3");

    firstRender.unmount();
    render(<App />);
    await openFixtureWorkspace(user);
    const history = await screen.findByRole("combobox", { name: "Recipe history" });
    expect(history.textContent).toContain("Sequence QA renamed");
    await user.selectOptions(history, screen.getByRole("option", { name: "Sequence QA renamed" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Recipe history" })).toBeNull());
    expect(screen.getByText("No saved recipes yet.")).not.toBeNull();
  });
  it("uses real Essentia arousal for listening presets when energy is absent", async () => {
    const user = userEvent.setup();
    const originalFetch = fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await originalFetch(input, init);
      if (!String(input).includes("/local-library/import")) return response;
      const imported = await response.json();
      imported.playlist.tracks = [{ ...localTrack,
        audio_features: { arousal: 0.6, valence: 0.7, tempo: 125 },
        audio_feature_provenance: { provider: "essentia" },
      }];
      imported.cached_track_count = 1;
      return jsonResponse(imported);
    }));
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Find & curate" }));
    await user.selectOptions(screen.getByLabelText("Search in"), "sources");
    await user.click(await screen.findByRole("button", { name: "Playlist files" }));
    await user.click(await screen.findByRole("button", { name: /Search.*Music/ }));
    await user.click(await screen.findByRole("button", { name: "Add playlist" }));
    await screen.findAllByRole("checkbox", { name: /Main Set/ });
    await user.click(screen.getByRole("button", { name: /Build an energy journey/ }));
    await user.click(screen.getByRole("button", { name: "Preview energy journey" }));
    await waitFor(() => expect(previewRequests.at(-1)?.sort).toEqual({ parameter: "arousal", direction: "asc" }));
    expect(previewRequests.at(-1)?.distribution_parameter).toBe("arousal");
    expect(screen.getByText(/Uses Essentia arousal/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /Make mood crates/ }));
    await user.click(screen.getByRole("button", { name: "Preview mood crates" }));
    await waitFor(() => expect(previewRequests.at(-1)?.subgroup).toEqual({ parameter: "arousal", bin_count: 2 }));
    expect(previewRequests.at(-1)?.split_factors).toEqual([{ parameter: "valence", bin_count: 3 }]);
    expect(previewRequests.at(-1)?.sort).toEqual({ parameter: "tempo", direction: "asc" });
  });

  it("applies listening recipes through the existing preview pipeline without changing sources", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openFixtureWorkspace(user);
    const sources = previewRequests.at(-1)?.input_playlists;
    await user.click(screen.getByRole("button", { name: /Build an energy journey/ }));
    await user.click(screen.getByRole("button", { name: "Preview energy journey" }));
    await waitFor(() => expect(previewRequests.at(-1)?.sort).toEqual({ parameter: "energy", direction: "asc" }));
    expect(previewRequests.at(-1)?.split_factors).toEqual([]);
    expect(previewRequests.at(-1)?.subgroup).toBeNull();
    expect(previewRequests.at(-1)?.input_playlists).toEqual(sources);
    await user.click(screen.getByRole("button", { name: /Make mood crates/ }));
    await user.click(screen.getByRole("button", { name: "Preview mood crates" }));
    await waitFor(() => expect(previewRequests.at(-1)?.split_factors).toEqual([{ parameter: "valence", bin_count: 3 }]));
    expect(previewRequests.at(-1)?.subgroup).toEqual({ parameter: "energy", bin_count: 2 });
    expect(previewRequests.at(-1)?.sort).toEqual({ parameter: "tempo", direction: "asc" });
    expect(previewRequests.at(-1)?.input_playlists).toEqual(sources);
  });

});

it("incorporates another browser tab's saved recipes before the next local save", async () => {
  const user = userEvent.setup();
  render(<App />);
  await openFixtureWorkspace(user);
  await user.click(screen.getByRole("button", { name: "Save current recipe" }));
  const state = JSON.parse(storageValues.get(WORKSPACE_STATE_STORAGE_KEY)!);
  state.savedRecipes = [{ ...state.savedRecipes[0], id: "other-tab-recipe", name: "Other tab recipe" }];
  const serialized = JSON.stringify(state);
  storageValues.set(WORKSPACE_STATE_STORAGE_KEY, serialized);
  window.dispatchEvent(new StorageEvent("storage", { key: WORKSPACE_STATE_STORAGE_KEY, newValue: serialized }));
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Recipe history" }).textContent).toContain("Other tab recipe"));
  await user.click(screen.getByRole("button", { name: "Save current recipe" }));
  expect(JSON.parse(storageValues.get(WORKSPACE_STATE_STORAGE_KEY)!).savedRecipes.some((recipe: { id: string }) => recipe.id === "other-tab-recipe")).toBe(true);
});
