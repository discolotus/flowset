import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as api from "../lib/djSets";
import { DjSets } from "./DjSets";
import type { SetJob } from "../lib/djSets";

const caps = { youtube: true, audio: true, recognition: true, models: [{ id: "local-mert", name: "MERT", available: false, detail: "Setup needed" }] };
const job: SetJob = {
  id: "test-job", url: api.EXAMPLE_SET_URL, title: "Fictional test set", created_at: "2026-10-23", status: "partial",
  phase: "Report ready", completed: 2, total: 2, warnings: [], audio_source: "youtube", duration: 180,
  settings: { recognize: true, analyze_models: true, sample_every_seconds: 90 },
  segments: [
    { id: "one", start: 0, end: 90, title: "Fictional song", artist: "Fictional artist", source: "shazam", catalog_id: "fake", observations: [20], recognition_errors: [], analysis: { "local-mert": { status: "unavailable", detail: "Test model unavailable" } } },
    { id: "two", start: 90, end: 180, title: "Unidentified passage", artist: "", source: "unidentified", catalog_id: null, observations: [], recognition_errors: [], analysis: {} },
  ],
  transitions: [{ from_id: "one", to_id: "two", at_seconds: 90, tempo: null, harmonic: null, feature_deltas: {}, similarities: { "local-clap": null, "local-muq-mulan": null, "local-mert": null } }],
};
beforeEach(() => {
  vi.spyOn(api, "getSetCapabilities").mockResolvedValue(caps);
  vi.spyOn(api, "listSetJobs").mockResolvedValue([]);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("keeps metadata lookup independent of audio download and recognition", async () => {
  const inspect = vi.spyOn(api, "inspectSet").mockResolvedValue({ url: api.EXAMPLE_SET_URL, title: "Fictional metadata", duration: 180, segments: [] });
  const start = vi.spyOn(api, "startSetJob").mockResolvedValue(job);
  render(<DjSets />);
  await waitFor(() => expect((screen.getByRole("button", { name: "Read public tracklist" }) as HTMLButtonElement).disabled).toBe(false));
  await userEvent.click(screen.getByRole("button", { name: "Read public tracklist" }));
  await screen.findByText(/No public timestamped tracklist found/);
  expect(inspect).toHaveBeenCalledWith(api.EXAMPLE_SET_URL, "");
  expect(start).not.toHaveBeenCalled();
  const run = screen.getByRole("button", { name: "Find songs & analyze set" }) as HTMLButtonElement;
  expect(run.disabled).toBe(true);
  await userEvent.click(screen.getByLabelText(/Download this public set/));
  expect(run.disabled).toBe(false);
  await userEvent.click(screen.getByLabelText(/Identify songs using Shazam/));
  await userEvent.click(run);
  await screen.findByRole("region", { name: "DJ set report" });
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ allow_audio_download: true, recognize: true, allow_recognition: true, analyze_models: true, sample_every_seconds: 90 }));
});

it("retains unknown passages, timestamp evidence, and unavailable model scores", async () => {
  vi.spyOn(api, "listSetJobs").mockResolvedValue([job]);
  vi.spyOn(api, "getSetJob").mockResolvedValue(job);
  render(<DjSets />);
  await screen.findByRole("heading", { name: "Fictional song" });
  expect(screen.getByRole("heading", { name: "Unidentified passage" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "00:00–01:30 ↗" }).getAttribute("href")).toContain("t=20");
  expect(screen.getByText(/1 matching sample/)).toBeTruthy();
  await userEvent.click(screen.getAllByText("All model statistics")[0]);
  expect(screen.getByText("Test model unavailable")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "How they mesh" }));
  expect(screen.getAllByText("Unavailable").length).toBe(5);
  expect(screen.getByText(/does not measure beat alignment/)).toBeTruthy();
});

it("reports service errors without creating a fabricated tracklist", async () => {
  vi.spyOn(api, "inspectSet").mockRejectedValue(new Error("Source unavailable"));
  render(<DjSets />);
  await waitFor(() => expect((screen.getByRole("button", { name: "Read public tracklist" }) as HTMLButtonElement).disabled).toBe(false));
  await userEvent.click(screen.getByRole("button", { name: "Read public tracklist" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Source unavailable");
  expect(screen.queryByRole("region", { name: "DJ set report" })).toBeNull();
});

it("disables recognition when the isolated runtime is missing", async () => {
  vi.mocked(api.getSetCapabilities).mockResolvedValue({ ...caps, recognition: false });
  render(<DjSets />);
  await screen.findByText(/make setup-dj-sets/);
  expect((screen.getByLabelText(/Identify songs using Shazam/) as HTMLInputElement).disabled).toBe(true);
});

it("reopens running work and cancels the backend job explicitly", async () => {
  const running = { ...job, status: "running" as const, phase: "Analyzing excerpt 1/2" };
  vi.mocked(api.listSetJobs).mockResolvedValue([running]);
  vi.spyOn(api, "getSetJob").mockResolvedValue(running);
  const stop = vi.spyOn(api, "cancelSetJob").mockResolvedValue({ ...job, status: "cancelled", phase: "Stopped" });
  render(<DjSets />);
  await screen.findByRole("button", { name: "Stop" });
  await userEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect(stop).toHaveBeenCalledWith("test-job");
  await screen.findByText("Stopped");
});

it("checks processing archives before download and can recheck readiness", async () => {
  const source = { url: api.EXAMPLE_SET_URL, title: "Fictional processing set", duration: 180, segments: [], audio_ready: false, live_status: "post_live" };
  const inspect = vi.spyOn(api, "inspectSet").mockResolvedValueOnce(source).mockResolvedValueOnce({ ...source, audio_ready: true, live_status: "was_live" });
  render(<DjSets />);
  await waitFor(() => expect((screen.getByRole("button", { name: "Read public tracklist" }) as HTMLButtonElement).disabled).toBe(false));
  await userEvent.click(screen.getByRole("button", { name: "Read public tracklist" }));
  await screen.findByText(/YouTube is still processing/);
  await userEvent.click(screen.getByLabelText(/Download this public set/));
  const run = screen.getByRole("button", { name: "Find songs & analyze set" }) as HTMLButtonElement;
  expect(run.disabled).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Recheck archive" }));
  await waitFor(() => expect(run.disabled).toBe(false));
  expect(inspect).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/YouTube is still processing/)).toBeNull();
});

it("allows a complete local recording when YouTube is processing", async () => {
  vi.spyOn(api, "inspectSet").mockResolvedValue({ url: api.EXAMPLE_SET_URL, title: "Fictional processing set", duration: 180, segments: [], audio_ready: false });
  render(<DjSets />);
  await waitFor(() => expect((screen.getByRole("button", { name: "Read public tracklist" }) as HTMLButtonElement).disabled).toBe(false));
  await userEvent.click(screen.getByRole("button", { name: "Read public tracklist" }));
  await screen.findByText(/YouTube is still processing/);
  await userEvent.click(screen.getByText("Tracklist, local recording & analysis settings"));
  await userEvent.type(screen.getByLabelText(/Optional local recording/), "Sets/complete.wav");
  expect((screen.getByRole("button", { name: "Find songs & analyze set" }) as HTMLButtonElement).disabled).toBe(false);
});

it("shows and refreshes the recognition cooldown without making a recognition request", async () => {
  vi.mocked(api.getSetCapabilities).mockResolvedValueOnce({ ...caps, recognition_retry_after: 120 });
  render(<DjSets />);
  await screen.findByText(/Shazam requested a cooldown/);
  await userEvent.click(screen.getByRole("button", { name: "Recheck recognition status" }));
  await waitFor(() => expect(screen.queryByText(/Shazam requested a cooldown/)).toBeNull());
});
