import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { LibraryDesk } from "./LibraryDesk";
import * as api from "../../lib/api";
import * as jobs from "../../lib/libraryJobs";
import * as persistence from "../../lib/libraryPersistence";
import type { LocalPlaylistImportResponse, Track } from "../../lib/types";
vi.mock("../../lib/libraryPersistence", () => ({
  readLibrary: vi.fn(),
  saveLibrary: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
function mount(count: number) {
  const tracks: Track[] = Array.from({ length: count }, (_, i) => ({
    id: String(i),
    name: `Track ${i}`,
    artist: "André Wurhme",
    album: "Test fixture",
    duration_ms: 180000,
    explicit: false,
    genres: [],
  }));
  const imported: LocalPlaylistImportResponse = {
    source_kind: "directory",
    playlist: { id: "fixture", name: "Fixture folder", tracks },
    local_audio_paths: Object.fromEntries(
      tracks.map((t) => [t.id, `${t.id}.mp3`]),
    ),
    analysis_cache_directory: "",
    cached_track_count: 0,
    skipped_files: [],
    warnings: [],
  };
  vi.spyOn(api, "browseLocalLibrary").mockResolvedValue({
    root_id: "test",
    root_name: "Fixture root",
    current_path: "",
    current_name: "Fixture root",
    folders: [],
  });
  vi.spyOn(api, "getSemanticCapabilities").mockResolvedValue([]);
  vi.spyOn(jobs, "getImportAnalysisPreference").mockResolvedValue({ enabled: true });
  vi.spyOn(jobs, "listLibraryJobs").mockResolvedValue([]);
  const create = vi.spyOn(jobs, "createLibraryJob").mockImplementation(async (job) => ({
    ...job, id: "full-job", status: "queued", model: "full", root_id: "test", created_at: "2026-12-02T01:00:00Z", completed: 0, total: job.tracks.length,
  }));
  vi.mocked(persistence.readLibrary).mockResolvedValue({ fixture: imported });
  const draft = vi.fn();
  const save = vi.fn().mockResolvedValue({ id: "saved", name: "Fixture playlist" });
  const view = vi.fn();
  render(<LibraryDesk visible onCurate={draft} onCreatePlaylist={save} onViewPlaylist={view} onTools={() => {}} />);
  return { create, draft, save, view, tracks, imported, user: userEvent.setup() };
}

it("queues previously loaded tracks and displays background measurements without reopening the folder", async () => {
  const { imported, tracks, user } = mount(1);
  const enabled = vi.spyOn(jobs, "setImportAnalysisPreference").mockResolvedValue({ enabled: false });
  const background = {
    id: "background-one", name: "Background · Fixture folder", backend: "full", automatic: true,
    status: "running", model: "full", labels: [], root_id: "test", created_at: "2026-12-01T12:00:00Z", completed: 1, total: 2,
  };
  const queue = vi.spyOn(jobs, "queueImportedTracks").mockImplementation(async () => {
    vi.mocked(jobs.listLibraryJobs).mockResolvedValue([background]);
    return { background_job_ids: [background.id], background_tracks_queued: 1 };
  });
  vi.spyOn(jobs, "readLibraryJob").mockResolvedValue({
    ...background, audio_paths: imported.local_audio_paths,
    results: { "0": { status: "complete", track: { ...tracks[0], audio_features: { tempo: 132 } } } },
  });

  const preference = await screen.findByRole("checkbox", { name: "Analyze new imports automatically" });
  expect(preference).toHaveProperty("checked", true);
  await user.click(preference);
  expect(enabled).toHaveBeenCalledWith(false);
  await user.click(screen.getByRole("button", { name: "Analyze loaded tracks" }));
  expect(queue).toHaveBeenCalledWith("test", imported);
  expect(await screen.findByText("1 track queued for background analysis.")).toBeTruthy();
  expect(await screen.findByText(/1 of 2 tracks processed/, {}, { timeout: 4000 })).toBeTruthy();
  expect(await within(screen.getByRole("table", { name: "Music library tracks" })).findByText("132.0")).toBeTruthy();
});
it("runs all features with the selected audio alone", async () => {
  const { create, tracks, user } = mount(1);
  await user.click(await screen.findByRole("button", { name: "Select all 1" }));
  await user.click(screen.getByRole("button", { name: "Analyze selection" }));
  expect(within(screen.getByRole("region", { name: "New analysis job" })).queryByRole("textbox")).toBeNull();
  expect(screen.queryByLabelText(/Descriptions/)).toBeNull();
  expect(screen.queryByLabelText("Reference song")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Start full analysis" }));
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    name: "Full analysis · 1 track", backend: "full", tracks, labels: [], reference_id: undefined,
  }));
  await user.click(screen.getByRole("button", { name: /^Jobs ·/ }));
  const ledger = screen.getByRole("region", { name: "Analysis jobs" });
  expect(within(ledger).getByText("Full analysis · 1 track")).toBeTruthy();
  expect(ledger.querySelector("time")?.dateTime).toBe("2026-12-02T01:00:00Z");
});
it("selects all 125 tracks beyond the visible page, narrows with fuzzy search, and hands off exactly the selection", async () => {
  const { draft, save, view, tracks, user } = mount(125);
  await user.click(
    await screen.findByRole("button", { name: "Select all 125" }),
  );
  expect(screen.getByText("125 selected")).toBeTruthy();
  expect(
    within(
      screen.getByRole("table", { name: "Music library tracks" }),
    ).getAllByRole("row"),
  ).toHaveLength(51);
  await user.click(screen.getByRole("button", { name: "Next track page" }));
  expect(screen.getByText("2 / 3")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Create playlist" }));
  const visibleOrder = [...tracks].sort((left, right) => left.name.localeCompare(right.name));
  expect(save).toHaveBeenCalledWith("test", expect.any(String), visibleOrder, expect.objectContaining({ "124": "124.mp3" }));
  expect(draft).not.toHaveBeenCalled();
  await user.click(await screen.findByRole("button", { name: "View playlist" }));
  expect(view).toHaveBeenCalledWith("saved");
  await user.click(screen.getByRole("button", { name: "Curate selection" }));
  expect(draft.mock.calls[0][0]).toHaveLength(125);
  await user.type(
    screen.getByRole("searchbox", { name: "Search library tracks" }),
    "andre wruhme",
  );
  expect(
    screen.getByRole("button", { name: "Select all matching 125" }),
  ).toBeTruthy();
  await user.click(screen.getByRole("checkbox", { name: "Fuzzy" }));
  expect(
    screen.getByRole("button", { name: "Select all matching 0" }),
  ).toBeTruthy();
});
