import { useEffect, useMemo, useRef, useState } from "react";
import { getSemanticCapabilities, localAudioPreviewUrl, rankSemanticAudio, rankSemanticReference } from "../lib/api";
import type { SemanticBackendCapabilities, SemanticRankResponse, Track } from "../lib/types";
import { batchSemanticRanking } from "../lib/semantic/batchRanking";
import { ReferenceTrackPicker } from "./ReferenceTrackPicker";

export type ListeningPreset = "journey" | "crates";
const MODES = [
  { id: "vibe", title: "Describe a vibe", detail: "Find music that matches a description." },
  { id: "neighbors", title: "More like this", detail: "Find songs that sound like a reference track." },
  { id: "journey", title: "Build an energy journey", detail: "Move from a gentle start to a stronger finish." },
  { id: "crates", title: "Make mood crates", detail: "Group by mood and organize by energy." },
] as const;
type Mode = typeof MODES[number]["id"];

export function MusicDiscovery({ tracks, audioPaths, fixture, canJourney, canCrates, journeyParameter = "energy", scope, onScopeChange, libraryStatus, initialReference, onApplyRanking, onPreset, onAdvanced }: {
  tracks: readonly Track[];
  audioPaths: Record<string, string>;
  fixture: boolean;
  canJourney: boolean;
  canCrates: boolean;
  journeyParameter?: "energy" | "arousal";
  scope?: "library" | "sources";
  onScopeChange?: (scope: "library" | "sources") => void;
  libraryStatus?: { ready: boolean; count: number; error: string; skipped: number; refresh: () => void };
  initialReference?: Track;
  onApplyRanking: (ranking: SemanticRankResponse, name: string) => void;
  onPreset: (preset: ListeningPreset) => void;
  onAdvanced: () => void;
}) {
  const [mode, setMode] = useState<Mode>(initialReference ? "neighbors" : "vibe");
  const [backends, setBackends] = useState<SemanticBackendCapabilities[]>([]);
  const [checkingModels, setCheckingModels] = useState(true);
  const [backendId, setBackendId] = useState("");
  const [query, setQuery] = useState("");
  const [referenceId, setReferenceId] = useState(initialReference?.id ?? "");
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [result, setResult] = useState<{ ranking: SemanticRankResponse; name: string; source: string } | null>(null);
  const revision = useRef(0);
  const source = useMemo(() => JSON.stringify(tracks.map(({ id }) => [id, audioPaths[id] ?? ""]).sort()), [tracks, audioPaths]);
  useEffect(() => {
    let stale = false;
    getSemanticCapabilities().then((items) => { if (!stale) setBackends(items); })
      .catch(() => { if (!stale) setStatus("Model status unavailable. Open model tools to check setup."); })
      .finally(() => { if (!stale) setCheckingModels(false); });
    return () => { stale = true; };
  }, []);
  useEffect(() => {
    revision.current += 1;
    setPage(0);
    setResult(null);
    setBusy(false);
    setStatus("");
    return () => { revision.current += 1; };
  }, [source, mode, query, backendId, referenceId]);
  const candidates = backends.filter((item) => item.capabilities.includes(mode === "neighbors" ? "reference_similarity" : "text_similarity"));
  const preferred = mode === "neighbors" ? "local-mert" : "local-muq-mulan";
  const backend = candidates.find(({ id }) => id === backendId)
    ?? candidates.find(({ id, available }) => id === preferred && available)
    ?? candidates.find(({ available }) => available) ?? candidates[0];
  const authorized = useMemo(() => tracks.filter(({ id }) => audioPaths[id]), [tracks, audioPaths]);
  const reference = authorized.find(({ id }) => id === referenceId);
  const representation = backend?.default_representation ?? backend?.supported_representations?.[0];
  const oversized = Boolean(backend && authorized.length > backend.max_tracks);
  const batchReference = Boolean(backend && backend.max_tracks >= (mode === "neighbors" ? 2 : 1));
  const ready = !fixture && backend?.available && authorized.length > 0 && (!oversized || batchReference) && (mode === "neighbors" ? authorized.length > 1 && reference && representation : query.trim());
  const rows = useMemo(() => {
    if (!result || result.source !== source) return [];
    const resultById = new Map(result.ranking.results.map((item) => [item.track_id, item]));
    return tracks.map((track) => {
      const item = resultById.get(track.id);
      return { track, score: item?.scores.find(({ key }) => key === result.ranking.score_key)?.score ?? null };
    }).sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity) || a.track.id.localeCompare(b.track.id));
  }, [result, source, tracks]);
  async function discover() {
    if (!ready || !backend) return;
    const request = ++revision.current;
    setBusy(true);
    setPage(0);
    setResult(null);
    setStatus("Listening to the selected audio…");
    try {
      const paths = Object.fromEntries(authorized.map(({ id }) => [id, audioPaths[id]]));
      const ranking = await batchSemanticRanking({
        backend, audioPaths: paths,
        referenceTrackId: mode === "neighbors" ? reference?.id : undefined,
        shouldStop: () => request !== revision.current,
        onProgress: setStatus,
        runBatch: (batchPaths) => mode === "neighbors" && reference && representation
          ? rankSemanticReference({ backendId: backend.id, referenceTrackId: reference.id, audioPaths: batchPaths, representation })
          : rankSemanticAudio({ backendId: backend.id, label: query.trim(), audioPaths: batchPaths }),
      });
      if (request !== revision.current) return;
      setResult({ ranking, name: mode === "neighbors" ? `More like ${reference?.name}` : query.trim(), source });
      setStatus("Audition your matches, then use this order in the playlist preview.");
    } catch (reason) {
      if (request === revision.current) setStatus(reason instanceof Error ? reason.message : "Discovery failed. Try again.");
    } finally { if (request === revision.current) setBusy(false); }
  }
  const measurement = journeyParameter === "arousal" ? "arousal" : "energy";
  const scalar = mode === "journey" || mode === "crates";
  const topDraft = scope === "library" && tracks.length > 5000;
  return <section className="music-discovery" aria-labelledby="discovery-heading">
    <h1 id="discovery-heading" className="font-display text-3xl font-semibold">What do you want to play?</h1>
    {onScopeChange && <div className="mt-4 flex flex-wrap items-end gap-3">
      <label className="control-field"><span>Search in</span><select value={scope} onChange={(event) => onScopeChange(event.target.value === "library" ? "library" : "sources")}>
        <option value="library">Entire library</option><option value="sources">Selected sources</option>
      </select></label>
      {libraryStatus?.ready && <button type="button" className="secondary-button" onClick={libraryStatus.refresh}>Refresh library</button>}
    </div>}
    {libraryStatus && <div className="mt-3 text-sm text-mist/70">
      {libraryStatus.error ? <p role="alert">{libraryStatus.error} <button className="secondary-button" type="button" onClick={libraryStatus.refresh}>Retry</button></p>
        : libraryStatus.ready ? <p>{tracks.length.toLocaleString()} {tracks.length === 1 ? "track" : "tracks"} in your local library{libraryStatus.skipped ? ` · ${libraryStatus.skipped} files or folders could not be read` : ""}</p>
        : <p role="status">Reading your library{libraryStatus.count ? ` · ${libraryStatus.count.toLocaleString()} tracks found` : "…"}</p>}
    </div>}
    <div className="discovery-modes" role="group" aria-label="Listening mode">
      {MODES.map((item) => <button key={item.id} type="button" aria-pressed={mode === item.id} onClick={() => setMode(item.id)} className={`discovery-mode ${mode === item.id ? "active" : ""}`}><strong>{item.title}</strong><span>{item.detail}</span></button>)}
    </div>
    <div className="discovery-workbench">
      {scalar ? <>
        <h3 className="font-display text-lg">{mode === "journey" ? "One playlist. A steady rise in energy." : "Three moods. Two energy sections in each."}</h3>
        <p>{mode === "journey" ? `Keep all selected songs together and sort from low to high ${measurement}.` : `Split by valence (musical positivity), subgroup by ${measurement}, then sort each section by tempo.`} Every track stays inspectable, including tracks with missing measurements.</p>
        {journeyParameter === "arousal" && <p>Uses Essentia arousal: calm or sleepy → alert or excited. This is a mood estimate, distinct from loudness.</p>}
        <p>{fixture ? "Uses fictional demo measurements." : "Uses measurements saved in Library. Analyze your tracks there to add missing measurements."}</p>
        <button type="button" className="primary-button" disabled={mode === "journey" ? !canJourney : !canCrates} onClick={() => { onPreset(mode); setStatus("Recipe applied. Inspect the output preview below before export."); }}>Preview {mode === "journey" ? "energy journey" : "mood crates"}</button>
        {!(mode === "journey" ? canJourney : canCrates) && <p role="note">{topDraft ? "Narrow to selected sources with at most 5,000 tracks for this playlist preview." : "This playlist needs " + (mode === "journey" ? "energy or arousal measurements." : "valence, energy or arousal, and tempo measurements.")}</p>}
      </> : <>
        {fixture ? <p role="note">Demo playlists have fictional measurements, not audio for ML discovery. Try the energy journey or mood crates, or choose local sources below.</p> : <>
          {mode === "neighbors" ? <>
            {(reference || (libraryStatus && !libraryStatus.ready && initialReference?.id === referenceId)) && <p>Starting from <strong>{(reference ?? initialReference)?.name}</strong></p>}
            <details open={!reference}>
              <summary className="cursor-pointer py-2">{reference ? "Change reference track" : "Choose a reference track"}</summary>
              <ReferenceTrackPicker tracks={authorized} audioPaths={audioPaths} value={referenceId} onChange={setReferenceId} />
            </details>
          </> : <>
            <label className="control-field"><span>Describe the music</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Warm, hazy synths for a late-night drive" /></label>
            <div className="flex flex-wrap gap-2">{["Hypnotic sunrise", "Warm acoustic afternoon", "Dark driving bass"].map((example) => <button className="secondary-button" type="button" key={example} onClick={() => setQuery(example)}>{example}</button>)}</div>
          </>}
          <div className="flex flex-wrap items-center gap-3"><button type="button" className="primary-button" disabled={!ready || busy} onClick={discover}>{busy ? "Finding matches…" : "Find matches"}</button>{busy && <button type="button" className="secondary-button" onClick={() => { revision.current += 1; setBusy(false); setStatus("Stopped. The current batch may finish caching."); }}>Stop</button>}{!libraryStatus && <span>{authorized.length} of {tracks.length} tracks have local audio</span>}</div>
          {!tracks.length && scope !== "library" && <p><a className="text-acid underline" href="#sources-heading">Choose a source playlist</a> below to search a subset.</p>}
          {!checkingModels && !backend?.available && <p role="note">This search needs a local model. <button className="text-acid underline" type="button" onClick={onAdvanced}>Open Analysis tools</button> for setup options.</p>}
          {oversized && batchReference && <p role="note">Searches all {authorized.length.toLocaleString()} tracks in batches. Previous audio analysis is reused. A first search of a large library can take a while.</p>}
          {oversized && !batchReference && <p role="alert">Select at most {backend?.max_tracks} tracks for {backend?.display_name}; {authorized.length} have audio.</p>}
          <details className="text-sm text-mist/70"><summary className="cursor-pointer py-2">Search options</summary>
            <label className="control-field"><span>Scoring model</span><select value={backend?.id ?? ""} onChange={(event) => setBackendId(event.target.value)} aria-label="Discovery model">{!candidates.length && <option value="">{checkingModels ? "Checking models…" : "No compatible model available"}</option>}{candidates.map((item) => <option key={item.id} value={item.id}>{item.display_name}{item.available ? "" : " · setup needed"}</option>)}</select></label>
          </details>
        </>}
      </>}
      {status && <p role="status">{status}</p>}
      {(status.startsWith("Recipe applied.") || status.startsWith("Match order applied")) && <a className="text-sm text-acid underline" href="#outputs-heading">Review output preview</a>}
    </div>
    {result && rows.length > 0 && <section className="discovery-results" aria-label="Discovery matches">
      <header className="flex flex-wrap items-center justify-between gap-3"><div><h3 className="font-display text-lg">{result.name}</h3><p>{rows.filter(({ score }) => score != null).length}/{tracks.length} scored · closest matches first · {result.ranking.backend.display_name}</p></div><button type="button" className="primary-button" disabled={!rows.some(({ score }) => score != null)} onClick={() => { onApplyRanking(result.ranking, result.name); setStatus(topDraft ? "Match order applied to a draft of up to 50 matches. Review it before export." : "Match order applied to one playlist. All source tracks retained. Review the output preview before export."); }}>{topDraft ? "Preview top 50 matches" : "Use this order"}</button></header>
      <p className="mt-2 text-xs text-mist/65">Similarity is a model score, not a probability or a guarantee of a smooth transition. Unscored songs stay visible.</p>
      {rows.length > 50 && <nav aria-label="Match pages" className="flex items-center gap-3 my-3"><button className="secondary-button" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous matches</button><span>{page * 50 + 1}–{Math.min(rows.length, (page + 1) * 50)} of {rows.length}</span><button className="secondary-button" disabled={(page + 1) * 50 >= rows.length} onClick={() => setPage(page + 1)}>Next matches</button></nav>}
      <ol start={page * 50 + 1} className="discovery-track-list">{rows.slice(page * 50, (page + 1) * 50).map(({ track, score }) => <li key={track.id}><div><strong>{track.name}</strong><span>{track.artist}{track.id === referenceId ? " · Reference song" : ""}</span></div><span>{score == null ? "Not scored" : score.toFixed(3)}</span>{audioPaths[track.id] ? <audio aria-label={`Listen to ${track.name}`} controls preload="none" src={localAudioPreviewUrl(audioPaths[track.id])} /> : <span>No local audio</span>}</li>)}</ol>
    </section>}
  </section>;
}
