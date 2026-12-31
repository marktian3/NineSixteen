import {
  ALL_FORMATS,
  AudioBufferSource,
  BlobSource,
  BufferTarget,
  canEncodeAudio,
  canEncodeVideo,
  CanvasSink,
  CanvasSource,
  getFirstEncodableAudioCodec,
  Input,
  InputDisposedError,
  Mp4OutputFormat,
  Output,
  Quality,
  VideoCodec,
  VideoSample,
  VideoSampleSource,
  WebMOutputFormat,
  WrappedCanvas,
} from 'mediabunny';
import { CANVAS_HEIGHT, CANVAS_WIDTH, FrameImageSource, renderCompositeFrame } from './compositor';
import { SegmentConfig, TimelineSegment } from './types';
import { RecordingTelemetrySession } from './telemetry';

const LIVE_RECORD_FPS = 30;
const EXPORT_FPS = 30;

let aacInitializedPromise: Promise<void> | null = null;

async function ensureAacEncoderAvailable(): Promise<void> {
  if (!aacInitializedPromise) {
    aacInitializedPromise = (async () => {
      try {
        if (!(await canEncodeAudio('aac'))) {
          const { registerAacEncoder } = await import('@mediabunny/aac-encoder');
          registerAacEncoder();
        }
      } catch (err) {
        console.warn('[WebCodecsEngine] Optional AAC fallback init failed:', err);
      }
    })();
  }
  return aacInitializedPromise;
}

function toEvenDimension(val: number, fallback: number): number {
  const safe = Number.isFinite(val) && val > 2 ? val : fallback;
  return Math.max(2, Math.floor(safe / 2) * 2);
}

async function pickEncodableVideoCodec(
  codecs: VideoCodec[],
  options: {
    width: number;
    height: number;
    quality: Quality;
    frameRate: number;
    latencyMode: 'realtime' | 'quality';
  }
): Promise<VideoCodec | null> {
  for (const codec of codecs) {
    if (await canEncodeVideo(codec, options)) {
      return codec;
    }
  }
  return null;
}

function createWorkerTicker(fps: number, onTick: () => void): { stop: () => void } {
  const intervalMs = 1000 / fps;
  const blob = new Blob(
    [
      `const id = setInterval(() => postMessage('tick'), ${intervalMs});
       onmessage = (e) => { if (e.data === 'stop') clearInterval(id); };`,
    ],
    { type: 'application/javascript' }
  );
  const url = URL.createObjectURL(blob);
  const worker = new Worker(url);
  worker.onmessage = onTick;

  return {
    stop: () => {
      try {
        worker.postMessage('stop');
      } catch {
        // ignore
      }
      worker.terminate();
      URL.revokeObjectURL(url);
    },
  };
}

export interface RecordedTracksResult {
  screenBlob: Blob | null;
  camBlob: Blob | null;
  audioBuffer: AudioBuffer | null;
  durationSec: number;
}

/**
 * Cross-browser Live Microphone Recorder -> In-Memory `AudioBuffer`.
 *
 * Uses `AudioContext` + `AudioWorkletNode` (with `ScriptProcessorNode` fallback) while
 * holding explicit strong references on `this` to prevent Firefox GC collection of
 * `MediaStreamAudioSourceNode` (Mozilla Bug 934512) and avoiding WebCodecs Opus
 * sample-rate rejections (e.g. 44.1 kHz hardware devices).
 */
class LiveMicAudioRecorder {
  private audioCtx: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private scriptNode: ScriptProcessorNode | null = null;
  private silentGain: GainNode | null = null;
  private captureMode: 'audioworklet' | 'scriptprocessor' = 'audioworklet';

  private chunks: Float32Array[] = [];
  private totalSamples = 0;
  private peakAbs = 0;
  private capturing = false;
  private startCtxTime = 0;
  private stopped = false;

  static async create(stream: MediaStream | null): Promise<LiveMicAudioRecorder | null> {
    const aTrack = stream?.getAudioTracks().find((t) => t.readyState === 'live') || null;
    if (!aTrack) return null;

    const rec = new LiveMicAudioRecorder();
    await rec.init(aTrack);
    return rec;
  }

  private async init(audioTrack: MediaStreamTrack) {
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    const mediaStream = new MediaStream([audioTrack]);
    const sourceNode = ctx.createMediaStreamSource(mediaStream);
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;
    silentGain.connect(ctx.destination);

    this.audioCtx = ctx;
    this.mediaStream = mediaStream;
    this.sourceNode = sourceNode;
    this.silentGain = silentGain;

    const pushSamples = (samples: Float32Array) => {
      if (!this.capturing || this.stopped || samples.length === 0) return;
      for (let i = 0; i < samples.length; i++) {
        const v = Math.abs(samples[i]);
        if (v > this.peakAbs) this.peakAbs = v;
      }
      this.chunks.push(samples);
      this.totalSamples += samples.length;
    };

    if (ctx.audioWorklet && typeof ctx.audioWorklet.addModule === 'function') {
      try {
        const workletCode = `
          class NineSixteenMicProcessor extends AudioWorkletProcessor {
            process(inputs) {
              const input = inputs[0];
              const ch0 = input && input[0];
              if (ch0 && ch0.length > 0) {
                const copy = new Float32Array(ch0.length);
                copy.set(ch0);
                this.port.postMessage(copy, [copy.buffer]);
              }
              return true;
            }
          }
          registerProcessor('ninesixteen-mic-processor', NineSixteenMicProcessor);
        `;
        const workletBlob = new Blob([workletCode], { type: 'application/javascript' });
        const workletUrl = URL.createObjectURL(workletBlob);
        try {
          await ctx.audioWorklet.addModule(workletUrl);
        } finally {
          URL.revokeObjectURL(workletUrl);
        }

        const workletNode = new AudioWorkletNode(ctx, 'ninesixteen-mic-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
        });
        workletNode.port.onmessage = (e: MessageEvent<Float32Array>) => {
          pushSamples(e.data);
        };
        sourceNode.connect(workletNode);
        workletNode.connect(silentGain);
        this.workletNode = workletNode;
        this.captureMode = 'audioworklet';
        return;
      } catch (err) {
        console.warn('[WebCodecsEngine] AudioWorklet fallback to ScriptProcessor:', err);
      }
    }

    // Fallback for environments where Blob AudioWorklet modules are restricted
    const scriptNode = ctx.createScriptProcessor(2048, 1, 1);
    scriptNode.onaudioprocess = (e: AudioProcessingEvent) => {
      const input = e.inputBuffer.getChannelData(0);
      const copy = new Float32Array(input.length);
      copy.set(input);
      pushSamples(copy);
    };
    sourceNode.connect(scriptNode);
    scriptNode.connect(silentGain);
    this.scriptNode = scriptNode;
    this.captureMode = 'scriptprocessor';
  }

  /**
   * Latches `t = 0` on the live `AudioContext` hardware clock at the exact instant
   * video recording begins, eliminating startup A/V offset.
   */
  beginCapture() {
    if (!this.audioCtx || this.stopped) return;
    this.startCtxTime = this.audioCtx.currentTime;
    this.capturing = true;
  }

  /**
   * Returns elapsed seconds on the `AudioContext` sample clock so video frame
   * timestamps stay mathematically locked to recorded PCM samples with zero crystal drift.
   */
  getClockTimeSec(): number | null {
    if (!this.audioCtx || !this.capturing || this.audioCtx.state !== 'running') {
      return null;
    }
    return Math.max(0, this.audioCtx.currentTime - this.startCtxTime);
  }

  async stop(telemetry: RecordingTelemetrySession | null): Promise<AudioBuffer | null> {
    if (this.stopped) return null;
    this.stopped = true;
    this.capturing = false;

    const sampleRate = this.audioCtx?.sampleRate || 48000;
    const finalAudioClockSec =
      this.audioCtx && this.startCtxTime > 0
        ? Math.max(0, this.audioCtx.currentTime - this.startCtxTime)
        : null;

    try {
      this.sourceNode?.disconnect();
      if (this.workletNode) {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      }
      if (this.scriptNode) {
        this.scriptNode.onaudioprocess = null;
        this.scriptNode.disconnect();
      }
      this.silentGain?.disconnect();
      if (this.audioCtx && this.audioCtx.state !== 'closed') {
        await this.audioCtx.close();
      }
    } catch {
      // ignore teardown errors
    }

    this.sourceNode = null;
    this.workletNode = null;
    this.scriptNode = null;
    this.silentGain = null;
    this.mediaStream = null;
    this.audioCtx = null;

    if (this.totalSamples <= 0) {
      telemetry?.recordLiveAudioCaptureSummary({
        captureMode: this.captureMode,
        clockMaster: 'audiocontext',
        sampleRate,
        chunksCaptured: this.chunks.length,
        totalSamples: 0,
        durationSec: 0,
        rawPeakLevel: 0,
      });
      return null;
    }

    const merged = new AudioBuffer({
      length: this.totalSamples,
      numberOfChannels: 1,
      sampleRate,
    });
    const dest = merged.getChannelData(0);
    let offset = 0;
    for (const chunk of this.chunks) {
      dest.set(chunk, offset);
      offset += chunk.length;
    }
    this.chunks = [];

    const normStats = normalizeMonoSpeechBuffer(dest, sampleRate, this.peakAbs);
    const pcmDurationSec = this.totalSamples / sampleRate;

    telemetry?.recordLiveAudioCaptureSummary({
      captureMode: this.captureMode,
      clockMaster: 'audiocontext',
      sampleRate,
      chunksCaptured: Math.round(this.totalSamples / 128),
      totalSamples: this.totalSamples,
      durationSec: Math.round(pcmDurationSec * 100) / 100,
      audioClockVsPcmDeltaMs:
        finalAudioClockSec !== null
          ? Math.round((finalAudioClockSec - pcmDurationSec) * 1000)
          : null,
      rawPeakLevel: Math.round(this.peakAbs * 10000) / 10000,
      speechRefPeak: Math.round(normStats.refPeak * 10000) / 10000,
      appliedGainScalar: Math.round(normStats.appliedGain * 100) / 100,
      normalizedPeakLevel: Math.round(normStats.normalizedPeak * 10000) / 10000,
    });

    return merged;
  }
}

/**
 * Applies a single constant scalar gain across the recorded mono buffer so speech
 * lands cleanly around -3.5 dBFS (~0.67) regardless of browser or microphone preamp,
 * with a smooth soft-knee ceiling limiter above 0.85 to prevent clipping on transient peaks.
 *
 * Platform note: We intentionally keep `echoCancellation: false, noiseSuppression: false,
 * autoGainControl: false` on `getUserMedia` to prevent WebRTC's dynamic AGC from progressively
 * ducking voice volume over 15-30s. On macOS Firefox, disabling those flags bypasses CoreAudio's
 * `VoiceProcessingIO` +30 dB preamp, exposing the MacBook Pro MEMS mic array's raw ~30 dB
 * hardware pad (~0.0085 normal speech / ~0.016 loud speech vs ~0.35 on Chrome/USB mics).
 * Measuring the 96th-percentile active 50ms window peak handles both raw MEMS levels and hot
 * USB mics with one browser-agnostic formula while ignoring isolated keyboard/desk clicks.
 */
function normalizeMonoSpeechBuffer(
  samples: Float32Array,
  sampleRate: number,
  rawPeak: number
): { refPeak: number; appliedGain: number; normalizedPeak: number } {
  const NOISE_GATE_FLOOR = 0.0022; // ~ -53 dBFS (ignore dead-silent room hiss)
  const TARGET_PEAK = 0.67; // ~ -3.5 dBFS broadcast vocal target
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
  const appliedGain = Math.max(MIN_GAIN, Math.min(MAX_GAIN, TARGET_PEAK / refPeak));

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

interface SingleVideoTrackRecorder {
  output: Output<Mp4OutputFormat | WebMOutputFormat, BufferTarget>;
  target: BufferTarget;
  videoSource: VideoSampleSource;
  mimeType: string;
  inFlight: number;
  pendingPromises: Set<Promise<void>>;
}

/**
 * Live Dual-Track WebCodecs Recorder.
 *
 * Encodes Screen and Camera+Mic tracks using WebCodecs (`VideoEncoder` / `AudioEncoder`)
 * with forced 1-second keyframes (`keyFrameInterval: 1`) into indexed in-memory containers
 * (`.mp4` via Apple VideoToolbox H.264 where supported, falling back to `.webm` VP8/VP9).
 */
export class WebCodecsRecorderSession {
  private screenRec: SingleVideoTrackRecorder | null = null;
  private camRec: SingleVideoTrackRecorder | null = null;
  private micRec: LiveMicAudioRecorder | null = null;
  private ticker: { stop: () => void } | null = null;
  private telemetry: RecordingTelemetrySession | null = null;
  private startPerf = 0;
  private stopped = false;

  static async start(params: {
    screenStream: MediaStream | null;
    camStream: MediaStream | null;
    liveScreenVideo: HTMLVideoElement | null;
    liveCamVideo: HTMLVideoElement | null;
    telemetry: RecordingTelemetrySession | null;
  }): Promise<WebCodecsRecorderSession> {
    const session = new WebCodecsRecorderSession();
    await session.init(params);
    return session;
  }

  private async buildTrackRecorder(params: {
    kind: 'screen' | 'cam';
    stream: MediaStream | null;
    videoEl: HTMLVideoElement | null;
    bitrate: number;
    telemetry: RecordingTelemetrySession | null;
  }): Promise<SingleVideoTrackRecorder | null> {
    const { kind, stream, videoEl, bitrate, telemetry } = params;
    const vTrack = stream?.getVideoTracks().find((t) => t.readyState === 'live') || null;
    if (!vTrack || !videoEl) return null;

    const settings = vTrack.getSettings?.() || {};
    const rawW = settings.width || videoEl.videoWidth || (kind === 'screen' ? 1920 : 1280);
    const rawH = settings.height || videoEl.videoHeight || (kind === 'screen' ? 1080 : 720);
    const evenW = toEvenDimension(rawW, kind === 'screen' ? 1920 : 1280);
    const evenH = toEvenDimension(rawH, kind === 'screen' ? 1080 : 720);

    const chosenVideoCodec = await pickEncodableVideoCodec(['avc', 'vp8', 'vp9'], {
      width: evenW,
      height: evenH,
      quality: new Quality({ bitrate }),
      frameRate: LIVE_RECORD_FPS,
      latencyMode: 'realtime',
    });

    if (!chosenVideoCodec) {
      throw new Error(`No supported WebCodecs video encoder found for ${kind} (${evenW}x${evenH}).`);
    }

    const useMp4 = chosenVideoCodec === 'avc';
    const format = useMp4
      ? new Mp4OutputFormat({ fastStart: 'in-memory' })
      : new WebMOutputFormat();
    const target = new BufferTarget();
    const output = new Output({ format, target });

    const keyFrameIntervalSec = 1;
    telemetry?.registerWebCodecsVideoEncoder(kind, {
      codec: chosenVideoCodec,
      width: evenW,
      height: evenH,
      targetBitrate: bitrate,
      keyFrameIntervalSec,
    });

    const videoSource = new VideoSampleSource({
      codec: chosenVideoCodec,
      quality: new Quality({ bitrate }),
      keyFrameInterval: keyFrameIntervalSec,
      latencyMode: 'realtime',
      sizeChangeBehavior: 'contain',
      transform: {
        width: evenW,
        height: evenH,
      },
      onEncoderConfig: (cfg) => {
        telemetry?.recordEncoderConfig(kind, cfg.codec);
      },
      onEncodedPacket: (packet) => {
        telemetry?.recordEncodedPacket(kind, {
          timestampSec: packet.timestamp,
          byteLength: packet.data.byteLength,
          isKey: packet.type === 'key',
        });
      },
    });

    output.addVideoTrack(videoSource, { frameRate: LIVE_RECORD_FPS });
    await output.start();

    return {
      output,
      target,
      videoSource,
      mimeType: format.mimeType,
      inFlight: 0,
      pendingPromises: new Set(),
    };
  }

  private async init(params: {
    screenStream: MediaStream | null;
    camStream: MediaStream | null;
    liveScreenVideo: HTMLVideoElement | null;
    liveCamVideo: HTMLVideoElement | null;
    telemetry: RecordingTelemetrySession | null;
  }) {
    this.telemetry = params.telemetry;

    const [screenRec, camRec, micRec] = await Promise.all([
      this.buildTrackRecorder({
        kind: 'screen',
        stream: params.screenStream,
        videoEl: params.liveScreenVideo,
        bitrate: 8_000_000,
        telemetry: params.telemetry,
      }),
      this.buildTrackRecorder({
        kind: 'cam',
        stream: params.camStream,
        videoEl: params.liveCamVideo,
        bitrate: 4_500_000,
        telemetry: params.telemetry,
      }),
      LiveMicAudioRecorder.create(params.camStream),
    ]);

    this.screenRec = screenRec;
    this.camRec = camRec;
    this.micRec = micRec;

    // Latch t=0 simultaneously across both AudioContext and performance.now() fallback
    this.micRec?.beginCapture();
    this.startPerf = performance.now();

    let lastTimestampSec = -0.0001;
    let lastWallPerf = this.startPerf;
    let lastAudioClockSec: number | null = null;
    const frameDuration = 1 / LIVE_RECORD_FPS;

    const captureOne = (
      kind: 'screen' | 'cam',
      rec: SingleVideoTrackRecorder | null,
      videoEl: HTMLVideoElement | null,
      timestampSec: number
    ) => {
      if (!rec || !videoEl || this.stopped) return;
      if (videoEl.videoWidth <= 0 || videoEl.videoHeight <= 0 || videoEl.readyState < 2) return;

      // Realtime backpressure guard so slow spikes never build unbounded VRAM queues
      if (rec.inFlight >= 4) {
        params.telemetry?.recordBackpressureDrop(kind);
        return;
      }

      let sample: VideoSample;
      try {
        sample = new VideoSample(videoEl, {
          timestamp: timestampSec,
          duration: frameDuration,
        });
      } catch {
        return;
      }

      rec.inFlight += 1;
      params.telemetry?.recordFrameSubmitted(kind);

      const p = rec.videoSource
        .add(sample)
        .catch((err) => {
          if (!this.stopped) {
            console.warn(`[WebCodecsEngine] Encode add warning (${kind}):`, err);
          }
        })
        .finally(() => {
          sample.close();
          rec.inFlight -= 1;
          rec.pendingPromises.delete(p);
        });

      rec.pendingPromises.add(p);
    };

    const onTick = () => {
      if (this.stopped) return;
      const nowPerf = performance.now();
      const wallDeltaSec = Math.max(0, (nowPerf - lastWallPerf) / 1000);
      lastWallPerf = nowPerf;

      const audioSec = this.micRec?.getClockTimeSec() ?? null;
      let candidateSec: number;

      if (
        audioSec !== null &&
        (lastAudioClockSec === null || audioSec > lastAudioClockSec || wallDeltaSec < 0.25)
      ) {
        // Primary: locked 1:1 to AudioContext hardware sample clock
        candidateSec = audioSec;
        lastAudioClockSec = audioSec;
      } else if (lastTimestampSec < 0) {
        // Fallback when mic is disabled: wall-clock elapsed
        candidateSec = (nowPerf - this.startPerf) / 1000;
      } else {
        // Continuity fallback if audio device is unplugged mid-recording
        candidateSec = lastTimestampSec + wallDeltaSec;
      }

      const ts = Math.max(lastTimestampSec + 0.0001, candidateSec);
      lastTimestampSec = ts;

      captureOne('screen', this.screenRec, params.liveScreenVideo, ts);
      captureOne('cam', this.camRec, params.liveCamVideo, ts);
    };

    // Capture t=0 frame immediately, then continue at 30fps via unthrottled Worker
    onTick();
    this.ticker = createWorkerTicker(LIVE_RECORD_FPS, onTick);
  }

  async stop(): Promise<RecordedTracksResult> {
    if (this.stopped) {
      return { screenBlob: null, camBlob: null, audioBuffer: null, durationSec: 0 };
    }
    this.stopped = true;
    this.ticker?.stop();
    this.ticker = null;

    const durationSec = Math.max(0.5, (performance.now() - this.startPerf) / 1000);

    const finalizeOne = async (rec: SingleVideoTrackRecorder | null): Promise<Blob | null> => {
      if (!rec) return null;
      await Promise.allSettled(Array.from(rec.pendingPromises));
      rec.videoSource.close();
      await rec.output.finalize();
      if (!rec.target.buffer || rec.target.buffer.byteLength === 0) return null;
      return new Blob([rec.target.buffer], { type: rec.mimeType });
    };

    const [screenBlob, camBlob, audioBuffer] = await Promise.all([
      finalizeOne(this.screenRec),
      finalizeOne(this.camRec),
      this.micRec ? this.micRec.stop(this.telemetry) : Promise.resolve(null),
    ]);
    this.micRec = null;

    return { screenBlob, camBlob, audioBuffer, durationSec };
  }
}

/**
 * Edit-Mode Dual-Track WebCodecs Player (Zero `<video>` DOM Elements).
 *
 * Uses Mediabunny `Input` + `CanvasSink` (`VideoDecoder`) for frame-exact video
 * decoding and Web Audio API (`AudioContext` + `AudioBufferSink`) as the master clock.
 * Completely immune to browser `<video>` visibility/occlusion culling and decoder suspension.
 */
export class WebCodecsDualPlayer {
  private screenInput: Input | null = null;
  private camInput: Input | null = null;
  private screenSink: CanvasSink | null = null;
  private camSink: CanvasSink | null = null;
  private audioBuffer: AudioBuffer | null = null;

  private screenFrame: FrameImageSource | null = null;
  private camFrame: FrameImageSource | null = null;
  private durationSec = 0;

  private audioCtx: AudioContext | null = null;
  private activeAudioNodes = new Set<AudioBufferSourceNode>();
  private playing = false;
  private playSessionId = 0;
  private seekGen = 0;

  private currentMediaTimeSec = 0;
  private playStartMediaSec = 0;
  private playStartClockSec = 0;
  private trimStartSec = 0;
  private trimEndSec = 0;

  private telemetry: RecordingTelemetrySession | null = null;
  private onTimeUpdate?: (timeSec: number) => void;
  private onPlaybackEnded?: (resetTimeSec: number) => void;
  private clockTimer: number | null = null;
  private disposed = false;

  static async create(params: {
    screenBlob: Blob | null;
    camBlob: Blob | null;
    audioBuffer: AudioBuffer | null;
    telemetry: RecordingTelemetrySession | null;
    onTimeUpdate?: (timeSec: number) => void;
    onPlaybackEnded?: (resetTimeSec: number) => void;
  }): Promise<WebCodecsDualPlayer> {
    const player = new WebCodecsDualPlayer();
    player.audioBuffer = params.audioBuffer;
    player.telemetry = params.telemetry;
    player.onTimeUpdate = params.onTimeUpdate;
    player.onPlaybackEnded = params.onPlaybackEnded;
    await player.init(params.screenBlob, params.camBlob);
    return player;
  }

  private async init(screenBlob: Blob | null, camBlob: Blob | null) {
    let sDur = 0;
    let cDur = 0;

    if (screenBlob && screenBlob.size > 0) {
      this.screenInput = new Input({
        source: new BlobSource(screenBlob),
        formats: ALL_FORMATS,
      });
      const vTrack = await this.screenInput.getPrimaryVideoTrack();
      if (vTrack && (await vTrack.canDecode())) {
        this.screenSink = new CanvasSink(vTrack, { poolSize: 3 });
        sDur = (await this.screenInput.computeDuration()) || 0;
        this.telemetry?.initEditTrack('screen', {
          width: await vTrack.getCodedWidth(),
          height: await vTrack.getCodedHeight(),
          codec: await vTrack.getCodecParameterString(),
          durationSec: sDur,
        });
      }
    }

    if (camBlob && camBlob.size > 0) {
      this.camInput = new Input({
        source: new BlobSource(camBlob),
        formats: ALL_FORMATS,
      });
      const vTrack = await this.camInput.getPrimaryVideoTrack();
      if (vTrack && (await vTrack.canDecode())) {
        this.camSink = new CanvasSink(vTrack, { poolSize: 3 });
        cDur = (await this.camInput.computeDuration()) || 0;
        this.telemetry?.initEditTrack('cam', {
          width: await vTrack.getCodedWidth(),
          height: await vTrack.getCodedHeight(),
          codec: await vTrack.getCodecParameterString(),
          durationSec: cDur,
        });
      }
    }

    const aDur = this.audioBuffer?.duration || 0;
    this.durationSec = Math.max(0.5, sDur, cDur, aDur);
    this.trimEndSec = this.durationSec;

    // Pre-decode frame at t=0 immediately so Edit mode opens without a blank flash
    await this.seek(0);
  }

  getDuration(): number {
    return this.durationSec;
  }

  getScreenFrame(): FrameImageSource | null {
    return this.screenFrame;
  }

  getCamFrame(): FrameImageSource | null {
    return this.camFrame;
  }

  getCurrentTime(): number {
    if (!this.playing) return this.currentMediaTimeSec;
    const nowClock = this.audioCtx ? this.audioCtx.currentTime : performance.now() / 1000;
    return Math.min(
      this.durationSec,
      Math.max(0, this.playStartMediaSec + (nowClock - this.playStartClockSec))
    );
  }

  isPlaying(): boolean {
    return this.playing;
  }

  setTrimBounds(trimStart: number, trimEnd: number) {
    this.trimStartSec = trimStart;
    this.trimEndSec = trimEnd;
  }

  private stopScheduledAudio() {
    for (const node of this.activeAudioNodes) {
      try {
        node.onended = null;
        node.stop();
        node.disconnect();
      } catch {
        // ignore already-stopped nodes
      }
    }
    this.activeAudioNodes.clear();
  }

  async seek(timeSec: number): Promise<void> {
    if (this.disposed) return;
    const clamped = Math.max(0, Math.min(this.durationSec, timeSec));
    const wasPlaying = this.playing;

    if (wasPlaying) {
      this.pauseInternal(false);
    }

    this.currentMediaTimeSec = clamped;
    const myGen = ++this.seekGen;

    const decodeAt = async (kind: 'screen' | 'cam', sink: CanvasSink | null) => {
      if (!sink) return null;
      const t0 = performance.now();
      try {
        const wrapped = await sink.getCanvas(clamped);
        this.telemetry?.recordEditSeekLatency(kind, performance.now() - t0);
        return wrapped;
      } catch (err) {
        if (!(err instanceof InputDisposedError)) {
          console.warn(`[WebCodecsEngine] Seek decode warning (${kind}):`, err);
        }
        return null;
      }
    };

    const [sWrapped, cWrapped] = await Promise.all([
      decodeAt('screen', this.screenSink),
      decodeAt('cam', this.camSink),
    ]);

    if (myGen !== this.seekGen || this.disposed) return;

    if (sWrapped) this.screenFrame = sWrapped.canvas;
    if (cWrapped) this.camFrame = cWrapped.canvas;

    if (wasPlaying) {
      await this.play(clamped, this.trimStartSec, this.trimEndSec);
    }
  }

  async play(fromTimeSec: number, trimStartSec: number, trimEndSec: number): Promise<void> {
    if (this.disposed) return;
    this.pauseInternal(false);

    this.trimStartSec = trimStartSec;
    this.trimEndSec = trimEndSec;

    const startMedia =
      fromTimeSec >= trimEndSec - 0.05 || fromTimeSec < trimStartSec
        ? trimStartSec
        : fromTimeSec;

    if (!this.audioCtx && this.audioBuffer) {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioCtx = new Ctx();
    }
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume();
    }

    const sessionId = ++this.playSessionId;
    this.playing = true;
    this.currentMediaTimeSec = startMedia;
    this.playStartMediaSec = startMedia;
    this.playStartClockSec = this.audioCtx ? this.audioCtx.currentTime : performance.now() / 1000;
    this.telemetry?.resetEditPlaybackContinuity();

    // Schedule native sample-accurate AudioBuffer playback across [startMedia, trimEndSec]
    if (this.audioBuffer && this.audioCtx && startMedia < this.audioBuffer.duration) {
      const playDur = Math.max(
        0,
        Math.min(this.audioBuffer.duration - startMedia, trimEndSec - startMedia)
      );
      if (playDur > 0) {
        const node = this.audioCtx.createBufferSource();
        node.buffer = this.audioBuffer;
        node.connect(this.audioCtx.destination);
        this.activeAudioNodes.add(node);
        node.onended = () => {
          this.activeAudioNodes.delete(node);
        };
        node.start(this.playStartClockSec, startMedia, playDur);
      }
    }

    // Master playhead UI sync & trimEnd boundary watcher (20Hz React playhead update)
    this.clockTimer = window.setInterval(() => {
      if (!this.playing || sessionId !== this.playSessionId) return;
      const t = this.getCurrentTime();
      this.currentMediaTimeSec = t;
      this.onTimeUpdate?.(t);

      if (t >= this.trimEndSec) {
        this.pauseInternal(true);
        const resetTo = this.trimStartSec;
        this.currentMediaTimeSec = resetTo;
        void this.seek(resetTo);
        this.onPlaybackEnded?.(resetTo);
      }
    }, 40);

    // Launch independent pre-decoded video pumps synchronized to master clock
    if (this.screenSink) {
      void this.pumpVideo('screen', this.screenSink, startMedia, trimEndSec, sessionId);
    }
    if (this.camSink) {
      void this.pumpVideo('cam', this.camSink, startMedia, trimEndSec, sessionId);
    }
  }

  private async pumpVideo(
    kind: 'screen' | 'cam',
    sink: CanvasSink,
    startMediaSec: number,
    endMediaSec: number,
    sessionId: number
  ) {
    try {
      for await (const wrapped of sink.canvases(startMediaSec, endMediaSec)) {
        if (this.disposed || !this.playing || sessionId !== this.playSessionId) {
          break;
        }

        const nowMedia = this.getCurrentTime();
        const leadSec = wrapped.timestamp - nowMedia;

        // If decoder fell >100ms behind the hardware audio clock, skip stale frame to stay locked in sync
        if (leadSec < -0.1) {
          continue;
        }

        if (leadSec > 0.005) {
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, leadSec * 1000);
          });
          if (this.disposed || !this.playing || sessionId !== this.playSessionId) {
            break;
          }
        }

        if (kind === 'screen') {
          this.screenFrame = wrapped.canvas;
        } else {
          this.camFrame = wrapped.canvas;
        }
        this.telemetry?.recordWebCodecsPlaybackFrame(kind, wrapped.timestamp);
      }
    } catch (err) {
      if (!(err instanceof InputDisposedError)) {
        console.warn(`[WebCodecsEngine] Video playback pump error (${kind}):`, err);
      }
    }
  }

  private pauseInternal(flushTelemetry: boolean) {
    if (this.playing) {
      this.currentMediaTimeSec = this.getCurrentTime();
    }
    this.playing = false;
    this.playSessionId += 1;
    if (this.clockTimer !== null) {
      window.clearInterval(this.clockTimer);
      this.clockTimer = null;
    }
    this.stopScheduledAudio();
    if (flushTelemetry) {
      void this.telemetry?.flushToDisk('edit-playback');
    }
  }

  pause() {
    this.pauseInternal(true);
  }

  /**
   * Deterministic, Offline Frame-by-Frame 9:16 Video Export (`1080x1920 @ 30fps`).
   *
   * Decodes exact timestamps from both tracks, composites each frame on an OffscreenCanvas,
   * and encodes to `.mp4` (`H.264 + AAC`, falling back to `.webm` `VP9/VP8 + Opus`).
   * Runs faster than real-time and cannot drop or freeze frames even in background tabs.
   */
  async exportEditedVideo(params: {
    trimStart: number;
    trimEnd: number;
    segments: TimelineSegment[];
    fallbackConfig: SegmentConfig;
    onProgress: (progress0to1: number) => void;
  }): Promise<{ blob: Blob; ext: string }> {
    const { trimStart, trimEnd, segments, fallbackConfig, onProgress } = params;
    this.pauseInternal(false);

    const exportStartPerf = performance.now();
    await ensureAacEncoderAvailable();

    const exportDuration = Math.max(0.2, trimEnd - trimStart);
    const totalFrames = Math.max(1, Math.ceil(exportDuration * EXPORT_FPS));

    const videoCodec = await pickEncodableVideoCodec(['avc', 'vp9', 'vp8'], {
      width: CANVAS_WIDTH,
      height: CANVAS_HEIGHT,
      quality: new Quality({ bitrate: 10_000_000 }),
      frameRate: EXPORT_FPS,
      latencyMode: 'quality',
    });

    if (!videoCodec) {
      throw new Error('No supported WebCodecs video encoder available for export.');
    }

    const useMp4 = videoCodec === 'avc';
    const format = useMp4
      ? new Mp4OutputFormat({ fastStart: 'in-memory' })
      : new WebMOutputFormat();
    const ext = useMp4 ? 'mp4' : 'webm';
    const target = new BufferTarget();
    const output = new Output({ format, target });

    const renderCanvas: OffscreenCanvas | HTMLCanvasElement =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(CANVAS_WIDTH, CANVAS_HEIGHT)
        : Object.assign(document.createElement('canvas'), {
            width: CANVAS_WIDTH,
            height: CANVAS_HEIGHT,
          });

    const renderCtx = renderCanvas.getContext('2d') as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null;
    if (!renderCtx) {
      throw new Error('Could not initialize 2D rendering context for export.');
    }

    const canvasSource = new CanvasSource(renderCanvas, {
      codec: videoCodec,
      quality: new Quality({ bitrate: 10_000_000 }),
      keyFrameInterval: 2,
      latencyMode: 'quality',
    });
    output.addVideoTrack(canvasSource, { frameRate: EXPORT_FPS });

    let audioBufferSource: AudioBufferSource | null = null;
    const trimmedAudio = this.audioBuffer
      ? sliceAudioBufferRange(this.audioBuffer, trimStart, trimEnd)
      : null;

    if (trimmedAudio) {
      const exportAudioRate = 48000;
      const audioCodec = await getFirstEncodableAudioCodec(
        useMp4 ? ['aac', 'opus'] : ['opus'],
        {
          numberOfChannels: 1,
          sampleRate: exportAudioRate,
          quality: new Quality({ bitrate: 128_000 }),
        }
      );
      if (audioCodec) {
        audioBufferSource = new AudioBufferSource(
          {
            codec: audioCodec,
            quality: new Quality({ bitrate: 128_000 }),
            transform: {
              sampleRate: exportAudioRate,
              numberOfChannels: 1,
            },
          },
          { startTimestamp: 0 }
        );
        output.addAudioTrack(audioBufferSource);
      }
    }

    await output.start();

    // Monotonic source timestamps for exact 30fps sampling
    const srcTimestamps = new Float64Array(totalFrames);
    for (let i = 0; i < totalFrames; i++) {
      srcTimestamps[i] = Math.min(this.durationSec, trimStart + i / EXPORT_FPS);
    }

    const screenIter = this.screenSink
      ? this.screenSink.canvasesAtTimestamps(srcTimestamps)[Symbol.asyncIterator]()
      : null;
    const camIter = this.camSink
      ? this.camSink.canvasesAtTimestamps(srcTimestamps)[Symbol.asyncIterator]()
      : null;

    let lastProgressUi = 0;
    const frameDur = 1 / EXPORT_FPS;

    // Encode resampled 48kHz audio track in parallel with deterministic video frame loop
    const audioPromise = (async () => {
      if (!audioBufferSource || !trimmedAudio) return;
      await audioBufferSource.add(trimmedAudio);
      audioBufferSource.close();
    })();

    for (let i = 0; i < totalFrames; i++) {
      const srcTime = srcTimestamps[i];
      const outTime = i * frameDur;

      const [sStep, cStep] = await Promise.all([
        screenIter ? screenIter.next() : Promise.resolve({ value: null as WrappedCanvas | null, done: true }),
        camIter ? camIter.next() : Promise.resolve({ value: null as WrappedCanvas | null, done: true }),
      ]);

      const sCanvas = sStep.value ? sStep.value.canvas : this.screenFrame;
      const cCanvas = cStep.value ? cStep.value.canvas : this.camFrame;

      const activeSeg =
        segments.find((s) => srcTime >= s.startTime && srcTime <= s.endTime) ||
        segments[segments.length - 1] || { config: fallbackConfig };

      renderCompositeFrame(
        renderCtx,
        CANVAS_WIDTH,
        CANVAS_HEIGHT,
        sCanvas,
        cCanvas,
        activeSeg.config
      );

      await canvasSource.add(outTime, frameDur);

      const now = performance.now();
      if (now - lastProgressUi >= 50 || i === totalFrames - 1) {
        lastProgressUi = now;
        onProgress((i + 1) / totalFrames);
      }
    }

    await screenIter?.return?.();
    await camIter?.return?.();
    canvasSource.close();
    await audioPromise;
    await output.finalize();

    if (!target.buffer) {
      throw new Error('Export finalized with an empty buffer.');
    }

    const elapsedExportSec = (performance.now() - exportStartPerf) / 1000;
    this.telemetry?.recordExportSummary({
      containerExt: ext,
      videoCodec,
      totalFrames,
      clipDurationSec: Math.round(exportDuration * 100) / 100,
      wallExportTimeSec: Math.round(elapsedExportSec * 100) / 100,
      speedupVsRealtime: Math.round((exportDuration / Math.max(0.01, elapsedExportSec)) * 100) / 100,
      outputBytes: target.buffer.byteLength,
    });

    return {
      blob: new Blob([target.buffer], { type: format.mimeType }),
      ext,
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.pauseInternal(false);
    this.screenInput?.dispose();
    this.camInput?.dispose();
    this.screenInput = null;
    this.camInput = null;
    this.screenSink = null;
    this.camSink = null;
    this.audioBuffer = null;
    this.screenFrame = null;
    this.camFrame = null;
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }
}

function sliceAudioBufferRange(
  buffer: AudioBuffer,
  startSec: number,
  endSec: number
): AudioBuffer | null {
  const sampleRate = buffer.sampleRate;
  const channels = buffer.numberOfChannels;
  const startSample = Math.max(0, Math.min(buffer.length, Math.round(startSec * sampleRate)));
  const endSample = Math.max(
    startSample,
    Math.min(buffer.length, Math.round(endSec * sampleRate))
  );
  const frameLength = endSample - startSample;
  if (frameLength <= 0) return null;

  if (startSample === 0 && endSample === buffer.length) {
    return buffer;
  }

  const trimmed = new AudioBuffer({
    length: frameLength,
    numberOfChannels: channels,
    sampleRate,
  });
  for (let ch = 0; ch < channels; ch++) {
    const channelData = buffer.getChannelData(ch).subarray(startSample, endSample);
    trimmed.copyToChannel(channelData, ch, 0);
  }
  return trimmed;
}
