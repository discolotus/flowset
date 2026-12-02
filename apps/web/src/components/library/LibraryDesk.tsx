import { useEffect, useMemo, useRef, useState } from "react";
import {
  MagnifyingGlass,
  MusicNotes,
  Play,
  Pause,
  CaretLeft,
  CaretRight,
  X,
  Sliders,
  ListChecks,
} from "@phosphor-icons/react";
import {
  browseLocalLibrary,
  importLocalPlaylist,
  localAudioPreviewUrl,
  getSemanticCapabilities,
} from "../../lib/api";
import { camelot, duration, runtime } from "../../lib/format";
import { searchScore } from "../../lib/librarySearch";
import {
  createLibraryJob,
  listLibraryJobs,
  readLibraryJob,
  controlLibraryJob,
  getImportAnalysisPreference,
  setImportAnalysisPreference,
  queueImportedTracks,
  rankedJobIds,
  combineJobIds,
  type LibraryJob,
} from "../../lib/libraryJobs";
import { readLibrary, saveLibrary } from "../../lib/libraryPersistence";
import type {
  Track,
  LocalLibraryBrowseResponse,
  LocalLibraryFolder,
  LocalPlaylistImportResponse,
  SemanticBackendCapabilities,
} from "../../lib/types";
import { LibraryFolders } from "./LibraryFolders";
import "./library.css";

const PAGE = 50;
const names: Record<string, string> = {
  full: "Full analysis",
  "local-clap": "CLAP",
  "local-muq-mulan": "MuQ-MuLan",
  "local-mert": "MERT",
  essentia: "Essentia",
};
const measurementJob = (job: LibraryJob | null) =>
  job?.backend === "essentia" || job?.backend === "full";
const numeric = (value: number | null | undefined, digits = 2) =>
  value == null ? "—" : value.toFixed(digits);
const active = (j: LibraryJob) =>
  ["queued", "running", "stopping"].includes(j.status);
const queuedAnalysisMessage = (count: number) =>
  `${count} ${count === 1 ? "track" : "tracks"} queued for background analysis.`;
function scoreKeys(job: LibraryJob | null) {
  return [
    ...new Map(
      Object.values(job?.results ?? {}).flatMap((r) =>
        (r.scores ?? []).map((s) => [s.key, s.label] as const),
      ),
    ).entries(),
  ];
}

export function LibraryDesk({
  visible,
  onCurate,
  onCreatePlaylist,
  onViewPlaylist,
  onTools,
  onFindSimilar,
  onLoadedTracksChange,
}: {
  visible: boolean;
  onCurate: (
    tracks: Track[],
    paths: Record<string, string>,
    name: string,
  ) => void;
  onCreatePlaylist: (rootId: string, name: string, tracks: Track[], paths: Record<string, string>) => Promise<{ id: string; name: string }>;
  onViewPlaylist: (id: string) => void;
  onTools: (tracks?: Track[], paths?: Record<string, string>) => void;
  onFindSimilar?: (track: Track) => void;
  onLoadedTracksChange?: (tracks: Track[]) => void;
}) {
  const [root, setRoot] = useState<LocalLibraryBrowseResponse | null>(null);
  const [selectionAction, setSelectionAction] = useState<"save" | "curate" | null>(null);
  const [savedSelection, setSavedSelection] = useState<{ id: string; name: string } | null>(null);
  const [imports, setImports] = useState<
    Record<string, LocalPlaylistImportResponse>
  >({});
  const [automaticEnabled, setAutomaticEnabled] = useState<boolean | null>(null);
  const [updatingAutomatic, setUpdatingAutomatic] = useState(false);
  const [queueingLoaded, setQueueingLoaded] = useState(false);
  const [automaticMessage, setAutomaticMessage] = useState("");
  const [backgroundMeasurements, setBackgroundMeasurements] = useState<Record<string, {
    path: string; track: Track; jobId: string; jobCreatedAt: string;
  }>>({});
  const appliedBackgroundProgress = useRef(new Map<string, number>());
  const effectiveImports = useMemo(() => Object.fromEntries(Object.entries(imports).map(([path, source]) => [path, {
    ...source,
    playlist: { ...source.playlist, tracks: source.playlist.tracks.map((track) => {
      const result = backgroundMeasurements[track.id];
      return result && result.path === source.local_audio_paths[track.id] && source.background_job_ids?.includes(result.jobId)
        ? { ...track, audio_features: result.track.audio_features, audio_feature_provenance: result.track.audio_feature_provenance }
        : track;
    }) },
  }])), [imports, backgroundMeasurements]);
  useEffect(() => {
    onLoadedTracksChange?.(Object.values(effectiveImports).flatMap(({ playlist }) => playlist.tracks));
  }, [effectiveImports, onLoadedTracksChange]);
  const [folderSelection, setFolderSelection] = useState(new Set<string>());
  const [current, setCurrent] = useState<string | null>(null);
  const [location, setLocation] = useState<LocalLibraryBrowseResponse | null>(
    null,
  );
  const [loading, setLoading] = useState("");
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [fuzzy, setFuzzy] = useState(true);
  const [selected, setSelected] = useState(new Set<string>());
  const [focused, setFocused] = useState<Track | null>(null);
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState("name");
  const [descending, setDescending] = useState(false);
  const [view, setView] = useState<"library" | "results">("library");
  const [composer, setComposer] = useState(false);
  const [backend, setBackend] = useState("full");
  const [capabilities, setCapabilities] = useState<
    SemanticBackendCapabilities[]
  >([]);
  const [prompts, setPrompts] = useState(
    "Minimal techno with deep rolling bass\nComplex syncopated bass groove",
  );
  const [reference, setReference] = useState("");
  const [jobs, setJobs] = useState<LibraryJob[]>([]);
  const trackedBackgroundJobs = useMemo(() => new Set(
    Object.values(imports).flatMap((source) => source.background_job_ids ?? []),
  ), [imports]);
  const activeBackgroundJobs = jobs.filter((job) => job.automatic && root?.root_id === job.root_id.slice(0, 24) && active(job));
  const [left, setLeft] = useState<LibraryJob | null>(null),
    [right, setRight] = useState<LibraryJob | null>(null);
  const [leftKey, setLeftKey] = useState(""),
    [rightKey, setRightKey] = useState("");
  const [top, setTop] = useState(100);
  const [combine, setCombine] = useState<"both" | "either" | "exclude">("both");
  const [combining, setCombining] = useState(false);
  const [resultLoading, setResultLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [playerError, setPlayerError] = useState("");
  const audio = useRef<HTMLAudioElement>(null),
    lastSelection = useRef<string | null>(null),
    importBusy = useRef(false);
  const requestRevision = useRef(0),
    jobRevision = useRef(0),
    saveQueue = useRef(Promise.resolve());
  useEffect(() => {
    let cancelled = false;
    void browseLocalLibrary()
      .then(async (value) => {
        if (cancelled) return;
        setRoot(value);
        setLocation(value);
        try {
          const saved = await readLibrary(value.root_id ?? value.root_name);
          if (!cancelled) {
            setImports(saved);
            setFolderSelection(new Set(Object.keys(saved)));
          }
        } catch {
          if (!cancelled)
            setError(
              "Saved library could not be read. You can reload folders.",
            );
        }
      })
      .catch((e) => !cancelled && setError(String(e)));
    void getSemanticCapabilities()
      .then(setCapabilities)
      .catch(() => {});
    void getImportAnalysisPreference().then(({ enabled }) => {
      if (!cancelled) setAutomaticEnabled(enabled);
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    for (const job of jobs) {
      if (!job.automatic || job.root_id.slice(0, 24) !== root?.root_id ||
          !trackedBackgroundJobs.has(job.id) || !job.completed ||
          job.completed === appliedBackgroundProgress.current.get(job.id)) continue;
      appliedBackgroundProgress.current.set(job.id, job.completed);
      void readLibraryJob(job.id).then((details) => {
        if (details.stale || appliedBackgroundProgress.current.get(job.id) !== job.completed) return;
        const measured = Object.entries(details.results ?? {}).flatMap(([id, result]) => {
          const path = details.audio_paths?.[id];
          return result.track?.audio_features && path ? [{ id, path, track: result.track }] : [];
        });
        if (!measured.length) return;
        setBackgroundMeasurements((current) => {
          const next = { ...current };
          for (const { id, path, track } of measured) {
            if (!next[id] || next[id].jobCreatedAt <= job.created_at) {
              next[id] = { path, track, jobId: job.id, jobCreatedAt: job.created_at };
            }
          }
          return next;
        });
      }).catch(() => {
        if (appliedBackgroundProgress.current.get(job.id) === job.completed) {
          appliedBackgroundProgress.current.delete(job.id);
        }
      });
    }
  }, [jobs, trackedBackgroundJobs, root?.root_id]);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const value = await listLibraryJobs();
        if (!cancelled) setJobs(value);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
      if (!cancelled) timer = setTimeout(() => void poll(), 2500);
    }
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);
  function persist(next: Record<string, LocalPlaylistImportResponse>) {
    if (!root) return;
    saveQueue.current = saveQueue.current
      .catch(() => {})
      .then(() => saveLibrary(root.root_id ?? root.root_name, next))
      .catch(() =>
        setError(
          "Library is available this session, but browser storage could not save it.",
        ),
      );
  }
  async function openFolder(folder: LocalLibraryFolder, refresh = false) {
    if (importBusy.current) {
      setError("Wait for the current folder read to finish.");
      return;
    }
    const rev = ++requestRevision.current;
    setLoading(`Reading ${folder.name}…`);
    setError("");
    importBusy.current = true;
    try {
      const loc = await browseLocalLibrary(folder.path);
      if (rev !== requestRevision.current) return;
      setLocation(loc);
      setCurrent(folder.path);
      setView("library");
      setQuery("");
      setPage(0);
      // The root is navigation-only. Loading all descendants is always an explicit action.
      if (folder.path === "") {
        return;
      }
      const value =
        (!refresh && imports[folder.path]) ||
        (await importLocalPlaylist({ sourcePath: folder.path, analyzeInBackground: true }));
      if (rev !== requestRevision.current) return;
      const next = { ...imports, [folder.path]: value };
      setImports(next);
      persist(next);
      setFolderSelection((old) => new Set(old).add(folder.path));
      setSelected(new Set(value.playlist.tracks.map((t) => t.id)));
      if (value.background_tracks_queued) {
        setAutomaticMessage(queuedAnalysisMessage(value.background_tracks_queued));
      }
      if (value.warnings.length) setError(value.warnings.join(" "));
    } catch (e) {
      setError(String(e));
    } finally {
      importBusy.current = false;
      setLoading("");
    }
  }
  async function loadChildren() {
    if (!location || importBusy.current) return;
    importBusy.current = true;
    setError("");
    let next = { ...imports };
    const loaded = new Set(folderSelection);
    try {
      for (const f of location.folders) {
        setLoading(`Loading ${f.name}…`);
        if (!next[f.path])
          next = {
            ...next,
            [f.path]: await importLocalPlaylist({ sourcePath: f.path, analyzeInBackground: true }),
          };
        loaded.add(f.path);
        setImports(next);
        setFolderSelection(new Set(loaded));
      }
      persist(next);
      setCurrent(null);
      setSelected(
        new Set(
          Object.entries(next)
            .filter(([path]) => loaded.has(path))
            .flatMap(([, v]) => v.playlist.tracks.map((t) => t.id)),
        ),
      );
    } catch (e) {
      persist(next);
      setError(`Some folders were not loaded. ${String(e)}`);
    } finally {
      importBusy.current = false;
      setLoading("");
    }
  }
  const paths = useMemo(
    () =>
      Object.assign(
        {},
        ...Object.values(imports).map((x) => x.local_audio_paths),
        left?.audio_paths ?? {},
        right?.audio_paths ?? {},
      ) as Record<string, string>,
    [imports, left, right],
  );
  const loaded = useMemo(
    () =>
      Object.entries(imports).map(([path, value]) => ({
        path,
        name: value.playlist.name,
      })),
    [imports],
  );
  const pool = useMemo(() => {
    const map = new Map<string, Track>();
    Object.entries(effectiveImports)
      .filter(([path]) =>
        current === null ? folderSelection.has(path) : path === current,
      )
      .forEach(([, value]) =>
        value.playlist.tracks.forEach((t) => map.set(t.id, t)),
      );
    return [...map.values()];
  }, [effectiveImports, folderSelection, current]);
  const candidates = useMemo(() => {
    if (view !== "results" || !left) return pool;
    let ids =
      left.backend === "full"
        ? new Set((left.tracks ?? []).map((track) => track.id))
        : left.backend === "essentia"
        ? new Set(
            Object.entries(left.results ?? {})
              .filter(([, r]) => r.status === "complete")
              .map(([id]) => id),
          )
        : new Set(rankedJobIds(left, leftKey, top));
    if (combining && right && !measurementJob(right))
      ids = combineJobIds(
        [...ids],
        rankedJobIds(right, rightKey, top),
        combine,
      );
    const tracks = new Map(
      [...(left.tracks ?? []), ...(combining ? (right?.tracks ?? []) : [])].map(
        (t) => [t.id, t],
      ),
    );
    return [...ids].flatMap((id) => {
      const track =
        left.results?.[id]?.track ??
        (combining && (measurementJob(right) || right?.results?.[id]?.status === "complete")
          ? right?.results?.[id]?.track
          : undefined) ??
        tracks.get(id);
      return track
        ? [
            {
              ...track,
              semantic_scores: [
                ...(left.results?.[id]?.scores ?? []),
                ...(combining ? (right?.results?.[id]?.scores ?? []) : []),
              ],
            },
          ]
        : [];
    });
  }, [pool, view, left, right, leftKey, rightKey, top, combine, combining]);
  const rows = useMemo(
    () =>
      candidates
        .map((t) => ({
          track: t,
          match: searchScore(`${t.name} ${t.artist} ${t.album}`, query, fuzzy),
        }))
        .filter((x) => x.match > 0)
        .sort((a, b) => {
          if (query && a.match !== b.match) return b.match - a.match;
          const av =
            sort === "name"
              ? a.track.name
              : sort === "artist"
                ? a.track.artist
                : sort === "duration"
                  ? a.track.duration_ms
                  : a.track.audio_features?.[sort as "tempo"];
          const bv =
            sort === "name"
              ? b.track.name
              : sort === "artist"
                ? b.track.artist
                : sort === "duration"
                  ? b.track.duration_ms
                  : b.track.audio_features?.[sort as "tempo"];
          if (av == null) return bv == null ? 0 : 1;
          if (bv == null) return -1;
          return (
            (typeof av === "string"
              ? av.localeCompare(String(bv))
              : Number(av) - Number(bv)) * (descending ? -1 : 1)
          );
        })
        .map((x) => x.track),
    [candidates, query, fuzzy, sort, descending],
  );
  const pageCount = Math.max(1, Math.ceil(rows.length / PAGE)),
    safePage = Math.min(page, pageCount - 1);
  const selection = useMemo(
    () => candidates.filter((t) => selected.has(t.id)),
    [candidates, selected],
  );
  const previewTrack =
    candidates.find((t) => t.id === focused?.id) ?? focused ?? rows[0] ?? null;
  const previewPath = previewTrack ? paths[previewTrack.id] : undefined;
  const arousalCount = rows.filter(
    (t) => t.audio_features?.arousal != null,
  ).length;
  const tempoValues = rows.flatMap((t) =>
    t.audio_features?.tempo == null ? [] : [t.audio_features.tempo],
  );
  function toggleTrack(id: string, shift: boolean) {
    setSelected((old) => {
      const next = new Set(old);
      const from = rows.findIndex((t) => t.id === lastSelection.current),
        to = rows.findIndex((t) => t.id === id);
      const ids =
        shift && from >= 0
          ? rows
              .slice(Math.min(from, to), Math.max(from, to) + 1)
              .map((t) => t.id)
          : [id];
      const remove = next.has(id);
      ids.forEach((key) => (remove ? next.delete(key) : next.add(key)));
      return next;
    });
    lastSelection.current = id;
  }
  async function openJob(id: string, side: "left" | "right" = "left") {
    const rev = ++jobRevision.current;
    setResultLoading(true);
    setSelected(new Set());
    try {
      const job = await readLibraryJob(id);
      if (rev !== jobRevision.current) return;
      if (root && job.root_id.slice(0, 24) !== root.root_id)
        throw new Error(
          "This result belongs to another music root. Reconnect its drive first.",
        );
      if (side === "right" && left && job.root_id !== left.root_id)
        throw new Error("These jobs belong to different music roots.");
      if (job.stale)
        setError(
          "This result is stale: source files or model changed. It can be inspected, but start a new job before creating playlists.",
        );
      if (side === "left") {
        setLeft(job);
        setLeftKey(scoreKeys(job)[0]?.[0] ?? "");
        setCombining(false);
      } else {
        setRight(job);
        setRightKey(scoreKeys(job)[0]?.[0] ?? "");
        setCombining(true);
      }
      setView("results");
      setQuery("");
      setPage(0);
      setSelected(new Set());
    } catch (e) {
      setError(String(e));
    } finally {
      if (rev === jobRevision.current) setResultLoading(false);
    }
  }
  async function runJob() {
    if (submitting) return;
    setSubmitting(true);
    setError("");
    try {
      if (!selection.length) throw new Error("Select tracks to analyze first.");
      if (selection.some((t) => !paths[t.id]))
        throw new Error("Some selected tracks have no local audio.");
      const trackCount = `${selection.length} ${selection.length === 1 ? "track" : "tracks"}`;
      const job = await createLibraryJob({
        name: `${names[backend] ?? "Analysis"} · ${trackCount}`,
        backend,
        tracks: selection,
        audio_paths: Object.fromEntries(
          selection.map((t) => [t.id, paths[t.id]]),
        ),
        labels:
          backend === "full" || backend === "essentia" || backend === "local-mert"
            ? []
            : prompts
                .split("\n")
                .map((s) => s.trim())
                .filter(Boolean),
        reference_id: backend === "local-mert" ? reference : undefined,
      });
      setJobs((old) => [job, ...old]);
      setComposer(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setSubmitting(false);
    }
  }
  async function action(job: LibraryJob, type: "stop" | "resume") {
    try {
      await controlLibraryJob(job.id, type);
      setJobs(await listLibraryJobs());
    } catch (e) {
      setError(String(e));
    }
  }
  async function changeAutomaticPreference(enabled: boolean) {
    setUpdatingAutomatic(true);
    try {
      setAutomaticEnabled((await setImportAnalysisPreference(enabled)).enabled);
    } catch {
      setError("Could not change background analysis. Try again.");
    } finally {
      setUpdatingAutomatic(false);
    }
  }
  async function analyzeLoadedTracks() {
    if (!root?.root_id || importBusy.current) return;
    importBusy.current = true;
    setQueueingLoaded(true);
    setAutomaticMessage("");
    setError("");
    let queued = 0;
    const next = { ...imports };
    try {
      for (const [path, source] of Object.entries(imports)) {
        const result = await queueImportedTracks(root.root_id, source);
        queued += result.background_tracks_queued;
        next[path] = { ...source, background_job_ids: result.background_job_ids };
      }
      setAutomaticMessage(queued
        ? queuedAnalysisMessage(queued)
        : "These tracks already have a background job. Check Jobs & results for progress.");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not queue loaded tracks.");
    } finally {
      setImports(next);
      persist(next);
      importBusy.current = false;
      setQueueingLoaded(false);
    }
  }
  async function useSelection(action: "save" | "curate") {
    if (!selection.length || selectionAction || loading) return;
    if (view === "results" && (left?.stale || (combining && right?.stale))) {
      setError("Run a new analysis before using tracks from changed sources.");
      return;
    }
    setSelectionAction(action);
    setError("");
    setSavedSelection(null);
    try {
      if (view === "results") {
        const snapshots = await Promise.all(
          [left, ...(combining ? [right] : [])]
            .filter((j): j is LibraryJob => !!j)
            .map((j) => readLibraryJob(j.id)),
        );
        if (snapshots.some((j) => j.stale))
          throw new Error("Sources changed. Refresh the analysis before using this selection.");
      }
      const selectedPaths = Object.fromEntries(selection.map((track) => [track.id, paths[track.id]]));
      const name = view === "results" && left ? left.name : selection.length === 1 ? selection[0].name : location?.current_name || "Library selection";
      if (action === "curate") {
        onCurate(selection, selectedPaths, name);
      } else {
        if (!root?.root_id) throw new Error("Reopen your music source before creating this playlist.");
        const visibleSelection = rows.filter(({ id }) => selected.has(id));
        const visibleIds = new Set(visibleSelection.map(({ id }) => id));
        const orderedSelection = [...visibleSelection, ...selection.filter(({ id }) => !visibleIds.has(id))];
        setSavedSelection(await onCreatePlaylist(root.root_id, name, orderedSelection, selectedPaths));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSelectionAction(null);
    }
  }
  async function applyMeasurements(job: LibraryJob) {
    try {
      const fresh = await readLibraryJob(job.id);
      if (fresh.stale)
        throw new Error(
          "Sources changed. Run measurements again before updating the library.",
        );
      let count = 0;
      const next = Object.fromEntries(
        Object.entries(imports).map(([path, value]) => [
          path,
          {
            ...value,
            playlist: {
              ...value.playlist,
              tracks: value.playlist.tracks.map((track) => {
                const result = fresh.results?.[track.id];
                if (!result?.track || !result.track.audio_features)
                  return track;
                count++;
                return {
                  ...track,
                  audio_features: result.track.audio_features,
                  audio_feature_provenance:
                    result.track.audio_feature_provenance,
                };
              }),
            },
          },
        ]),
      );
      setImports(next);
      persist(next);
      setError(
        `Updated measurements for ${count} loaded track entries. Source files are unchanged.`,
      );
    } catch (e) {
      setError(String(e));
    }
  }
  function sortBy(key: string) {
    if (sort === key) setDescending(!descending);
    else {
      setSort(key);
      setDescending(false);
    }
    setPage(0);
  }
  async function audition(track: Track) {
    setFocused(track);
    setPlayerError("");
    setPlaying(false);
  }
  useEffect(() => {
    if (!visible && audio.current && !audio.current.paused)
      audio.current.pause();
  }, [visible]);
  useEffect(() => {
    setPlaying(false);
    setPlayerError("");
  }, [previewPath]);
  return (
    <section
      id="library-workspace"
      tabIndex={-1}
      className="library-desk"
      hidden={!visible}
      aria-label="Library desk"
    >
      {root ? (
        <LibraryFolders
          key={root.root_id}
          root={root}
          current={current}
          onOpen={(f) => void openFolder(f)}
          onError={setError}
          loaded={loaded}
          selected={folderSelection}
          onToggle={(path) => {
            setFolderSelection((old) => {
              const next = new Set(old);
              next.has(path) ? next.delete(path) : next.add(path);
              return next;
            });
            setCurrent(null);
            setView("library");
            setSelected(new Set());
          }}
          onAll={(all) => {
            setFolderSelection(new Set(all ? Object.keys(imports) : []));
            setCurrent(null);
            setView("library");
            setSelected(new Set());
          }}
        />
      ) : (
        <aside className="desk-sidebar">
          <h2>Music sources</h2>
          <p>{error || "Connecting to your music root…"}</p>
        </aside>
      )}
      <div
        className={`desk-main ${view === "results" ? "desk-results-mode" : ""}`}
      >
        <header className="desk-toolbar">
          <div>
            <p className="desk-breadcrumb">
              {root?.root_name ?? "Local music"} /{" "}
              {current ?? "Selected sources"}
            </p>
            <h1>
              {view === "results"
                ? "Jobs & results"
                : current === null
                  ? "Your library"
                  : (location?.current_name ?? "Your library")}
            </h1>
          </div>
          <div className="desk-tabs">
            <button
              aria-pressed={view === "library"}
              onClick={() => {
                setView("library");
                setPage(0);
                setSelected(new Set());
              }}
            >
              Library
            </button>
            <button
              aria-pressed={view === "results"}
              onClick={() => setView("results")}
            >
              Jobs & results <span>{jobs.length}</span>
            </button>
            <button aria-label="Advanced model tools" onClick={() => onTools()}>
              <Sliders />
            </button>
          </div>
        </header>
        {automaticEnabled !== null && <section className="desk-notice desk-automatic" aria-label="Background analysis">
          <div>
            <label><input type="checkbox" checked={automaticEnabled} disabled={updatingAutomatic}
              onChange={(event) => void changeAutomaticPreference(event.target.checked)} /> Analyze new imports automatically</label>
            <p className="desk-muted">Uses local audio and continues while you browse. This setting applies to future imports.</p>
          </div>
          <button type="button" className="secondary-button" disabled={queueingLoaded || Boolean(loading) || !loaded.length}
            onClick={() => void analyzeLoadedTracks()}>{queueingLoaded ? "Queuing loaded tracks…" : "Analyze loaded tracks"}</button>
          {activeBackgroundJobs.length > 0 && <p aria-live="polite" className="desk-automatic-progress">
            {activeBackgroundJobs.reduce((count, job) => count + job.completed, 0)} of {activeBackgroundJobs.reduce((count, job) => count + job.total, 0)} tracks processed in active background jobs.
            <button type="button" className="secondary-button" onClick={() => setView("results")}>See background jobs</button>
          </p>}
          {automaticMessage && <p role="status" className="desk-automatic-progress">{automaticMessage}</p>}
        </section>}
        {error && (
          <div role="alert" className="desk-notice">
            {error}
            <button aria-label="Dismiss message" onClick={() => setError("")}>
              <X />
            </button>
          </div>
        )}
        {view === "results" && (
          <section className="desk-ledger" aria-label="Analysis jobs">
            <table>
              <thead>
                <tr>
                  <th>Analysis</th>
                  <th>Model</th>
                  <th>Progress</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((job) => (
                  <tr key={job.id}>
                    <td>
                      {job.name}
                      {job.created_at && (
                        <time className="desk-muted" dateTime={job.created_at}>
                          {new Date(job.created_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                        </time>
                      )}
                    </td>
                    <td>{job.automatic ? "Background analysis" : names[job.backend]}</td>
                    <td>
                      {job.completed}/{job.total}
                    </td>
                    <td>
                      {job.status}
                      {job.error && <p className="desk-muted">{job.error}</p>}
                    </td>
                    <td>
                      <button
                        disabled={job.completed === 0}
                        onClick={() => void openJob(job.id)}
                      >
                        Open
                      </button>
                      {active(job) ? (
                        <button
                          disabled={job.status === "stopping"}
                          onClick={() => void action(job, "stop")}
                        >
                          Stop
                        </button>
                      ) : (
                        [
                          "failed",
                          "cancelled",
                          "interrupted",
                          "partial",
                        ].includes(job.status) && (
                          <button onClick={() => void action(job, "resume")}>
                            Resume
                          </button>
                        )
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!jobs.length && (
              <p className="desk-empty">
                Import music to start background analysis, or select tracks in Library and start a job manually.
              </p>
            )}
          </section>
        )}
        {view === "results" && left && (
          <section className="desk-result-tools">
            <div>
              <h2>{left.name}</h2>
              <p className="desk-muted">
                {names[left.backend]} · {left.completed}/{left.total} processed
                · {left.status}
              </p>
            </div>
            {scoreKeys(left).length > 0 && (
              <label>
                Score
                <select
                  aria-label="Result score"
                  value={leftKey}
                  onChange={(e) => setLeftKey(e.target.value)}
                >
                  {scoreKeys(left).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {(!measurementJob(left) || (combining && right && !measurementJob(right))) && (
              <label>
                Top tracks
                <input
                  aria-label="Top result tracks"
                  type="number"
                  min="1"
                  max="5000"
                  value={top}
                  onChange={(e) =>
                    setTop(
                      Math.max(1, Math.min(5000, Number(e.target.value) || 1)),
                    )
                  }
                />
              </label>
            )}
            <label>
              Combine with
              <select
                aria-label="Combine with job"
                value={combining ? (right?.id ?? "") : ""}
                onChange={(e) =>
                  e.target.value
                    ? void openJob(e.target.value, "right")
                    : setCombining(false)
                }
              >
                <option value="">No second result</option>
                {jobs
                  .filter((j) => j.id !== left.id && j.completed > 0)
                  .map((j) => (
                    <option key={j.id} value={j.id}>
                      {j.name} · {names[j.backend]}
                    </option>
                  ))}
              </select>
            </label>
            {combining && right && !measurementJob(right) && (
              <>
                <select
                  aria-label="Second result score"
                  value={rightKey}
                  onChange={(e) => setRightKey(e.target.value)}
                >
                  {scoreKeys(right).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Combine results"
                  value={combine}
                  onChange={(e) => setCombine(e.target.value as typeof combine)}
                >
                  <option value="both">Match both</option>
                  <option value="either">Match either</option>
                  <option value="exclude">Exclude second result</option>
                </select>
              </>
            )}
            {combining && measurementJob(right) && (
              <p className="desk-muted">
                Available measurements are added by track identity; result
                membership stays unchanged.
              </p>
            )}
            {(measurementJob(left) || (combining && measurementJob(right))) && (
              <button
                onClick={() =>
                  void applyMeasurements(
                    measurementJob(left) ? left : right!,
                  )
                }
              >
                Use measurements in library
              </button>
            )}
            {left.backend === "full" ? (
              <ul aria-label="Analysis coverage" className="desk-muted">
                {["essentia", "local-mert", "local-muq-mulan", "local-clap"].map((id) => {
                  const outcomes = Object.values(left.results ?? {}).map((row) => row.checks?.[id]);
                  const ready = outcomes.filter((status) => status === "complete").length;
                  const partial = outcomes.filter((status) => status === "partial").length;
                  const unavailable = outcomes.filter((status) => status === "unavailable").length;
                  const failed = outcomes.filter((status) => status === "failed").length;
                  return <li key={id}>{names[id]} · {ready}/{left.total} ready{partial ? ` · ${partial} partial` : ""}{unavailable ? ` · ${unavailable} unavailable` : ""}{failed ? ` · ${failed} failed` : ""}</li>;
                })}
              </ul>
            ) : <p className="desk-muted">Only available scores enter ranked results.</p>}
          </section>
        )}
        <div className="desk-search">
          <MagnifyingGlass />
          <input
            aria-label="Search library tracks"
            type="search"
            placeholder="Search title, artist, album…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(0);
            }}
          />
          <label>
            <input
              type="checkbox"
              checked={fuzzy}
              onChange={(e) => setFuzzy(e.target.checked)}
            />{" "}
            Fuzzy
          </label>
        </div>
        <div className="desk-selection" aria-busy={resultLoading}>
          {resultLoading && <span role="status">Opening results…</span>}
          {current && view === "library" && (
            <button
              disabled={!!loading}
              onClick={() =>
                void openFolder(
                  { path: current, name: location?.current_name ?? current },
                  true,
                )
              }
            >
              Refresh folder
            </button>
          )}
          <button
            disabled={resultLoading || !rows.length}
            onClick={() =>
              setSelected((old) => new Set([...old, ...rows.map((t) => t.id)]))
            }
          >
            Select all {query ? "matching " : ""}
            {rows.length}
          </button>
          <button
            disabled={!selected.size}
            onClick={() => setSelected(new Set())}
          >
            Clear
          </button>
          <span>{selection.length} selected</span>
          <div className="desk-selection-end">
            {onFindSimilar && previewTrack && previewPath && (
              <button type="button" aria-label={`Find similar to ${previewTrack.name}`} onClick={() => onFindSimilar(previewTrack)}>
                Find similar
              </button>
            )}
            <button
              disabled={resultLoading || Boolean(loading || selectionAction) || !selection.length || selection.some(({ id }) => !paths[id])}
              onClick={() => void useSelection("save")}
            >
              {selectionAction === "save" ? "Saving playlist…" : "Create playlist"}
            </button>
            <button
              disabled={resultLoading || Boolean(loading || selectionAction) || !selection.length}
              onClick={() => void useSelection("curate")}
            >
              Curate selection
            </button>
            <button type="button" disabled={resultLoading || !selection.length || selection.some(({ id }) => !paths[id])}
              onClick={() => onTools(selection, Object.fromEntries(selection.map(({ id }) => [id, paths[id]])))}>
              Send to Analysis tools
            </button>
            <button
              className="desk-primary"
              disabled={resultLoading || !selection.length}
              onClick={() => {
                setComposer(!composer);
                setBackend("full");
                setReference(
                  previewTrack && selected.has(previewTrack.id)
                    ? previewTrack.id
                    : (selection[0]?.id ?? ""),
                );
              }}
            >
              Analyze selection
            </button>
          </div>
        </div>
        {savedSelection && <div className="desk-notice flex flex-wrap items-center gap-3">
          <span role="status">Saved “{savedSelection.name}” to My playlists.</span>
          <button type="button" className="secondary-button" onClick={() => onViewPlaylist(savedSelection.id)}>View playlist</button>
        </div>}
        {composer && (
          <section className="desk-composer" aria-label="New analysis job">
            {backend === "full" && <p>
              Measure BPM, key, rhythm and mood with Essentia, and prepare MERT,
              MuQ-MuLan and CLAP for similarity and text search. Just select audio files.
            </p>}
            <details open={backend !== "full" || undefined}>
              <summary>Choose a specific analysis</summary>
              <label>
                Model
                <select
                  value={backend}
                  onChange={(e) => setBackend(e.target.value)}
                >
                  <option value="full">Full analysis · all models</option>
                  <option value="essentia">Essentia · measurements</option>
                  {capabilities.map((c) => (
                    <option key={c.id} value={c.id} disabled={!c.available}>
                      {c.display_name}
                      {!c.available ? " · unavailable" : ""}
                    </option>
                  ))}
                </select>
              </label>
            </details>
            {backend === "local-mert" ? (
              <label>
                Reference song
                <select
                  value={reference}
                  onChange={(e) => setReference(e.target.value)}
                >
                  {selection.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} · {t.artist}
                    </option>
                  ))}
                </select>
              </label>
            ) : backend === "local-clap" || backend === "local-muq-mulan" ? (
              <label>
                Descriptions · one per line
                <textarea
                  value={prompts}
                  onChange={(e) => setPrompts(e.target.value)}
                  rows={3}
                />
              </label>
            ) : backend === "essentia" ? (
              <p>
                Measure tempo, key, rhythm and available mood models. Existing
                analysis is reused.
              </p>
            ) : null}
            <p className="desk-muted">
              {selection.length} tracks · saved selection · small sequential
              batches · safe to navigate away
            </p>
            <button
              className="desk-primary"
              disabled={submitting || !selection.length}
              onClick={() => void runJob()}
            >
              {submitting ? "Saving…" : backend === "full" ? "Start full analysis" : "Start job"}
            </button>
            <button onClick={() => setComposer(false)}>Cancel</button>
          </section>
        )}
        {loading && (
          <p className="desk-notice" role="status">
            {loading}
          </p>
        )}
        {!rows.length && view === "library" && (
          <div className="desk-empty">
            <FolderIntro />
            <h2>
              {query ? "No tracks match your search" : "Start with your music"}
            </h2>
            <p>
              {query
                ? "Try a shorter name or enable fuzzy search."
                : "Expand a folder on the left, then click its name to read its tracks. Star your favorite locations for next time."}
            </p>
            {!query && location && location.folders.length > 0 && (
              <button
                className="desk-primary"
                disabled={!!loading}
                onClick={() => void loadChildren()}
              >
                Load all {location.folders.length} folders here
              </button>
            )}
            <p className="desk-muted">
              Folder reads are sequential. Audio analysis only starts when you
              create a job.
            </p>
          </div>
        )}
        <div className="desk-table-wrap">
          <table className="desk-track-table" aria-label="Music library tracks">
            <thead>
              <tr>
                <th>
                  <input
                    type="checkbox"
                    aria-label="Select all matching tracks"
                    checked={
                      rows.length > 0 && rows.every((t) => selected.has(t.id))
                    }
                    ref={(el) => {
                      if (el)
                        el.indeterminate =
                          rows.some((t) => selected.has(t.id)) &&
                          !rows.every((t) => selected.has(t.id));
                    }}
                    onChange={(e) =>
                      setSelected((old) => {
                        const next = new Set(old);
                        rows.forEach((t) =>
                          e.target.checked ? next.add(t.id) : next.delete(t.id),
                        );
                        return next;
                      })
                    }
                  />
                </th>
                <th
                  aria-sort={
                    sort === "name"
                      ? descending
                        ? "descending"
                        : "ascending"
                      : "none"
                  }
                >
                  <button onClick={() => sortBy("name")}>Title</button>
                </th>
                <th
                  aria-sort={
                    sort === "artist"
                      ? descending
                        ? "descending"
                        : "ascending"
                      : "none"
                  }
                >
                  <button onClick={() => sortBy("artist")}>Artist</button>
                </th>
                <th
                  aria-sort={
                    sort === "tempo"
                      ? descending
                        ? "descending"
                        : "ascending"
                      : "none"
                  }
                >
                  <button onClick={() => sortBy("tempo")}>BPM</button>
                </th>
                <th>Key</th>
                <th
                  aria-sort={
                    sort === "arousal"
                      ? descending
                        ? "descending"
                        : "ascending"
                      : "none"
                  }
                >
                  <button onClick={() => sortBy("arousal")}>Arousal</button>
                </th>
                <th
                  aria-sort={
                    sort === "duration"
                      ? descending
                        ? "descending"
                        : "ascending"
                      : "none"
                  }
                >
                  <button onClick={() => sortBy("duration")}>Time</button>
                </th>
                {view === "results" && left && leftKey ? (
                  <th>{names[left.backend]} score</th>
                ) : (
                  <th>Analysis</th>
                )}
                {combining &&
                  right &&
                  !measurementJob(right) &&
                  view === "results" && <th>{names[right.backend]} score</th>}
              </tr>
            </thead>
            <tbody>
              {rows.slice(safePage * PAGE, (safePage + 1) * PAGE).map((t) => (
                <tr
                  key={t.id}
                  className={previewTrack?.id === t.id ? "focused" : ""}
                  onDoubleClick={() => void audition(t)}
                >
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Select track ${t.name} ${t.artist}`}
                      checked={selected.has(t.id)}
                      onClick={(e) => toggleTrack(t.id, e.shiftKey)}
                      onChange={() => {}}
                    />
                  </td>
                  <td>
                    <button
                      className="desk-track-name"
                      onClick={() => void audition(t)}
                    >
                      <span>{t.name}</span>
                      <small className="desk-track-album">{t.album}</small>
                      <small className="desk-track-artist">{t.artist}</small>
                    </button>
                  </td>
                  <td>{t.artist}</td>
                  <td>{numeric(t.audio_features?.tempo, 1)}</td>
                  <td>{camelot(t)}</td>
                  <td>{numeric(t.audio_features?.arousal)}</td>
                  <td>{duration(t.duration_ms)}</td>
                  {view === "results" && left && leftKey ? (
                    <td>
                      {numeric(
                        left.results?.[t.id]?.scores?.find(
                          (s) => s.key === leftKey,
                        )?.score,
                        3,
                      )}
                    </td>
                  ) : (
                    <td className="desk-muted">
                      {view === "results" && left?.backend === "full"
                        ? left.results?.[t.id]?.status ?? "Pending"
                        : t.audio_feature_provenance?.provider ?? "Not analyzed"}
                    </td>
                  )}
                  {combining &&
                    right &&
                    !measurementJob(right) &&
                    view === "results" && (
                      <td>
                        {numeric(
                          right.results?.[t.id]?.scores?.find(
                            (s) => s.key === rightKey,
                          )?.score,
                          3,
                        )}
                      </td>
                    )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="desk-table-footer">
          <span>
            {rows.length} tracks ·{" "}
            {runtime(rows.reduce((sum, t) => sum + t.duration_ms, 0))} ·{" "}
            {tempoValues.length
              ? `${Math.min(...tempoValues).toFixed(0)}–${Math.max(...tempoValues).toFixed(0)} BPM`
              : "Tempo unavailable"}{" "}
            · arousal {arousalCount}/{rows.length}
          </span>
          <div>
            <button
              aria-label="Previous track page"
              disabled={safePage === 0}
              onClick={() => setPage(safePage - 1)}
            >
              <CaretLeft />
            </button>
            <span>
              {safePage + 1} / {pageCount}
            </span>
            <button
              aria-label="Next track page"
              disabled={safePage + 1 >= pageCount}
              onClick={() => setPage(safePage + 1)}
            >
              <CaretRight />
            </button>
          </div>
        </div>
        <section className="desk-job-drawer" aria-label="Job progress">
          <button onClick={() => setView("results")}>
            <ListChecks /> Jobs · {jobs.filter(active).length} running or queued
            · {jobs.filter((j) => j.status === "complete").length} ready
          </button>
          {jobs.find(active) && (
            <div>
              <span>
                {jobs.find(active)!.name} · {names[jobs.find(active)!.backend]}
              </span>
              <progress
                max={jobs.find(active)!.total}
                value={jobs.find(active)!.completed}
              />
              <span>
                {jobs.find(active)!.completed}/{jobs.find(active)!.total}
              </span>
              <button onClick={() => void action(jobs.find(active)!, "stop")}>
                Stop
              </button>
            </div>
          )}
        </section>
      </div>
      <aside className="desk-inspector" aria-label="Track inspector">
        <MusicNotes size={40} />
        <h2>{previewTrack?.name ?? "Select a track"}</h2>
        <p>{previewTrack?.artist ?? "Listen and inspect your library."}</p>
        <p className="desk-muted">{previewTrack?.album}</p>
        <h3>Musical measurements</h3>
        <dl>
          <dt>BPM</dt>
          <dd>{numeric(previewTrack?.audio_features?.tempo, 1)}</dd>
          <dt>Key</dt>
          <dd>{previewTrack ? camelot(previewTrack) : "—"}</dd>
          <dt>Arousal</dt>
          <dd>{numeric(previewTrack?.audio_features?.arousal)}</dd>
          <dt>Danceability</dt>
          <dd>{numeric(previewTrack?.audio_features?.danceability)}</dd>
          <dt>Duration</dt>
          <dd>{previewTrack ? duration(previewTrack.duration_ms) : "—"}</dd>
        </dl>
        <h3>Analysis source</h3>
        <p>
          {previewTrack?.audio_feature_provenance?.provider ??
            "No measurements yet"}
        </p>
        <p className="desk-muted">
          {previewTrack?.audio_feature_provenance?.analyzer_version}
        </p>
        <p className="desk-muted">
          Arousal estimates calm to excited. Similarity scores describe model
          matches, not transition quality.
        </p>
      </aside>
      <footer className="desk-player">
        <MusicNotes size={26} />
        <div>
          <strong>{previewTrack?.name ?? "Choose a song to preview"}</strong>
          <small>
            {previewTrack?.artist ?? "Local audio · source files unchanged"}
          </small>
        </div>
        <button
          aria-label={playing ? "Pause preview" : "Play preview"}
          disabled={!previewPath}
          onClick={() => {
            if (!audio.current) return;
            if (playing) audio.current.pause();
            else
              void audio.current
                .play()
                .catch(() =>
                  setPlayerError(
                    "Audio preview could not start. Check that the drive and file are available.",
                  ),
                );
          }}
        >
          {playing ? <Pause size={24} /> : <Play size={24} />}
        </button>
        <audio
          ref={audio}
          controls
          preload="none"
          src={previewPath ? localAudioPreviewUrl(previewPath) : undefined}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onError={() =>
            setPlayerError(
              "Audio file unavailable. Reopen the folder to refresh it.",
            )
          }
          aria-label="Local track player"
        />
        {playerError && <span role="alert">{playerError}</span>}
      </footer>
    </section>
  );
}
function FolderIntro() {
  return <MusicNotes size={36} />;
}
