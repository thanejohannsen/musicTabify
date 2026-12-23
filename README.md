# musicTabify

Drop in a clip of a song and see the melody notes, chords and key, so you can play it on guitar.
Everything runs in the browser: the audio never leaves your machine.

**Live:** https://thanejohannsen.github.io/musicTabify/

## How it works (step 1: pipeline test bench)

1. **Decode** the file and cut out the part you pick (default 30 s), at 44.1 kHz stereo.
2. **Split into stems** (vocals, bass, other, drums) with Meta's [HTDemucs](https://github.com/facebookresearch/demucs),
   run through [demucs-web](https://github.com/timcsy/demucs-web) and ONNX Runtime Web in a Web Worker.
   Uses WebGPU when available, otherwise multithreaded WebAssembly. The ~170 MB model downloads from
   Hugging Face once and is cached in the browser.
3. **Melody**: Spotify's [Basic Pitch](https://github.com/spotify/basic-pitch-ts) transcribes the vocal stem,
   then the notes are reduced to a single line. The same is done on the instrumental stem (keeping the highest
   note) for songs where the hook is a synth lead.
4. **Chords and key**: our own chroma + chord-template matcher with Viterbi smoothing (`src/pipeline/chords.ts`),
   using the "other" stem for harmony and the bass stem for roots. Key comes from a Krumhansl-Kessler profile
   match on the chroma plus the melody.

## Develop

```sh
npm install
npm run dev          # http://localhost:5173/musicTabify/
npm run test:synth   # offline check of melody + chord detection on a synthetic clip
npm run build
```

GitHub Pages can't send the cross-origin isolation headers that multithreaded WebAssembly needs, so
`public/coi-serviceworker.min.js` adds them with a service worker.

Pushing to `main` deploys to GitHub Pages via `.github/workflows/deploy.yml`.

## Splitting server (for phones)

Phones can't hold the splitting model in a browser tab, so on phones the clip is split by a small server instead:
`server/app.py` is a FastAPI app running HTDemucs on CPU, deployed to [Modal](https://modal.com) by
`server/modal_app.py` (scales to zero; covered by Modal's free monthly credits at personal-use volume).
`.github/workflows/deploy-splitter.yml` deploys it whenever `server/` changes, using the `MODAL_TOKEN_ID` and
`MODAL_TOKEN_SECRET` repository secrets. The site finds it through `VITE_SPLITTER_URL`, set in `deploy.yml`.
`server/Dockerfile` runs the same app on any container host.

## Credits

- Instrument sounds for note playback: FluidR3_GM soundfont by Frank Wen, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/),
  converted by [gleitz/midi-js-soundfonts](https://github.com/gleitz/midi-js-soundfonts) (`public/instruments/`, rebuilt with
  `scripts/fetch-instruments.mjs`).
- Instrument recognition: Google's [YAMNet](https://github.com/tensorflow/models/tree/master/research/audioset/yamnet) model
  (Apache 2.0) run with [MediaPipe Tasks](https://developers.google.com/mediapipe) (`public/models/yamnet/`).
