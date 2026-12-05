# AGENTS.md

> **Living Document — Not Frozen Dogma:**  
> Everything in this file reflects empirical browser/OS findings and engineering workflows as of the time it was written—**not** immutable rules. As NineSixteen evolves, browsers update, or better architectures emerge, treat current implementation notes as context rather than constraints. Whenever a bug investigation, refactor, or performance fix uncovers new platform facts—or invalidates/supersedes an existing entry here—**update this file in the same change** so it stays accurate. Keep transient product/UI decisions out of this document.

---

## 1. Engineering Philosophy & Workflow

- **First-Principles Over Band-Aids:** When fixing a bug or changing behavior, step back and ask whether a cleaner architectural approach eliminates the root cause entirely rather than layering workarounds onto existing code.
- **Cross-Browser by Design:** Solutions must be general across **Firefox, Chrome, Safari, Edge, and Electron** using universal math and runtime capability checks—never fix one browser in a way that regresses another, and avoid hardcoded per-browser magic constants.
- **Diagnose Before Editing:** When asked to investigate, explain, or look into an issue, identify the root cause and propose options **first**—do not edit files or commit until the user approves.
- **Measure With `?debug=1` Telemetry Instead of Guessing:** Run the app with `?debug=1` (`src/telemetry.ts` → `.debug/telemetry-latest.json` via `vite.config.ts`) to inspect actual track settings, encoder keyframes, playback PTS/wall gaps, seek latencies, and audio levels empirically.
- **Atomic Commits & Commit Prefixes:** Keep distinct issues or hypotheses in separate commits (never bundle unrelated side tweaks) so changes are easy to test, bisect, or revert. Use `ui:` (never `refactor(ui):`) for UI changes, alongside `feat:`, `fix:`, `perf:`, and `chore:`.

---

## 2. Browser, Web API & macOS Media Platform Facts

### Video Capture, Decoding & Containers
1. **Hidden / Offscreen `<video>` DOM Element Pitfalls (Firefox Gecko & WebRender):**
   - Positioning a `<video>` off-viewport (e.g. `left: -9999px`) causes Firefox WebRender to cull its video texture, yielding blank/black frames on `drawImage()`.
   - Styling a `<video>` playing an encoded file/blob with `display: none` (`className="hidden"`) removes its layout box, causing Firefox's `MediaDecoderStateMachine` (`mVideoDecodeSuspendTimer`) to suspend decoding roughly every 7–7.5s and stall on `ResumeVideoDecode()`. *(Note: live `srcObject = MediaStream` tracks do not use `MediaDecoderStateMachine`, so `display: none` only suspends encoded file/blob playback.)*
   - Firefox does not currently implement `MediaStreamTrackProcessor`. Libraries like `mediabunny` (`MediaStreamVideoTrackSource`) fall back internally to a `left: -10000px` `<video>` when `MediaStreamTrackProcessor` is absent—prefer feeding `VideoSampleSource` directly from live `MediaStream` frames and decoding recorded tracks via WebCodecs (`CanvasSink` / `VideoDecoder`) rather than DOM `<video>` elements.
2. **Keyframe Cadence & Seekability:**
   - Browser `MediaRecorder` VP8 encoders can go 30+ seconds between keyframes (I-frames) and omit WebM `Cues` seek indices, causing multi-second linear-decode stalls when seeking or resuming deep into a clip. Explicitly configure short keyframe intervals (e.g. `keyFrameInterval: 1`–`2`s) when encoding via WebCodecs.
3. **H.264 (`avc`) Even-Dimension Requirement:**
   - macOS window and monitor captures frequently have odd pixel dimensions due to the menu bar/notch (e.g. `1512×865`). H.264 (`4:2:0` chroma) rejects odd widths/heights—always round target dimensions to even integers (`Math.floor(dim / 2) * 2`) and handle dynamic mid-recording window resizes (`sizeChangeBehavior: 'contain'`).
4. **`getDisplayMedia` Constraints Are Hints Only:**
   - Per the W3C Screen Capture spec, browsers ignore `max` width/height constraints in `getDisplayMedia()` (to prevent display-size fingerprinting). Never assume captured screen track dimensions match requested constraints.
5. **Background Tab Throttling (`document.hidden`):**
   - `requestAnimationFrame` pauses when the user switches tabs or apps (`document.hidden === true`). Any live capture or preview loop that must keep running while backgrounded needs an unthrottled Web Worker timer (`setInterval` inside a Worker).
6. **Real-Time Playback Export Fragility:**
   - Exporting by playing media at `1x` wall-clock speed into `canvas.captureStream()` permanently bakes any main-thread stutter or background-tab suspension into the output file. Offline, timestamp-driven WebCodecs rendering (`OffscreenCanvas` + `VideoDecoder` → `VideoEncoder`) is deterministic and immune to tab visibility or CPU spikes.

### Audio Capture, Sync & Loudness
7. **WebRTC Voice Processing Progressive Ducking:**
   - Enabling `autoGainControl: true` and `echoCancellation: true` on `getUserMedia` (especially alongside `getDisplayMedia({ audio: true })` on macOS) causes WebRTC's AGC/AEC to treat continuous speech as steady interference and progressively attenuate microphone volume over 15–30s.
8. **macOS Firefox Raw MEMS Mic Headroom (~30 dB Pad):**
   - On macOS Firefox, setting `echoCancellation: false, noiseSuppression: false, autoGainControl: false` bypasses CoreAudio's `VoiceProcessingIO` ~`+30 dB` preamp, exposing the MacBook Pro MEMS mic array's raw padded signal (~`0.0085` / `-41 dBFS` normal speech vs. ~`0.35` on Chrome or external USB mics).
   - Compensate without browser-sniffing by measuring active-speech window peaks (e.g. 96th-percentile 50ms block peak) and applying a single constant scalar gain + soft-knee ceiling limiter (`normalizeMonoSpeechBuffer`), and use an auto-ranging dBFS envelope (`fftSize = 2048` ~`43ms` window) on live UI level meters so both raw MEMS mics and hot USB mics bounce across a natural visual range without missing syllable peaks.
9. **`AudioContext` Autoplay Gesture Expiry Across `await getUserMedia()`:**
   - Waiting on a `getUserMedia()` permission prompt consumes the browser's transient user-gesture activation, causing `new AudioContext()` / `ctx.resume()` created afterward inside `useEffect` to remain stuck in `'suspended'` state (yielding all-zero `AnalyserNode` reads). Create/resume `AudioContext` synchronously inside the click/change handler *before* awaiting `getUserMedia()`.
10. **Firefox `MediaStreamAudioSourceNode` Garbage Collection (Mozilla Bug 934512):**
    - If `audioCtx.createMediaStreamSource(stream)` or its input `MediaStream` is stored only in a local variable inside an `async` function, Firefox's cycle collector can sweep the native source node mid-session, silencing `AudioWorkletNode` / `ScriptProcessorNode` / `AnalyserNode`. Always retain explicit references to `AudioContext`, `MediaStream`, `sourceNode`, processor/worklet node, and a `0`-gain sink connected to `destination` until teardown.
11. **Audio Sample-Rate & Codec Constraints Across Browsers:**
    - Firefox omits `sampleRate` in `audioTrack.getSettings()`, and macOS audio hardware frequently runs at `44,100 Hz`.
    - WebCodecs `Opus` strictly rejects `44,100 Hz` (accepts `8/12/16/24/48 kHz` only), WebM containers reject raw PCM (`pcm-s16`), and Firefox desktop disables native WebCodecs `AAC` encoding.
    - Resampling to `48,000 Hz` on export (`transform: { sampleRate: 48000 }`) and lazy-loading a WASM AAC encoder (`@mediabunny/aac-encoder`) only when `!(await canEncodeAudio('aac'))` allows universal `.mp4` (`H.264 + AAC`) export across Chrome, Safari, Firefox, and Electron.
12. **Hardware Clock Alignment (Preventing A/V Drift):**
    - CPU monotonic time (`performance.now()`) and soundcard sample clocks (`AudioContext.currentTime`) can sit on separate crystals and drift over long recordings or with Bluetooth/USB audio devices. Initializing `AudioContext` + `AudioWorklet` before latching `t = 0` and stamping live video frames from `AudioContext.currentTime` keeps video PTS locked 1:1 to recorded audio samples.
13. **macOS Continuity Camera & Microphone Defaults:**
    - When an iPhone is nearby, macOS frequently defaults both `videoinput` and `audioinput` to Continuity Camera / Continuity Microphone (and can expose duplicate device entries). Enumerating, deduplicating by normalized label, and preferring built-in `MacBook` / `FaceTime` camera and `MacBook` microphone avoids accidentally capturing audio from a phone across the room.

---

## 3. Hot-Path Performance Principles

- **Keep High-Frequency Media State Out of React `setState`:** Avoid `10–60Hz` React state updates on top-level components while recording or rendering (e.g. update live audio meters via direct DOM refs, read live config via refs inside render loops, and throttle elapsed-time state updates to whole seconds).
- **Keep Per-Frame 2D Canvas Operations Cheap:** Avoid `ctx.shadowBlur` and multi-pass full-canvas blurs inside 30–60fps compositing loops; prefer strokes, clips, and simple linear gradients.
