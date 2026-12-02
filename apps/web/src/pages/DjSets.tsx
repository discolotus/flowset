import { useEffect, useRef, useState } from "react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import {
  activeSetJob, cancelSetJob, EXAMPLE_SET_URL, getSetCapabilities, getSetJob, inspectSet,
  listSetJobs, SET_MODEL_IDS, SET_MODEL_NAMES, setTime, setTimestampUrl, startSetJob,
  type SetCapabilities, type SetJob, type SetJobSummary, type SetSegment, type SetSource,
  type SetTransition,
} from "../lib/djSets";
import { NUMERIC_PARAMETERS } from "../lib/parameters";
import "./djSets.css";

const PROMPTS = ["hypnotic repetitive electronic music", "driving energetic dance music", "warm melodic music", "dark tense music", "bright euphoric music", "percussive rhythmic music", "spacious atmospheric music", "music with prominent vocals"];
const featureName = (key: string) => NUMERIC_PARAMETERS.find((p) => p.value === key)?.label ?? key.replaceAll("_", " ");
const featureUnit = (key: string) => NUMERIC_PARAMETERS.find((p) => p.value === key)?.unit ?? "";
const number = (value: number | null | undefined, signed = false) => value == null ? "Unavailable" : `${signed && value > 0 ? "+" : ""}${value.toFixed(3).replace(/\.?0+$/, "")}`;
const message = (reason: unknown) => reason instanceof Error ? reason.message : "Could not complete that action.";
const origin = { youtube_chapter: "Uploader tracklist · unverified", provided_tracklist: "Your tracklist · unverified", shazam: "Shazam candidate", unidentified: "Unidentified" };

function featureValue(key: string, value: number | null): string {
  if (value == null) return "Unavailable";
  if (key === "key") return ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"][value] ?? "Unknown key";
  if (key === "mode") return value === 1 ? "Major" : "Minor";
  return number(value);
}

function ModelDetails({ segment }: { segment: SetSegment }) {
  return <div className="set-model-details">
    {SET_MODEL_IDS.map((id) => {
      const result = segment.analysis[id];
      return <section key={id}><h4>{SET_MODEL_NAMES[id]} <small>{result?.status ?? "Not run"}</small></h4>
        {result?.detail && <p>{result.detail}</p>}
        {result?.features && <dl className="set-stat-grid">{Object.entries(result.features).map(([key, value]) => <div key={key}><dt>{featureName(key)}</dt><dd>{featureValue(key, value)} {value != null && featureUnit(key)}</dd></div>)}</dl>}
        {result?.scores && <dl className="set-stat-grid">{Object.entries(result.scores).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{number(value)}</dd></div>)}</dl>}
        {result?.dimensions && <p>{result.dimensions} dimensions · vector norm {number(result.norm)}</p>}
        {result?.model && <p className="set-provenance">{result.model}{result.representation ? ` · ${result.representation}` : ""}</p>}
        {result?.notes?.map((note) => <p key={note}>{note}</p>)}
      </section>;
    })}
  </div>;
}

function Transition({ transition: t, segments }: { transition: SetTransition; segments: SetSegment[] }) {
  const left = segments.find((s) => s.id === t.from_id);
  const right = segments.find((s) => s.id === t.to_id);
  return <article className="set-transition">
    <header><span>{setTime(t.at_seconds)}</span><h3>{left?.title} <span aria-label="to">→</span> {right?.title}</h3></header>
    <div className="set-stat-grid set-transition-summary">
      <div><span>Tempo change</span><strong>{t.tempo ? `${number(t.tempo.raw_delta, true)} BPM` : "Unavailable"}</strong>{t.tempo && <small>{number(t.tempo.from_bpm)} → {number(t.tempo.to_bpm)} BPM</small>}</div>
      <div><span>Harmonic relationship</span><strong>{t.harmonic ? `${t.harmonic.from_key} → ${t.harmonic.to_key}` : "Unavailable"}</strong><small>{t.harmonic?.relation ?? "Needs key and mode from both excerpts"}</small></div>
      {SET_MODEL_IDS.filter((id) => id !== "essentia").map((id) => <div key={id}><span>{SET_MODEL_NAMES[id]} cosine similarity</span><strong>{number(t.similarities[id])}</strong><small>−1 to 1 · higher is more similar</small></div>)}
    </div>
    <details><summary>Inspect every measurement change</summary>
      {t.tempo && <p>With the next tempo ×{t.tempo.to_multiplier}: {number(t.tempo.octave_adjusted_delta, true)} BPM. Matching the raw tempos would change playback speed by {number(t.tempo.pitch_shift_percent, true)}%. Half/double-time readings are alternatives to inspect, not automatic corrections.</p>}
      <dl className="set-stat-grid">{Object.entries(t.feature_deltas).map(([key, value]) => <div key={key}><dt>Δ {featureName(key)}</dt><dd>{number(value, true)} {featureUnit(key)}</dd></div>)}</dl>
      {!Object.keys(t.feature_deltas).length && <p>No shared scalar measurements yet.</p>}
    </details>
  </article>;
}

function Report({ job }: { job: SetJob }) {
  const [tab, setTab] = useState<"tracks" | "transitions">("tracks");
  const [metric, setMetric] = useState("tempo");
  const candidates = job.segments.filter((s) => s.source === "shazam").length;
  const data = job.segments.map((s) => ({ time: s.start, title: s.title, value: s.analysis.essentia?.features?.[metric] ?? null }));
  const values = data.filter((row) => row.value != null);
  const measured = job.segments.filter((s) => SET_MODEL_IDS.some((id) => ["complete", "partial"].includes(s.analysis[id]?.status ?? ""))).length;
  function download() {
    const url = URL.createObjectURL(new Blob([JSON.stringify(job, null, 2)], { type: "application/json" }));
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = `flowset-dj-set-${job.id}.json`; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <section className="set-report" aria-label="DJ set report">
    <header className="set-section-header"><div><p className="eyebrow">Set report · {job.status}</p><h2>{job.title}</h2><p>{job.duration ? setTime(job.duration) : ""} · {job.audio_source === "local_recording" ? "Local recording" : "YouTube audio"}</p></div><button className="secondary-button" onClick={download}>Download report JSON</button></header>
    <div className="set-summary"><div><strong>{job.segments.length}</strong><span>passages retained</span></div><div><strong>{candidates}</strong><span>song candidates</span></div><div><strong>{measured}</strong><span>excerpts with measurements</span></div><div><strong>{job.transitions.length}</strong><span>adjacent comparisons</span></div></div>
    <p className="set-note">{job.settings.recognize ? `Recognition samples every ${job.settings.sample_every_seconds}s. Passage boundaries are approximate; short tracks, edits, and overlaps can be missed. Match counts are evidence, not confidence percentages.` : "Tracklist names are supplied metadata, not audio-verified song identities."} Measurements describe up to 30 seconds of the mixed recording, not the full original songs. Model similarity is not a probability or a guarantee of a smooth mix.</p>
    <div className="set-section-header"><h3>The shape of the set</h3><label className="control-field"><span>Timeline measurement</span><select value={metric} onChange={(e) => setMetric(e.target.value)}>{["tempo", "arousal", "valence", "loudness", "danceability", "brightness"].map((key) => <option key={key} value={key}>{featureName(key)}</option>)}</select></label></div>
    {values.length ? <div className="set-chart" role="img" aria-label={`${featureName(metric)} across ${values.length} measured excerpts; exact values in track details`}><ResponsiveContainer width="100%" height={210}><LineChart data={data}><CartesianGrid stroke="#273330" strokeDasharray="3 5" /><XAxis dataKey="time" type="number" domain={[0, job.duration ?? "dataMax"]} tickFormatter={setTime} stroke="#97a99f" /><YAxis domain={["auto", "auto"]} stroke="#97a99f" width={55} /><Tooltip labelFormatter={(v) => setTime(Number(v))} contentStyle={{ background: "#17211d", border: "1px solid #415144" }} /><Line dataKey="value" name={`${featureName(metric)} ${featureUnit(metric)}`} stroke="#c4ef71" strokeWidth={2} dot={{ r: 3 }} connectNulls={false} isAnimationActive={false} /></LineChart></ResponsiveContainer></div> : <p className="set-empty">No {featureName(metric).toLowerCase()} measurements available. Check the model status and individual excerpt details below.</p>}
    <div className="source-mode-tabs" role="group" aria-label="Report view"><button className={tab === "tracks" ? "active" : ""} aria-pressed={tab === "tracks"} onClick={() => setTab("tracks")}>Tracklist & all stats</button><button className={tab === "transitions" ? "active" : ""} aria-pressed={tab === "transitions"} onClick={() => setTab("transitions")}>How they mesh</button></div>
    {tab === "tracks" ? <ol className="set-tracklist">{job.segments.map((s, index) => <li key={s.id}>
      <div className="set-track-heading"><span className="set-track-number">{String(index + 1).padStart(2, "0")}</span><div><h3>{s.title}</h3><p>{s.artist || "Artist unknown"}</p><small>{origin[s.source]}{s.source === "shazam" ? ` · ${s.observations.length} matching sample${s.observations.length === 1 ? "" : "s"}` : ""}</small></div><a href={setTimestampUrl(job.url, s.observations[0] ?? s.start)} target="_blank" rel="noreferrer">{setTime(s.start)}–{setTime(s.end)} ↗</a></div>
      {!!s.observations.length && <p className="set-observations">Matched at {s.observations.map(setTime).join(", ")} · exact version unverified</p>}
      {s.recognition_errors.map((error, i) => <p key={i}>{error}</p>)}
      <details><summary>All model statistics{ s.analysis.excerpt ? ` · excerpt ${setTime(s.analysis.excerpt.start)} (${s.analysis.excerpt.duration}s)` : ""}</summary><ModelDetails segment={s} /></details>
    </li>)}</ol> : <div className="set-transitions"><p className="set-note">Each comparison uses consecutive analyzed passages. Positive deltas mean the next excerpt is higher. Cosine scores stay separate for each model; their scales should not be averaged. This does not measure beat alignment, phrasing, or the crossfade itself.</p>{job.transitions.map((t) => <Transition key={`${t.from_id}-${t.to_id}`} transition={t} segments={job.segments} />)}{!job.transitions.length && <p className="set-empty">Comparisons appear when analysis finishes with at least two passages.</p>}</div>}
  </section>;
}

export function DjSets() {
  const [url, setUrl] = useState(EXAMPLE_SET_URL);
  const [tracklist, setTracklist] = useState("");
  const [localPath, setLocalPath] = useState("");
  const [allowDownload, setAllowDownload] = useState(false);
  const [recognize, setRecognize] = useState(false);
  const [analyze, setAnalyze] = useState(true);
  const [interval, setIntervalSeconds] = useState(90);
  const [prompts, setPrompts] = useState(PROMPTS.join("\n"));
  const [caps, setCaps] = useState<SetCapabilities | null>(null);
  const [history, setHistory] = useState<SetJobSummary[]>([]);
  const [source, setSource] = useState<SetSource | null>(null);
  const [job, setJob] = useState<SetJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const revision = useRef(0);
  const busyJob = job && activeSetJob(job);
  const archiveProcessing = !localPath.trim() && source?.audio_ready === false;
  useEffect(() => {
    let stale = false;
    Promise.all([getSetCapabilities(), listSetJobs()]).then(async ([capabilities, jobs]) => {
      if (stale) return;
      setCaps(capabilities); setHistory(jobs);
      if (jobs[0]) { const latest = await getSetJob(jobs[0].id); if (!stale) setJob(latest); }
    }).catch((reason) => { if (!stale) setError(message(reason)); });
    return () => { stale = true; revision.current += 1; };
  }, []);
  useEffect(() => {
    if (!job || !activeSetJob(job)) return;
    let stale = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await getSetJob(job!.id);
        if (stale) return;
        setJob(next); setPollError("");
        if (!activeSetJob(next)) {
          const [jobs, capabilities] = await Promise.all([listSetJobs(), getSetCapabilities()]);
          if (!stale) { setHistory(jobs); setCaps(capabilities); }
          return;
        }
      } catch { if (!stale) setPollError("Connection lost. The job may still be running; reconnecting…"); }
      if (!stale) timer = setTimeout(poll, 2000);
    }
    timer = setTimeout(poll, 1000);
    return () => { stale = true; clearTimeout(timer); };
  }, [job?.id, job?.status]);
  async function inspect() {
    const current = ++revision.current; setBusy(true); setError(""); setSource(null);
    try { const next = await inspectSet(url, tracklist); if (current === revision.current) setSource(next); }
    catch (reason) { if (current === revision.current) setError(message(reason)); }
    finally { if (current === revision.current) setBusy(false); }
  }
  async function start() {
    setBusy(true); setError("");
    try {
      const next = await startSetJob({ url, tracklist, local_audio_path: localPath.trim() || undefined, allow_audio_download: allowDownload,
        recognize, allow_recognition: recognize, analyze_models: analyze, sample_every_seconds: interval,
        labels: prompts.split("\n").map((s) => s.trim()).filter(Boolean) });
      setJob(next); setHistory(await listSetJobs());
    } catch (reason) {
      setError(message(reason));
      getSetCapabilities().then(setCaps).catch(() => {});
    }
    finally { setBusy(false); }
  }
  async function selectJob(id: string) {
    setBusy(true); setError("");
    try { setJob(await getSetJob(id)); } catch (reason) { setError(message(reason)); }
    finally { setBusy(false); }
  }
  return <div className="dj-sets">
    <header className="set-hero"><p className="eyebrow">Listen closer</p><h1>Inside the DJ set.</h1><p>Find the songs. Follow the energy. See what connects one record to the next.</p></header>
    <section className="set-input" aria-label="Import a DJ set">
      <label className="control-field"><span>YouTube set URL</span><input type="url" value={url} disabled={busy} onChange={(e) => { setUrl(e.target.value); setSource(null); }} placeholder="https://www.youtube.com/watch?v=…" /></label>
      <div className="set-actions"><button className="secondary-button" disabled={busy || !url.trim() || !caps?.youtube} onClick={inspect}>{busy ? "Working…" : source?.audio_ready === false ? "Recheck archive" : "Read public tracklist"}</button><span>Checks archive readiness, title, and timestamped chapters. No audio download.</span></div>
      {archiveProcessing && <p className="set-note" role="status">YouTube is still processing this stream archive. Recheck the archive later, or use a complete local recording now. Download and analysis will wait until the archive is ready.</p>}
      {source && <div className="set-source"><strong>{source.title}</strong><p>{source.uploader} · {setTime(source.duration)} · {source.segments.length ? `${source.segments.length} tracklist passages; names are not audio-verified.` : "No public timestamped tracklist found. Use song recognition or add a tracklist below."}</p>{source.segments.length > 0 && <details><summary>Inspect imported tracklist</summary><ol>{source.segments.map((s) => <li key={s.id}>{setTime(s.start)} · {s.artist} {s.title}</li>)}</ol></details>}</div>}
      <details className="set-input-options"><summary>Tracklist, local recording & analysis settings</summary>
        <label className="control-field"><span>Optional tracklist (one timestamp per line)</span><textarea rows={5} value={tracklist} disabled={busy} onChange={(e) => { setTracklist(e.target.value); setSource(null); }} placeholder={"00:00 Artist - Title\n04:30 Artist - Next title"} /></label>
        <p>A supplied tracklist sets the passages when recognition is off. Recognition builds its own candidate timeline from samples.</p>
        <label className="control-field"><span>Optional local recording, relative to your library root</span><input value={localPath} disabled={busy} onChange={(e) => setLocalPath(e.target.value)} placeholder="Sets/recording.m4a" /></label><p>A local recording skips YouTube access. Use the same recording as the link so timestamp links remain accurate.</p>
        <label className="control-field"><span>Recognition sampling interval</span><select value={interval} onChange={(e) => setIntervalSeconds(Number(e.target.value))}><option value={30}>30 seconds · more coverage, slower</option><option value={60}>60 seconds</option><option value={90}>90 seconds · balanced</option><option value={180}>3 minutes · quick scan</option></select></label>
        <label className="control-field"><span>CLAP / MuQ-MuLan descriptions (one per line, up to 20)</span><textarea rows={5} value={prompts} onChange={(e) => setPrompts(e.target.value)} /></label>
      </details>
      <div className="set-permissions">
        {!localPath.trim() && <label><input type="checkbox" checked={allowDownload} onChange={(e) => setAllowDownload(e.target.checked)} /> Download this public set’s audio temporarily for analysis (up to 500 MB).</label>}
        <label><input type="checkbox" checked={recognize} disabled={!caps?.recognition} onChange={(e) => setRecognize(e.target.checked)} /> Identify songs using Shazam: send fingerprints of short excerpts to the recognition service.</label>
        <label><input type="checkbox" checked={analyze} onChange={(e) => setAnalyze(e.target.checked)} /> Run all available local models: Essentia, CLAP, MuQ-MuLan, and MERT.</label>
      </div>
      {!!caps?.recognition_retry_after && <p className="set-note" role="status">Shazam requested a cooldown. At the last check, {Math.ceil(caps.recognition_retry_after / 60)} minute(s) remained. Local model analysis is still available with identification off. <button className="secondary-button" onClick={() => getSetCapabilities().then(setCaps).catch((reason) => setError(message(reason)))}>Recheck recognition status</button></p>}
      {caps && <><div className="set-capabilities">{caps.models.map((model) => <span title={model.detail} key={model.id} className={model.available ? "ready" : ""}>{model.name} · {model.available ? "Ready" : "Setup needed"}</span>)}</div>{(!caps.youtube || !caps.audio || !caps.recognition) && <p className="set-note">{!caps.youtube && "Install yt-dlp to use YouTube links. "}{!caps.audio && "Install FFmpeg for audio decoding. "}{!caps.recognition && "Song recognition needs its isolated runtime: run make setup-dj-sets. "}Local model setup is available in Semantic Lab.</p>}</>}
      <div className="set-actions"><button className="primary-button" disabled={busy || !!busyJob || archiveProcessing || !caps?.audio || (!localPath.trim() && (!allowDownload || !caps?.youtube)) || (!recognize && !analyze) || !url.trim()} onClick={start}>Find songs & analyze set</button><span>Reports are saved locally. Recognition requests are paced and completed samples are reused.</span></div>
      {error && <p role="alert">{error}</p>}
    </section>
    {!!history.length && <label className="control-field set-history"><span>Saved set reports</span><select value={job?.id ?? ""} disabled={busy} onChange={(e) => selectJob(e.target.value)}>{!job && <option value="">Choose a report</option>}{history.map((item) => <option key={item.id} value={item.id}>{item.title} · {item.status}</option>)}</select></label>}
    {job && <><div className="set-progress" aria-live="polite"><div><strong>{job.phase}</strong><p>{job.completed} / {job.total || "…"} {job.phase.startsWith("Identifying") ? "samples" : "excerpts"}</p></div>{busyJob && <button className="secondary-button" onClick={async () => { try { setJob(await cancelSetJob(job.id)); } catch (reason) { setError(message(reason)); } }}>Stop</button>}</div>{busyJob && <progress aria-label="Set analysis progress" value={job.completed} max={job.total || 1} />}{pollError && <p role="status">{pollError}</p>}{job.error && <p role="alert">{job.error}</p>}{job.warnings.map((warning) => <p className="set-note" key={warning}>{warning}</p>)}{job.segments.length > 0 && <Report key={job.id} job={job} />}</>}
  </div>;
}
