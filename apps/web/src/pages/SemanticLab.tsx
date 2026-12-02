import { useEffect, useMemo, useRef, useState } from "react";

import { batchSemanticRanking } from "../lib/semantic/batchRanking";
import { ResultPages } from "../components/ResultPages";
import { ReferenceTrackPicker } from "../components/ReferenceTrackPicker";
import { SemanticPromptComposer, SEMANTIC_PROMPT_EXAMPLES, type SemanticPromptRow } from "../components/SemanticPromptComposer";
import { SemanticContrastControl } from "../components/SemanticContrastControl";
import { SemanticEmbeddingExplorer } from "../components/SemanticEmbeddingExplorer";
import { SemanticPromptDiagnostics } from "../components/SemanticPromptDiagnostics";
import { SemanticRunComparison } from "../components/SemanticRunComparison";
import { SemanticScoreMatrix } from "../components/SemanticScoreMatrix";
import { getSemanticCapabilities, localAudioPreviewUrl, rankSemanticAudio, rankSemanticReference } from "../lib/api";
import { canProvisionSemanticModels, provisionSemanticModels } from "../lib/semanticModelSetup";
import { deriveSemanticContrast } from "../lib/semantic/contrast";
import { demoBackends, demoRank } from "../lib/semantic/demoAnalysis";
import { normalizeSemanticPrompt, validateSemanticPrompts } from "../lib/semantic/prompts";
import { createReferenceRankingRun, createTextRankingRun, fingerprintTrackIds, rememberSemanticRun } from "../lib/semantic/runs";
import type { SemanticExperimentRunV1, SemanticPromotion, SemanticRecipeScope } from "../lib/semantic/types";
import type { SemanticBackendCapabilities, Track } from "../lib/types";

const ALL_SCOPES: SemanticRecipeScope[] = ["distribution", "split", "subgroup", "sort"];
const representationKey = (representation: { layer: string; pooling: string; segment: string }) => JSON.stringify(representation);
const segmentLabel = (backend: string, segment: string) => backend === "local-mert" && segment === "whole_track" ? "first 30 seconds" : segment.replaceAll("_", " ");
const modelUse: Record<string, string> = {
  "local-muq-mulan": "Start here when you can describe the music. You can also compare tracks by sound.",
  "local-clap": "Try a second opinion on a description or reference track.",
  "local-mert": "Start with an example track to find others that sound related.",
};

export function SemanticLab({ tracks, audioPaths, runs, onRunsChange, onPromote, hasDraft = true, preselectTracks = hasDraft, demo = false, catalogStatus, onBrowseLibrary, onSelectSource, onOpenDiscovery }: {
  tracks: readonly Track[];
  audioPaths: Record<string, string>;
  runs: readonly SemanticExperimentRunV1[];
  onRunsChange: (runs: readonly SemanticExperimentRunV1[]) => void;
  hasDraft?: boolean;
  preselectTracks?: boolean;
  demo?: boolean;
  catalogStatus?: { count: number; error: string; retry: () => void };
  onBrowseLibrary?: () => void;
  onSelectSource?: (source: "local" | "demo") => void;
  onOpenDiscovery?: () => void;
  onPromote: (promotion: SemanticPromotion, scoresByTrack: ReadonlyMap<string, Track["semantic_scores"]>) => boolean;
}) {
  const authorizedTracks = useMemo(() => demo ? tracks : tracks.filter(({ id }) => Boolean(audioPaths[id])), [audioPaths, demo, tracks]);
  const authorizedIdSignature = JSON.stringify(authorizedTracks.map(({ id }) => id));
  const authorizedIds = useMemo(() => JSON.parse(authorizedIdSignature) as string[], [authorizedIdSignature]);
  const [tool, setTool] = useState<"descriptions" | "similarity" | "groups" | "runs">("descriptions");
  const [backends, setBackends] = useState<SemanticBackendCapabilities[]>([]);
  const [backendId, setBackendId] = useState("");
  const [promptRows, setPromptRows] = useState<readonly SemanticPromptRow[]>(demo
    ? [{ id: "demo-bass", value: "Dark driving bass" }, { id: "demo-warm", value: "Warm acoustic afternoon" }]
    : [{ id: "prompt-initial", value: "" }]);
  const [referenceBackendId, setReferenceBackendId] = useState("");
  const [referenceTrackId, setReferenceTrackId] = useState("");
  const [referenceRepresentationKey, setReferenceRepresentationKey] = useState("");
  const [trackFilter, setTrackFilter] = useState("");
  const [trackPage, setTrackPage] = useState(0);
  useEffect(() => setTrackPage(0), [trackFilter]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const initializedSelection = useRef(false);
  const [activeRunId, setActiveRunId] = useState(runs[0]?.id ?? "");
  const [selectedScoreKey, setSelectedScoreKey] = useState("");
  const [positiveScoreKey, setPositiveScoreKey] = useState("");
  const [negativeScoreKey, setNegativeScoreKey] = useState("");
  const [sortDirection, setSortDirection] = useState<"descending" | "ascending">("descending");
  const [scopes, setScopes] = useState<Record<SemanticRecipeScope, boolean>>({ distribution: true, split: false, subgroup: false, sort: false });
  const [status, setStatus] = useState("Checking local semantic backends…");
  const [referenceStatus, setReferenceStatus] = useState("Checking which local models can compare tracks…");
  const [resultPage, setResultPage] = useState(0);
  useEffect(() => setResultPage(0), [activeRunId, sortDirection]);
  const searchRevision = useRef(0);
  useEffect(() => () => { searchRevision.current += 1; }, []);
  const [busy, setBusy] = useState(false);
  const searchInputs = JSON.stringify([[...selectedIds].map((id) => [id, audioPaths[id]]), backendId, referenceBackendId, promptRows, referenceTrackId, referenceRepresentationKey]);
  useEffect(() => { searchRevision.current += 1; setBusy(false); }, [searchInputs]);
  const [setupBusy, setSetupBusy] = useState(false);
  const [acceptRestrictedWeights, setAcceptRestrictedWeights] = useState(false);
  const [acceptTrustedCode, setAcceptTrustedCode] = useState(false);
  const [setupStatus, setSetupStatus] = useState("");

  useEffect(() => {
    const capabilities = demo ? Promise.resolve(demoBackends) : getSemanticCapabilities();
    capabilities.then((items) => {
      setBackends(items);
      const first = items.find((item) => item.available && item.capabilities.includes("text_similarity"))
        ?? items.find((item) => item.capabilities.includes("text_similarity"));
      const firstReference = items.find((item) => item.id === "local-mert" && item.available && item.capabilities.includes("reference_similarity"))
        ?? items.find((item) => item.available && item.capabilities.includes("reference_similarity"))
        ?? items.find((item) => item.capabilities.includes("reference_similarity"));
      if (first) setBackendId(first.id);
      if (firstReference) setReferenceBackendId(firstReference.id);
      setReferenceStatus(firstReference ? "Pick a reference from the selected tracks." : "No reference-ranking backend configured.");
      setStatus(
        first
          ? "Select tracks and enter the descriptions you want to compare."
          : items.length
            ? "No configured backend supports text similarity."
            : "No semantic backends configured.",
      );
    }).catch(() => {
      setStatus("Local semantic backends unavailable. Check the local API setup.");
      setReferenceStatus("Track comparison is unavailable. Check the local API setup.");
    });
  }, [demo]);

  useEffect(() => {
    if (!authorizedIds.length) return;
    const selectInitialTracks = !initializedSelection.current && preselectTracks;
    initializedSelection.current = true;
    setSelectedIds((current) => {
      const available = new Set(authorizedIds);
      const retained = [...current].filter((id) => available.has(id));
      return new Set(selectInitialTracks ? authorizedIds.slice(0, demo ? 8 : undefined) : retained);
    });
  }, [authorizedIds, demo, preselectTracks]);

  useEffect(() => {
    const selected = authorizedTracks.filter(({ id }) => selectedIds.has(id));
    if (!selected.some(({ id }) => id === referenceTrackId)) {
      setReferenceTrackId(selected[0]?.id ?? "");
    }
  }, [authorizedTracks, referenceTrackId, selectedIds]);

  const backend = backends.find(({ id }) => id === backendId);
  const referenceBackend = backends.find(({ id }) => id === referenceBackendId);
  const referenceRepresentations = referenceBackend?.supported_representations ?? [];
  const selectedReferenceRepresentation = referenceRepresentations.find((item) => representationKey(item) === referenceRepresentationKey)
    ?? referenceRepresentations.find((item) => representationKey(item) === representationKey(referenceBackend?.default_representation ?? { layer: "", pooling: "", segment: "" }))
    ?? referenceRepresentations[0];
  const selectedTracks = authorizedTracks.filter(({ id }) => selectedIds.has(id));
  const matchingTracks = useMemo(() => authorizedTracks.filter((track) => `${track.name} ${track.artist} ${track.album}`.toLocaleLowerCase().includes(trackFilter.trim().toLocaleLowerCase())), [authorizedTracks, trackFilter]);
  const toolRuns = runs.filter(({ kind }) => tool === "similarity" ? kind === "reference-ranking" : kind === "text-ranking");
  const activeRun = toolRuns.find(({ id }) => id === activeRunId) ?? toolRuns[0];
  const promptValidation = validateSemanticPrompts(promptRows.map(({ value }) => value), backend?.max_labels ?? 1);
  const rawScoreOptions = activeRun?.kind === "text-ranking"
    ? activeRun.prompts.map((label) => ({ label, scoreKey: activeRun.scoreKeysByNormalizedLabel[normalizeSemanticPrompt(label)] })).filter((option): option is { label: string; scoreKey: string } => Boolean(option.scoreKey))
    : [];
  const effectivePositiveScoreKey = rawScoreOptions.some(({ scoreKey }) => scoreKey === positiveScoreKey) ? positiveScoreKey : rawScoreOptions[0]?.scoreKey ?? "";
  const effectiveNegativeScoreKey = rawScoreOptions.some(({ scoreKey }) => scoreKey === negativeScoreKey && scoreKey !== effectivePositiveScoreKey)
    ? negativeScoreKey
    : rawScoreOptions.find(({ scoreKey }) => scoreKey !== effectivePositiveScoreKey)?.scoreKey ?? "";
  const contrast = useMemo(() => {
    if (!activeRun || activeRun.kind !== "text-ranking" || !effectivePositiveScoreKey || !effectiveNegativeScoreKey) return null;
    const positiveLabel = rawScoreOptions.find(({ scoreKey }) => scoreKey === effectivePositiveScoreKey)?.label;
    const negativeLabel = rawScoreOptions.find(({ scoreKey }) => scoreKey === effectiveNegativeScoreKey)?.label;
    if (!positiveLabel || !negativeLabel) return null;
    return deriveSemanticContrast({ run: activeRun, positiveScoreKey: effectivePositiveScoreKey, negativeScoreKey: effectiveNegativeScoreKey, positiveLabel, negativeLabel });
  }, [activeRun, effectiveNegativeScoreKey, effectivePositiveScoreKey, rawScoreOptions]);
  const activeScoreKey = activeRun?.kind === "reference-ranking"
    ? activeRun.scoreKey
    : activeRun && (Object.values(activeRun.scoreKeysByNormalizedLabel).includes(selectedScoreKey) || contrast?.scoreKey === selectedScoreKey)
      ? selectedScoreKey
      : activeRun?.scoreKey ?? "";
  const selectedContrast = contrast?.scoreKey === activeScoreKey ? contrast : null;
  const derivedMatrixColumn = useMemo(() => contrast ? {
    scoreKey: contrast.scoreKey,
    label: contrast.label,
    scoresByTrack: contrast.scoresByTrack,
  } : null, [contrast]);
  const resultRows = useMemo(() => {
    if (!activeRun) return [];
    const metadata = new Map(activeRun.trackSnapshots.map((track) => [track.trackId, track]));
    const sorted = activeRun.results.map((result) => ({ result, track: metadata.get(result.trackId), score: result.scores.find(({ key }) => key === activeRun.scoreKey)?.score ?? null }))
      .sort((left, right) => {
        if (left.score == null || right.score == null) {
          if (left.score == null && right.score == null) return left.result.trackId.localeCompare(right.result.trackId);
          return left.score == null ? 1 : -1;
        }
        const difference = sortDirection === "descending" ? right.score - left.score : left.score - right.score;
        return difference || left.result.trackId.localeCompare(right.result.trackId);
      });
    let neighborRank = 0;
    return sorted.map((row) => ({
      ...row,
      neighborRank: activeRun.kind === "reference-ranking" && row.result.trackId !== activeRun.referenceTrackId && row.score != null
        ? ++neighborRank
        : null,
    }));
  }, [activeRun, sortDirection]);
  const oversized = Boolean(backend && selectedTracks.length > backend.max_tracks);
  const selectionLimit = ((tool === "similarity" ? referenceBackend : tool === "groups" ? backends.find(({ available, capabilities }) => available && capabilities.includes("embedding_extraction")) : backend)?.max_tracks ?? 100);
  const referenceOversized = Boolean(referenceBackend && selectedTracks.length > referenceBackend.max_tracks);
  const semanticSetupAvailable = canProvisionSemanticModels() && backends.some(({ available }) => !available);

  async function installSemanticModels() {
    setSetupBusy(true);
    setSetupStatus("Downloading pinned semantic models and running real inference checks. Keep Flowset open; this can take a while.");
    try {
      const result = await provisionSemanticModels({ acceptRestrictedWeights, acceptTrustedCode });
      const refreshed = await getSemanticCapabilities();
      setBackends(refreshed);
      setSetupStatus(result);
      const firstText = refreshed.find((item) => item.available && item.capabilities.includes("text_similarity"));
      const firstReference = refreshed.find((item) => item.available && item.capabilities.includes("reference_similarity"));
      if (firstText) setBackendId(firstText.id);
      if (firstReference) setReferenceBackendId(firstReference.id);
    } catch (reason) {
      setSetupStatus(reason instanceof Error ? reason.message : "Semantic model setup failed.");
    } finally {
      setSetupBusy(false);
    }
  }
  const staleSource = Boolean(activeRun && activeRun.sourceTrackSetFingerprint !== fingerprintTrackIds(tracks.map(({ id }) => id)));
  const hasPromotableScores = selectedContrast
    ? selectedContrast.scoresByTrack.size > 0
    : Boolean(activeRun?.results.some((result) => result.status === "complete" && result.scores.some(({ key }) => key === activeScoreKey)));
  const selectedScoreLabel = selectedContrast?.label
    ?? (activeRun?.kind === "reference-ranking" ? "the similarity score" : rawScoreOptions.find(({ scoreKey }) => scoreKey === activeScoreKey)?.label)
    ?? "the selected score";
  const selectedScoreValues = activeRun?.results.map((result) => selectedContrast?.scoresByTrack.get(result.trackId)?.score
    ?? result.scores.find(({ key }) => key === activeScoreKey)?.score
    ?? null) ?? [];
  const availableCellCount = activeRun?.results.reduce((count, result) => count + result.scores.length, 0) ?? 0;
  const totalCellCount = (activeRun?.trackIds.length ?? 0) * (activeRun?.prompts.length ?? 0);

  async function runExperiment() {
    if (!backend || !selectedTracks.length || promptValidation.error) return;
    const revision = ++searchRevision.current;
    setBusy(true);
    const createdAt = new Date().toISOString();
    try {
      const response = demo ? demoRank(selectedTracks, promptValidation.labels) : await batchSemanticRanking({ backend,
        audioPaths: Object.fromEntries(selectedTracks.map(({ id }) => [id, audioPaths[id]])),
        shouldStop: () => revision !== searchRevision.current, onProgress: setStatus,
        runBatch: (paths) => rankSemanticAudio({ backendId: backend.id, labels: promptValidation.labels, audioPaths: paths }),
      });
      if (revision !== searchRevision.current) return;
      const completedAt = new Date().toISOString();
      const run = createTextRankingRun({ id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}`, labels: promptValidation.labels, tracks: selectedTracks, sourceTrackIds: tracks.map(({ id }) => id), backend: response.backend ?? backend, response, createdAt, completedAt });
      onRunsChange(rememberSemanticRun(runs, run));
      setActiveRunId(run.id);
      setSelectedScoreKey(run.scoreKey);
      setPositiveScoreKey("");
      setNegativeScoreKey("");
      setStatus(`${run.results.filter(({ status: resultStatus }) => resultStatus === "complete").length} ranked · ${run.results.filter(({ status: resultStatus }) => resultStatus !== "complete").length} unavailable. Recipe unchanged.`);
    } catch (reason) {
      if (revision === searchRevision.current) setStatus(reason instanceof Error ? reason.message : "Semantic ranking failed.");
    } finally { if (revision === searchRevision.current) setBusy(false); }
  }

  async function runReferenceExperiment() {
    const referenceTrack = selectedTracks.find(({ id }) => id === referenceTrackId);
    if (!referenceBackend || !referenceTrack || !selectedReferenceRepresentation || selectedTracks.length < 2) return;
    const revision = ++searchRevision.current;
    setBusy(true);
    const createdAt = new Date().toISOString();
    try {
      const response = demo ? demoRank(selectedTracks, [`Similar to ${referenceTrack.name}`], referenceTrack) : await batchSemanticRanking({
        backend: referenceBackend,
        referenceTrackId: referenceTrack.id,
        audioPaths: Object.fromEntries(selectedTracks.map(({ id }) => [id, audioPaths[id]])),
        shouldStop: () => revision !== searchRevision.current, onProgress: setReferenceStatus,
        runBatch: (paths) => rankSemanticReference({
        backendId: referenceBackend.id,
        referenceTrackId: referenceTrack.id,
        audioPaths: paths,
        representation: selectedReferenceRepresentation,
        }),
      });
      if (revision !== searchRevision.current) return;
      const completedAt = new Date().toISOString();
      const run = createReferenceRankingRun({
        id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}`,
        referenceTrack,
        tracks: selectedTracks,
        sourceTrackIds: tracks.map(({ id }) => id),
        backend: response.backend ?? referenceBackend,
        response,
        createdAt,
        completedAt,
      });
      onRunsChange(rememberSemanticRun(runs, run));
      setActiveRunId(run.id);
      setSelectedScoreKey(run.scoreKey);
      setReferenceStatus(`${Math.max(0, run.results.filter(({ status: resultStatus }) => resultStatus === "complete").length - 1)} neighbors inspected · Recipe unchanged.`);
    } catch (reason) {
      if (revision === searchRevision.current) setReferenceStatus(reason instanceof Error ? reason.message : "MERT neighbor search failed.");
    } finally { if (revision === searchRevision.current) setBusy(false); }
  }

  function promote() {
    if (!hasDraft || !activeRun || !activeScoreKey || staleSource || !hasPromotableScores || !Object.values(scopes).some(Boolean)) return;
    const byTrack = new Map(activeRun.results.map((result) => {
      const derivedScore = selectedContrast?.scoresByTrack.get(result.trackId);
      return [result.trackId, derivedScore ? [derivedScore] : result.scores.filter(({ key }) => key === activeScoreKey)];
    }));
    const promoted = onPromote({ runId: activeRun.id, scoreKey: activeScoreKey, scopes }, byTrack);
    setStatus(promoted ? "Selected score promoted to the chosen recipe scopes." : "Promotion blocked because the selected source set changed.");
  }

  return <div className="grid grid-cols-[minmax(0,1fr)] gap-8">
    <section>
      <h1 className="font-display text-3xl font-semibold sm:text-4xl">Analysis tools</h1>
      {onSelectSource && <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label="Analysis source">
        <button type="button" className="secondary-button min-h-11 aria-pressed:border-acid/60 aria-pressed:bg-acid/10 aria-pressed:text-acid" aria-pressed={!demo} onClick={() => !demo || onSelectSource("local")}>My library</button>
        <button type="button" className="secondary-button min-h-11 aria-pressed:border-acid/60 aria-pressed:bg-acid/10 aria-pressed:text-acid" aria-pressed={demo} onClick={() => demo || onSelectSource("demo")}>Demo tracks</button>
      </div>}
      {demo && <p className="mt-3 text-sm text-acid">Demo mode uses fictional tracks and illustrative scores. Choose My library for audio playback and model analysis.</p>}
    </section>

    {semanticSetupAvailable && <section className="rounded-lg border border-amber-300/30 bg-amber-200/[0.035] p-5" aria-labelledby="semantic-setup-heading">
      <p className="eyebrow">One-time setup</p>
      <h2 id="semantic-setup-heading" className="mt-2 font-display text-xl font-semibold">Install local semantic models</h2>
      <p className="mt-2 max-w-3xl text-sm text-mist/65">Flowset will download checksum-pinned CLAP, MuQ-MuLan, and MERT assets into Application Support, then activate them only after all three pass generated-audio inference. Allow roughly 9 GB plus temporary download space.</p>
      <div className="mt-4 grid gap-3 text-sm">
        <label><input type="checkbox" checked={acceptRestrictedWeights} onChange={(event) => setAcceptRestrictedWeights(event.target.checked)} /> I confirm personal, non-commercial use and accept the CC-BY-NC-4.0 restrictions on MuQ-MuLan and MERT weights.</label>
        <label><input type="checkbox" checked={acceptTrustedCode} onChange={(event) => setAcceptTrustedCode(event.target.checked)} /> I approve executing the pinned, checksummed MERT checkpoint code locally.</label>
      </div>
      <button type="button" className="primary-button mt-4" disabled={setupBusy || !acceptRestrictedWeights || !acceptTrustedCode} onClick={installSemanticModels}>{setupBusy ? "Installing and verifying…" : "Install CLAP, MuQ-MuLan, and MERT"}</button>
      {setupStatus && <p role="status" className="mt-3 text-xs text-mist/60">{setupStatus}</p>}
    </section>}

    {tool !== "runs" && <section className="rounded-lg border border-line px-4 pb-4" aria-label="Track selection">
      <fieldset className="mt-4 min-w-0"><legend className="font-display text-xl font-semibold">Tracks to analyze ({selectedTracks.length})</legend>
        <p className="mt-2 text-sm text-mist/75">Find a track by title, artist, or album. Tap a row to select it, or use Select all matches.</p>
        {catalogStatus && (catalogStatus.error ? <p role="alert" className="mt-3 text-sm text-amber-200">{catalogStatus.error} <button type="button" className="secondary-button" onClick={catalogStatus.retry}>Retry</button></p> :
          <p role="status" className="mt-3 text-sm text-mist/75">Loading your library{catalogStatus.count ? ` · ${catalogStatus.count.toLocaleString()} tracks found` : "…"}. You can select tracks as they appear.</p>)}
        {!demo && onBrowseLibrary && <button type="button" className="secondary-button mt-3" onClick={onBrowseLibrary}>Browse in Library</button>}
        {!demo && onBrowseLibrary && <p className="mt-2 text-xs text-mist/70">Open a folder in Library, select tracks, then tap Send to Analysis tools.</p>}
        <label className="control-field mt-3 max-w-sm"><span>Find tracks</span><input type="search" value={trackFilter} onChange={(event) => setTrackFilter(event.target.value)} placeholder="Title, artist, or album" /></label>
        {(matchingTracks.length > 0 || selectedIds.size > 0) && <div className="mt-2 flex flex-wrap gap-2">
          {matchingTracks.length > 0 && <button type="button" className="secondary-button" disabled={busy} onClick={() => setSelectedIds(new Set(matchingTracks.map(({ id }) => id)))}>Select all matches</button>}
          {matchingTracks.length > selectionLimit && <button type="button" className="secondary-button" disabled={busy} onClick={() => setSelectedIds(new Set(matchingTracks.slice(0, selectionLimit).map(({ id }) => id)))}>Select up to {selectionLimit} matches</button>}
          {selectedIds.size > 0 && <button type="button" className="secondary-button" disabled={busy} onClick={() => setSelectedIds(new Set())}>Clear track selection</button>}
        </div>}
        <p className="mt-2 text-xs text-mist/70">{matchingTracks.length} matching tracks · {selectedTracks.length} selected</p>
        {!matchingTracks.length && (trackFilter ? <p className="mt-2 text-sm text-mist/70">{catalogStatus && !catalogStatus.error ? "No matches yet. Results update as more tracks load." : "No matches. Try a different title, artist, or album."}</p> : !catalogStatus && <p className="mt-3 text-sm text-mist/70">{demo ? "Loading demo tracks…" : "Open a folder in Library to choose tracks."}</p>)}
        <ResultPages page={trackPage} total={matchingTracks.length} onChange={setTrackPage} label="Track selection pages" />
        <div className="mt-2 grid max-h-80 gap-2 overflow-y-auto sm:grid-cols-2">{matchingTracks.slice(trackPage * 50, (trackPage + 1) * 50).map((track) => <label key={track.id} className="flex min-h-11 cursor-pointer items-center gap-2 rounded border border-line p-2"><input type="checkbox" className="shrink-0 accent-acid" checked={selectedIds.has(track.id)} onChange={(event) => setSelectedIds((current) => { const next = new Set(current); event.target.checked ? next.add(track.id) : next.delete(track.id); return next; })} /> <span className="min-w-0 break-words">{track.name} · {track.artist}</span></label>)}</div>
      </fieldset>
    </section>}

    <section aria-labelledby="analysis-tool-heading">
      <h2 id="analysis-tool-heading" className="font-display text-xl font-semibold">Choose a tool</h2>
      <div className="mt-4 grid gap-2 sm:grid-cols-2" role="group" aria-label="Analysis tool">
        {([
          ["descriptions", "Compare descriptions", "Score the selected tracks against one or more descriptions."],
          ["similarity", "Compare with a track", "Pick one of the selected tracks as a reference and rank the others."],
          ["groups", "Explore sound groups", "Find clusters of related tracks in your selection."],
          ["runs", "Compare past searches", "See where two completed searches agree or disagree. Reuses saved scores."],
        ] as const).map(([id, title, guidance]) => <button key={id} type="button" aria-pressed={tool === id} onClick={() => setTool(id)} className={`rounded-lg border p-3 text-left ${tool === id ? "border-acid/70 bg-acid/10" : "border-line"}`}>
          <strong className="block">{title}</strong><span className="mt-1 block text-sm text-mist/70">{guidance}</span>
        </button>)}
      </div>
      {!demo && onOpenDiscovery && <button type="button" className="secondary-button mt-4" onClick={onOpenDiscovery}>Search the whole library</button>}
    </section>

    <section hidden={tool !== "descriptions"} className="rounded-lg border border-line p-5" aria-labelledby="experiment-heading">
      <h2 id="experiment-heading" className="font-display text-xl font-semibold">Compare music descriptions</h2>
      <div className="mt-4 grid gap-4">
        <label>Backend<select aria-label="Lab backend" className="mt-1 w-full rounded border border-line bg-ink p-2" value={backendId} onChange={(event) => setBackendId(event.target.value)}>{backends.filter((item) => item.capabilities.includes("text_similarity")).map((item) => <option key={item.id} value={item.id}>{item.display_name}{item.available ? "" : " (unavailable)"}</option>)}</select></label>
      </div>
      <SemanticPromptComposer
        rows={promptRows}
        maxPrompts={backend?.max_labels ?? 1}
        validationError={promptValidation.error}
        onChange={setPromptRows}
        onUseExamples={() => setPromptRows(SEMANTIC_PROMPT_EXAMPLES.slice(0, backend?.max_labels ?? 1).map((value, index) => ({ id: `example-${index}`, value })))}
      />
      {oversized && <p role="note" className="mt-3 text-mist/65">All selected tracks will be searched in small sequential batches.</p>}
      <button type="button" className="primary-button mt-4" disabled={busy || !backend?.available || Boolean(promptValidation.error) || !selectedTracks.length} onClick={runExperiment}>{busy ? "Running…" : "Run prompt matrix"}</button>
      {busy && <button type="button" className="secondary-button ml-3" onClick={() => { searchRevision.current += 1; setBusy(false); setStatus("Search stopped. The current batch may finish caching."); setReferenceStatus("Search stopped. The current batch may finish caching."); }}>Stop search</button>}
      <p role="status" className="mt-3 text-xs text-mist/60">{status}</p>
    </section>

    <section hidden={tool !== "similarity"} className="rounded-lg border border-line p-5" aria-labelledby="reference-heading">
      <h2 id="reference-heading" className="mt-2 font-display text-xl font-semibold">Find tracks like a reference</h2>
      <p className="mt-2 max-w-3xl text-sm text-mist/65">{demo ? "Select at least two demo tracks, then choose one as the reference." : "Select at least two tracks, then pick a reference. Listen to its closest matches before using them in a transition."}</p>
      <label className="mt-4 block">Reference backend
        <select aria-label="Reference backend" className="mt-1 w-full rounded border border-line bg-ink p-2" value={referenceBackendId} onChange={(event) => setReferenceBackendId(event.target.value)}>
          {backends.filter((item) => item.capabilities.includes("reference_similarity")).map((item) => <option key={item.id} value={item.id}>{item.display_name}{item.available ? "" : " (unavailable)"}</option>)}
        </select>
      </label>
      <div className="mt-4"><ReferenceTrackPicker tracks={selectedTracks} audioPaths={audioPaths} value={referenceTrackId} onChange={setReferenceTrackId} /></div>
      {selectedReferenceRepresentation ? <div className="mt-4 rounded border border-line bg-black/10 p-3 text-xs">
        <label className="font-semibold">Audio segment<select aria-label="Audio representation" className="mt-1 w-full rounded border border-line bg-ink p-2" value={representationKey(selectedReferenceRepresentation)} onChange={(event) => setReferenceRepresentationKey(event.target.value)}>{referenceRepresentations.map((item) => <option key={representationKey(item)} value={representationKey(item)}>{segmentLabel(referenceBackendId, item.segment)}</option>)}</select></label>
      </div> : <p className="mt-4 text-xs text-amber-200">Track comparison needs an available local model with audio embeddings.</p>}
      {referenceOversized && <p role="note" className="mt-3 text-mist/65">All selected tracks will be searched in small batches using the same reference.</p>}
      <button type="button" className="primary-button mt-4" disabled={busy || !referenceBackend?.available || !selectedReferenceRepresentation || !referenceTrackId || selectedTracks.length < 2} onClick={runReferenceExperiment}>{busy ? "Running…" : "Inspect nearest neighbors"}</button>
      <p role="status" className="mt-3 text-xs text-mist/60">{referenceStatus}</p>
    </section>

    {tool === "groups" && <SemanticEmbeddingExplorer tracks={selectedTracks} audioPaths={audioPaths} backends={backends} demo={demo} />}

    {activeRun && <section hidden={tool === "groups" || tool === "runs"} aria-labelledby="results-heading">
      <div className="flex flex-wrap items-end justify-between gap-3"><div><p className="eyebrow">Recent run</p><h2 id="results-heading" className="font-display text-xl font-semibold">{activeRun.kind === "reference-ranking" ? activeRun.query : activeRun.prompts.join(" · ")}</h2><p className="text-xs text-mist/60">{activeRun.backend.display_name} · revision {activeRun.backend.model} · {activeRun.status} · {activeRun.durationMs} ms</p><p className="mt-1 font-mono text-[10px] text-mist/45">{availableCellCount}/{totalCellCount} score cells available · {totalCellCount - availableCellCount} missing · {activeRun.trackSetFingerprint}</p></div>
      <label className="min-w-0 max-w-full">Recent runs<select className="block max-w-full" aria-label="Recent experiment run" value={activeRun.id} onChange={(event) => { setActiveRunId(event.target.value); setSelectedScoreKey(""); setPositiveScoreKey(""); setNegativeScoreKey(""); }}>{toolRuns.map((run) => <option key={run.id} value={run.id}>{run.query}{run.prompts.length > 1 ? ` +${run.prompts.length - 1}` : ""} · {run.createdAt}</option>)}</select></label></div>
      {activeRun.kind === "reference-ranking" && <ResultPages page={resultPage} total={resultRows.length} onChange={setResultPage} label="Neighbor pages" />}
      {activeRun.kind === "reference-ranking" ? <div className="mt-4 min-w-0 overflow-x-auto"><table className="w-full text-left text-sm"><caption className="sr-only">Nearest-neighbor results</caption><thead><tr><th>Neighbor</th><th>Track</th><th>Status</th><th>Model provenance</th><th><button type="button" onClick={() => setSortDirection((current) => current === "descending" ? "ascending" : "descending")}>Similarity {sortDirection === "descending" ? "↓" : "↑"}</button></th><th>Preview</th></tr></thead>
      <tbody>{resultRows.slice(resultPage * 50, (resultPage + 1) * 50).map(({ result, track, score, neighborRank }) => <tr key={result.trackId} className="border-t border-line"><td>{result.trackId === activeRun.referenceTrackId ? "Reference" : neighborRank == null ? "—" : `#${neighborRank}`}</td><td className="py-3"><strong>{track?.name ?? result.trackId}</strong><br/><span className="text-xs text-mist/60">{track ? `${track.artist} · ${track.album}` : "Metadata unavailable"}</span></td><td>{result.status}{result.error ? ` · ${result.error}` : ""}</td><td>{activeRun.backend.id}<br/><span className="text-xs">{activeRun.backend.model}</span>{activeRun.representation && <span className="block text-xs">{activeRun.representation.layer} · {activeRun.representation.pooling} · {activeRun.representation.segment.replaceAll("_", " ")}</span>}</td><td>{score == null ? "—" : score.toFixed(4)}</td><td>{audioPaths[result.trackId] ? <audio aria-label={`Preview ${track?.name ?? result.trackId}`} controls preload="none" src={localAudioPreviewUrl(audioPaths[result.trackId])} /> : "Unavailable"}</td></tr>)}</tbody></table></div> : <SemanticScoreMatrix
        run={activeRun}
        selectedScoreKey={activeScoreKey}
        sortDirection={sortDirection}
        audioPaths={audioPaths}
        derivedColumn={derivedMatrixColumn}
        onSelectScoreKey={setSelectedScoreKey}
        onSort={(scoreKey) => {
          if (activeScoreKey !== scoreKey) { setSelectedScoreKey(scoreKey); setSortDirection("descending"); }
          else setSortDirection((current) => current === "descending" ? "ascending" : "descending");
        }}
      />}
      {activeRun.kind === "text-ranking" && <SemanticContrastControl
        options={rawScoreOptions}
        positiveScoreKey={effectivePositiveScoreKey}
        negativeScoreKey={effectiveNegativeScoreKey}
        contrast={contrast}
        selected={Boolean(selectedContrast)}
        onPositiveChange={setPositiveScoreKey}
        onNegativeChange={setNegativeScoreKey}
        onSelectContrast={() => { if (contrast) setSelectedScoreKey(contrast.scoreKey); }}
      />}
      <SemanticPromptDiagnostics label={selectedScoreLabel} values={selectedScoreValues} derivedFormula={selectedContrast?.formula} />
      <div className="mt-5 rounded-xl border border-acid/20 bg-acid/[0.035] p-4" aria-label="Score promotion action bar"><fieldset><legend>Promote selected score to recipe</legend><p className="mt-1 text-xs text-mist/55">Only <strong>{selectedScoreLabel}</strong> will be merged into track data.{selectedContrast ? " This is a Flowset-derived contrast, not direct model output." : ""}</p><div className="mt-3 flex flex-wrap gap-4">{ALL_SCOPES.map((scope) => <label key={scope} className="capitalize"><input type="checkbox" checked={scopes[scope]} onChange={(event) => setScopes((current) => ({ ...current, [scope]: event.target.checked }))} /> {scope === "sort" ? "ordering / sort" : scope}</label>)}</div></fieldset>
      {staleSource && <p role="alert" className="mt-3 text-amber-200">The selected source set changed after this experiment. Run it again before promotion.</p>}
      {!hasDraft && <p className="mt-3 text-sm text-mist/70">Create a playlist draft in Find &amp; curate to apply these scores to a recipe.</p>}
      {!hasPromotableScores && <p role="alert" className="mt-3 text-amber-200">The selected score produced no usable values to promote.</p>}
      <button type="button" className="primary-button mt-3" onClick={promote} disabled={!hasDraft || staleSource || !hasPromotableScores || !Object.values(scopes).some(Boolean)}>Promote selected score to recipe</button></div>
    </section>}
    {tool === "runs" && <SemanticRunComparison runs={runs} audioPaths={audioPaths} onPromote={onPromote} canPromote={hasDraft} />}
    {!demo && <details className="rounded-lg border border-line px-4 py-3 text-sm text-mist/70">
      <summary className="cursor-pointer">Model setup and technical details</summary>
      <ul className="mt-3 grid gap-2">{backends.map((item) => <li key={item.id}>
        <strong>{item.display_name}</strong> · {item.available ? "Ready" : item.detail || "Setup needed"}
        {modelUse[item.id] && <p>{modelUse[item.id]}</p>}
        {item.available && <p>{item.model}</p>}
        {item.license_note && <p>{item.license_note}</p>}
      </li>)}</ul>
    </details>}
  </div>;
}
