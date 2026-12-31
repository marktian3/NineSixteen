import type { Rnnoise } from '@shiguredo/rnnoise-wasm';

const RNNOISE_SAMPLE_RATE = 48_000;
const HIGH_PASS_CUTOFF_HZ = 90;
const PCM16_SCALE = 32_768;
const NATURAL_WET_MIX = 0.68;

export type VoiceIsolationMode = 'off' | 'natural' | 'max';

let rnnoisePromise: Promise<Rnnoise> | null = null;

async function loadRnnoise(): Promise<Rnnoise> {
  if (!rnnoisePromise) {
    rnnoisePromise = (async () => {
      const { Rnnoise: RnnoiseClass } = await import('@shiguredo/rnnoise-wasm');
      return RnnoiseClass.load();
    })();
  }
  return rnnoisePromise;
}

export interface NormalizationStats {
  refPeak: number;
  appliedGain: number;
  normalizedPeak: number;
}

/**
 * Applies a single constant scalar gain across a mono speech buffer so active speech
 * lands cleanly around `targetPeak` (default -3.5 dBFS / ~0.67) regardless of browser
 * or microphone preamp, with a smooth soft-knee ceiling limiter above 0.85 to prevent
 * clipping on transient peaks.
 *
 * Platform note: We intentionally keep `echoCancellation: false, noiseSuppression: false,
 * autoGainControl: false` on `getUserMedia` to prevent WebRTC's dynamic AGC from progressively
 * ducking voice volume over 15-30s. On macOS Firefox, disabling those flags bypasses CoreAudio's
 * `VoiceProcessingIO` +30 dB preamp, exposing the MacBook Pro MEMS mic array's raw ~30 dB
 * hardware pad (~0.0085 normal speech / ~0.016 loud speech vs ~0.35 on Chrome/USB mics).
 * Measuring the 96th-percentile active 50ms window peak handles both raw MEMS levels and hot
 * USB mics with one browser-agnostic formula while ignoring isolated keyboard/desk clicks.
 */
export function normalizeMonoSpeechBuffer(
  samples: Float32Array,
  sampleRate: number,
  rawPeak: number,
  targetPeak = 0.67
): NormalizationStats {
  const NOISE_GATE_FLOOR = 0.0022; // ~ -53 dBFS (ignore dead-silent room hiss)
  const MAX_GAIN = 60; // ~ +35.5 dB maximum boost ceiling
  const MIN_GAIN = 0.5;

  const blockSize = Math.max(256, Math.round(sampleRate * 0.05)); // 50ms windows
  const activeBlockPeaks: number[] = [];

  for (let i = 0; i < samples.length; i += blockSize) {
    const end = Math.min(samples.length, i + blockSize);
    let blockMax = 0;
    for (let j = i; j < end; j++) {
      const a = Math.abs(samples[j]);
      if (a > blockMax) blockMax = a;
    }
    if (blockMax >= NOISE_GATE_FLOOR) {
      activeBlockPeaks.push(blockMax);
    }
  }

  if (activeBlockPeaks.length === 0) {
    return { refPeak: rawPeak, appliedGain: 1, normalizedPeak: rawPeak };
  }

  activeBlockPeaks.sort((a, b) => a - b);
  const p96Idx = Math.min(
    activeBlockPeaks.length - 1,
    Math.floor(activeBlockPeaks.length * 0.96)
  );
  const refPeak = activeBlockPeaks[p96Idx];
  const appliedGain = Math.max(MIN_GAIN, Math.min(MAX_GAIN, targetPeak / refPeak));

  let normalizedPeak = 0;
  const KNEE = 0.85;
  const HEADROOM = 0.13; // Asymptotes smoothly at 0.98

  for (let i = 0; i < samples.length; i++) {
    let val = samples[i] * appliedGain;
    const abs = Math.abs(val);
    if (abs > KNEE) {
      const sign = val < 0 ? -1 : 1;
      val = sign * (KNEE + HEADROOM * Math.tanh((abs - KNEE) / HEADROOM));
    }
    samples[i] = val;
    const outAbs = Math.abs(val);
    if (outAbs > normalizedPeak) normalizedPeak = outAbs;
  }

  return { refPeak, appliedGain, normalizedPeak };
}

function measurePeak(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  return peak;
}

/**
 * 2nd-order Butterworth high-pass filter (Direct Form II Transposed).
 * Strips low-frequency laptop chassis touches, palm-rest bumps, and AC/fan rumble
 * while preserving vocal fundamentals.
 */
function applyHighPassFilterInPlace(
  samples: Float32Array,
  sampleRate: number,
  cutoffHz = HIGH_PASS_CUTOFF_HZ
): void {
  const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * Math.SQRT1_2); // Q = 1/sqrt(2) Butterworth
  const a0 = 1 + alpha;

  const b0 = ((1 + cosW0) / 2) / a0;
  const b1 = -(1 + cosW0) / a0;
  const b2 = b0;
  const a1 = (-2 * cosW0) / a0;
  const a2 = (1 - alpha) / a0;

  let z1 = 0;
  let z2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    const y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    samples[i] = y;
  }
}

/**
 * Estimates RNNoise's algorithmic frame delay (typically ~480 samples / 10 ms at 48 kHz)
 * by cross-correlating `dry` against `wet` over the loudest active speech window.
 * Compensating for this lag before wet/dry blending eliminates comb-filtering artifacts.
 */
function estimateWetLagSamples(dry: Float32Array, wet: Float32Array, maxLag = 960): number {
  const n = Math.min(dry.length, wet.length);
  const winLen = Math.min(4800, n - maxLag); // 100ms window at 48 kHz
  if (winLen < 480) return 0;

  // Locate the loudest 100ms window in `wet` so we correlate on clean speech
  let bestStart = 0;
  let bestEnergy = -1;
  const stride = 2400;
  for (let start = 0; start <= n - maxLag - winLen; start += stride) {
    let energy = 0;
    for (let i = 0; i < winLen; i += 4) {
      const s = wet[start + i];
      energy += s * s;
    }
    if (energy > bestEnergy) {
      bestEnergy = energy;
      bestStart = start;
    }
  }

  if (bestEnergy <= 1e-6) return 0;

  const correlate = (lag: number): number => {
    let sum = 0;
    for (let i = 0; i < winLen; i += 2) {
      sum += dry[bestStart + i] * wet[bestStart + i + lag];
    }
    return sum;
  };

  // Coarse search (step 4) followed by fine 1-sample refinement
  let coarseLag = 0;
  let coarseBest = -Infinity;
  for (let lag = 0; lag <= maxLag; lag += 4) {
    const score = correlate(lag);
    if (score > coarseBest) {
      coarseBest = score;
      coarseLag = lag;
    }
  }

  let bestLag = coarseLag;
  let bestScore = -Infinity;
  const lo = Math.max(0, coarseLag - 4);
  const hi = Math.min(maxLag, coarseLag + 4);
  for (let lag = lo; lag <= hi; lag++) {
    const score = correlate(lag);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  return bestLag;
}

async function resampleMonoTo48k(
  samples: Float32Array,
  sourceSampleRate: number
): Promise<Float32Array> {
  if (sourceSampleRate === RNNOISE_SAMPLE_RATE) {
    return new Float32Array(samples);
  }

  const targetLength = Math.max(
    1,
    Math.round((samples.length * RNNOISE_SAMPLE_RATE) / sourceSampleRate)
  );
  const OfflineCtx =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
      .webkitOfflineAudioContext;

  if (OfflineCtx) {
    const srcBuffer = new AudioBuffer({
      length: samples.length,
      numberOfChannels: 1,
      sampleRate: sourceSampleRate,
    });
    srcBuffer.getChannelData(0).set(samples);

    const offline = new OfflineCtx(1, targetLength, RNNOISE_SAMPLE_RATE);
    const srcNode = offline.createBufferSource();
    srcNode.buffer = srcBuffer;
    srcNode.connect(offline.destination);
    srcNode.start(0);
    const rendered = await offline.startRendering();
    return new Float32Array(rendered.getChannelData(0));
  }

  // Simple linear fallback if OfflineAudioContext is unavailable
  const out = new Float32Array(targetLength);
  const ratio = sourceSampleRate / RNNOISE_SAMPLE_RATE;
  for (let i = 0; i < targetLength; i++) {
    const srcIdx = i * ratio;
    const i0 = Math.floor(srcIdx);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const frac = srcIdx - i0;
    out[i] = samples[i0] * (1 - frac) + samples[i1] * frac;
  }
  return out;
}

export interface SpeechCleanupResult {
  /** Normalized original mono audio (mode: 'off') */
  rawBuffer: AudioBuffer;
  /** 90 Hz high-pass + phase-aligned 68% RNNoise wet/dry blend (mode: 'natural') */
  naturalBuffer: AudioBuffer | null;
  /** 90 Hz high-pass + 100% RNNoise voice isolation (mode: 'max') */
  maxBuffer: AudioBuffer | null;
  rawStats: NormalizationStats;
  rnnoiseApplied: boolean;
  rnnoiseDurationMs: number;
}

/**
 * Pure per-take offline speech cleanup pipeline:
 *   1. Produces a loudness-normalized `rawBuffer` (`off`).
 *   2. Runs 90 Hz high-pass -> pre-gain into RNNoise's 16-bit speech range ->
 *      RNNoise WASM (48 kHz) -> lag-compensated alignment -> both `naturalBuffer`
 *      (68% wet blend preserving natural ambience) and `maxBuffer` (100% RNNoise).
 *
 * Designed as a standalone per-take function so future multi-take / "continue recording"
 * workflows can clean each take independently with zero re-processing of earlier takes.
 */
export async function processRecordedSpeech(
  rawSamples: Float32Array,
  sampleRate: number,
  rawPeak: number
): Promise<SpeechCleanupResult> {
  // 1. Build loudness-normalized original buffer (mode: 'off')
  const rawBuffer = new AudioBuffer({
    length: rawSamples.length,
    numberOfChannels: 1,
    sampleRate,
  });
  const rawDest = rawBuffer.getChannelData(0);
  rawDest.set(rawSamples);
  const rawStats = normalizeMonoSpeechBuffer(rawDest, sampleRate, rawPeak);

  // 2. Build cleaned buffers: Resample to 48 kHz -> 90 Hz high-pass -> Pre-gain -> RNNoise
  const t0 = performance.now();
  try {
    const dry48k = await resampleMonoTo48k(rawSamples, sampleRate);

    // Strip MacBook chassis touches, palm bumps, and sub-bass rumble before neural denoising
    applyHighPassFilterInPlace(dry48k, RNNOISE_SAMPLE_RATE, HIGH_PASS_CUTOFF_HZ);

    // Pre-gain raw speech (especially -41 dBFS macOS Firefox MEMS mics) into RNNoise's expected range
    normalizeMonoSpeechBuffer(dry48k, RNNOISE_SAMPLE_RATE, measurePeak(dry48k), 0.5);

    const wet48k = new Float32Array(dry48k.length);
    const rnnoise = await loadRnnoise();
    const frameSize = rnnoise.frameSize;
    const frame = new Float32Array(frameSize);
    const denoiseState = rnnoise.createDenoiseState();

    try {
      for (let offset = 0; offset < dry48k.length; offset += frameSize) {
        const chunkLen = Math.min(frameSize, dry48k.length - offset);
        for (let i = 0; i < chunkLen; i++) {
          frame[i] = dry48k[offset + i] * PCM16_SCALE;
        }
        if (chunkLen < frameSize) {
          frame.fill(0, chunkLen);
        }

        denoiseState.processFrame(frame);

        for (let i = 0; i < chunkLen; i++) {
          wet48k[offset + i] = frame[i] / PCM16_SCALE;
        }
      }
    } finally {
      denoiseState.destroy();
    }

    // Align RNNoise's ~10ms overlap-add lag to dry48k so blending has zero comb filtering
    const lag = estimateWetLagSamples(dry48k, wet48k);
    const len = dry48k.length;
    const maxSamples = new Float32Array(len);
    const naturalSamples = new Float32Array(len);
    const dryMix = 1 - NATURAL_WET_MIX;

    for (let i = 0; i < len; i++) {
      const alignedWet = i + lag < len ? wet48k[i + lag] : 0;
      maxSamples[i] = alignedWet;
      naturalSamples[i] = dry48k[i] * dryMix + alignedWet * NATURAL_WET_MIX;
    }

    // Final loudness match (-3.5 dBFS + soft-knee limiter) so Off / Natural / Max stay volume-matched
    normalizeMonoSpeechBuffer(naturalSamples, RNNOISE_SAMPLE_RATE, measurePeak(naturalSamples), 0.67);
    normalizeMonoSpeechBuffer(maxSamples, RNNOISE_SAMPLE_RATE, measurePeak(maxSamples), 0.67);

    const naturalBuffer = new AudioBuffer({
      length: len,
      numberOfChannels: 1,
      sampleRate: RNNOISE_SAMPLE_RATE,
    });
    naturalBuffer.getChannelData(0).set(naturalSamples);

    const maxBuffer = new AudioBuffer({
      length: len,
      numberOfChannels: 1,
      sampleRate: RNNOISE_SAMPLE_RATE,
    });
    maxBuffer.getChannelData(0).set(maxSamples);

    return {
      rawBuffer,
      naturalBuffer,
      maxBuffer,
      rawStats,
      rnnoiseApplied: true,
      rnnoiseDurationMs: Math.round(performance.now() - t0),
    };
  } catch (err) {
    console.warn('[AudioCleanup] RNNoise voice isolation failed; falling back to raw audio:', err);
    return {
      rawBuffer,
      naturalBuffer: null,
      maxBuffer: null,
      rawStats,
      rnnoiseApplied: false,
      rnnoiseDurationMs: Math.round(performance.now() - t0),
    };
  }
}
