import { useState } from "react";
import { ArrowRight, ChatText, Headphones, Waveform } from "@phosphor-icons/react";

import "./learningModelComparison.css";

const models = [
  {
    id: "mert",
    name: "MERT",
    specialty: "Musical resemblance from audio",
    representation: "Music patterns",
    process: "Trained on recorded music. Flowset averages the model’s output over time to represent each excerpt.",
    songMatch: "Codeine (Durs Remix)",
    textMatch: null,
    features: ["Find similar tracks", "Explore groups of related tracks"],
  },
  {
    id: "clap",
    name: "CLAP",
    specialty: "General sound and language",
    representation: "Sound–text space",
    process: "Learns how recorded sounds and captions relate, including music and everyday sounds.",
    songMatch: "Slytherin",
    textMatch: "Vapo Vapo (Remix)",
    features: ["Search with words", "Compare descriptions", "Find similar tracks", "Explore sound groups"],
  },
  {
    id: "muq",
    name: "MuQ-MuLan",
    specialty: "Music and language",
    representation: "Music–text space",
    process: "Puts music and descriptions in a shared space trained specifically on music.",
    songMatch: "Vapo Vapo (Remix)",
    textMatch: "Slytherin",
    features: ["Search with English or Chinese words", "Compare descriptions", "Find similar tracks", "Explore sound groups"],
  },
] as const;

export function LearningModelComparison() {
  const [input, setInput] = useState<"track" | "words">("track");
  const isTrack = input === "track";
  const InputIcon = isTrack ? Waveform : ChatText;
  const example = isTrack ? "Codeine" : "Dark driving bass";

  return (
    <section className="learn-model-comparison" aria-labelledby="learn-model-heading">
      <header className="learn-model-header">
        <div>
          <h2 id="learn-model-heading">Same input, different matches</h2>
          <p>Switch between a song and a description to see what each model can do with the same eight Mandragora clips.</p>
        </div>
        <div className="learn-model-switch" role="group" aria-label="Example input">
          <button type="button" aria-pressed={isTrack} onClick={() => setInput("track")}><Waveform aria-hidden="true" /> Start with a song</button>
          <button type="button" aria-pressed={!isTrack} onClick={() => setInput("words")}><ChatText aria-hidden="true" /> Start with words</button>
        </div>
      </header>
      <div className="learn-model-relationship learn-model-requirements" aria-labelledby="learn-model-requirements">
        <h3 id="learn-model-requirements">What you need to provide</h3>
        <p><strong>No per-track descriptions are required.</strong> Give Flowset access to the local audio files you want to analyze. It reads the sound directly. Track titles and tags help you find files in the library.</p>
        <dl>
          <div><dt>Analyze the library</dt><dd>Local audio files are enough to precompute embeddings. No text prompt or reference song is needed.</dd></div>
          <div><dt>Start with a song</dt><dd>Pick one reference song with local audio. MERT, CLAP, and MuQ-MuLan compare it against the candidate audio files.</dd></div>
          <div><dt>Start with words</dt><dd>Enter one description for the whole search. CLAP and MuQ-MuLan score each candidate against that same description. Enter several descriptions only if you want to compare them.</dd></div>
        </dl>
      </div>
      <div className="learn-model-query" aria-live="polite">
        <InputIcon aria-hidden="true" />
        <span>{isTrack ? "Reference track" : "Text prompt"}</span>
        <strong>{example}</strong>
      </div>
      <div className="learn-model-grid">
        {models.map((model) => {
          const match = isTrack ? model.songMatch : model.textMatch;
          return (
            <article className={`learn-model-lane learn-model-${model.id}`} aria-label={model.name} key={model.id}>
              <header><h3>{model.name}</h3><p>{model.specialty}</p></header>
              <div className="learn-model-path">
                <span><InputIcon aria-hidden="true" />{isTrack ? "Audio" : "Words"}</span>
                <ArrowRight aria-hidden="true" />
                <span>{match === null ? "Audio required" : model.representation}</span>
                <ArrowRight aria-hidden="true" />
                <span><Headphones aria-hidden="true" />{match === null ? "Choose a song" : "Ranked tracks"}</span>
              </div>
              <div className="learn-model-output" aria-live="polite">
                <small>{match === null ? "Text search" : "Top match"}</small>
                <strong>{match ?? "MERT takes audio only"}</strong>
              </div>
              <p>{model.process}</p>
              <div className="learn-model-feature-block">
                <h4>In Flowset</h4>
                <ul className="learn-model-features" aria-label={`${model.name} features in Flowset`}>
                  {model.features.map((feature) => <li key={feature}>{feature}</li>)}
                </ul>
              </div>
            </article>
          );
        })}
      </div>
      <p className="learn-note">The models represent clips and supported inputs as numbers called embeddings. Closer embeddings rank higher within a model. These recorded results show the highest match, excluding the reference song.</p>
      <div className="learn-model-relationship">
        <h3>MuQ and MuLan</h3>
        <dl>
          <div><dt>MuQ</dt><dd>A music-only encoder. It turns a recording into a numerical representation of its sound. Available in the upstream research package.</dd></div>
          <div><dt>MuLan</dt><dd>A music-and-text approach from Google Research. It learns to place recordings and related descriptions near each other. <a href="https://research.google/pubs/mulan-a-joint-embedding-of-music-audio-and-natural-language/" target="_blank" rel="noreferrer">Original MuLan paper</a></dd></div>
          <div><dt>MuQ-MuLan</dt><dd>The model you can select in Flowset. It uses MuQ to listen to music and aligns that representation with text.</dd></div>
        </dl>
      </div>
    </section>
  );
}
