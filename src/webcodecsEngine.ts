import {
  ALL_FORMATS,
  AudioBufferSink,
  AudioBufferSource,
  BlobSource,
  BufferTarget,
  canEncodeAudio,
  CanvasSink,
  CanvasSource,
  getFirstEncodableAudioCodec,
  getFirstEncodableVideoCodec,
  Input,
  InputDisposedError,
  MediaStreamAudioTrackSource,
  Mp4OutputFormat,
  Output,
  Quality,
  VideoCodec,
  VideoSample,
  VideoSampleSource,
  WebMOutputFormat,
  WrappedAudioBuffer,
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
  durationSec: number;
}

interface SingleVideoTrackRecorder {
  output: Output<Mp4OutputFormat | WebMOutputFormat, BufferTarget>;
  target: BufferTarget;
  videoSource: VideoSampleSource;
  audioSource: MediaStreamAudioTrackSource | null;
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
  private ticker: { stop: () => void } | null = null;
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
    includeAudio: boolean;
    telemetry: RecordingTelemetrySession | null;
  }): Promise<SingleVideoTrackRecorder | null> {
    const { kind, stream, videoEl, bitrate, includeAudio, telemetry } = params;
    const vTrack = stream?.getVideoTracks().find((t) => t.readyState === 'live') || null;
    if (!vTrack || !videoEl) return null;

    const settings = vTrack.getSettings?.() || {};
    const rawW = settings.width || videoEl.videoWidth || (kind === 'screen' ? 1920 : 1280);
    const rawH = settings.height || videoEl.videoHeight || (kind === 'screen' ? 1080 : 720);
    const evenW = toEvenDimension(rawW, kind === 'screen' ? 1920 : 1280);
    const evenH = toEvenDimension(rawH, kind === 'screen' ? 1080 : 720);

    const chosenVideoCodec: VideoCodec | null = await getFirstEncodableVideoCodec(
      ['avc', 'vp8', 'vp9'],
      {
        width: evenW,
        height: evenH,
        quality: new Quality({ bitrate }),
        frameRate: LIVE_RECORD_FPS,
      }
    );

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

    let audioSource: MediaStreamAudioTrackSource | null = null;
    if (includeAudio && stream) {
      const aTrack = stream.getAudioTracks().find((t) => t.readyState === 'live') || null;
      if (aTrack) {
        const audioSettings = aTrack.getSettings?.() || {};
        const channels = Math.max(1, Math.min(2, audioSettings.channelCount || 1));
        const sampleRate = audioSettings.sampleRate || 48000;

        // Prefer native browser Opus during live capture for zero-overhead realtime audio encoding;
        // Mp4OutputFormat and WebMOutputFormat both natively mux Opus.
        const audioCodec = await getFirstEncodableAudioCodec(
          useMp4 ? ['opus', 'aac'] : ['opus'],
          {
            numberOfChannels: channels,
            sampleRate,
            quality: new Quality({ bitrate: 128_000 }),
          }
        );

        if (audioCodec) {
          telemetry?.setAudioEncoderCodec(audioCodec);
          audioSource = new MediaStreamAudioTrackSource(
            aTrack as MediaStreamAudioTrack,
            {
              codec: audioCodec,
              quality: new Quality({ bitrate: 128_000 }),
            },
            {
              timestampBase: 'zero',
            }
          );
          audioSource.errorPromise.catch((err) => {
            console.warn('[WebCodecsEngine] Live audio track error:', err);
          });
          output.addAudioTrack(audioSource);
        }
      }
    }

    await output.start();

    return {
      output,
      target,
      videoSource,
      audioSource,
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
    const [screenRec, camRec] = await Promise.all([
      this.buildTrackRecorder({
        kind: 'screen',
        stream: params.screenStream,
        videoEl: params.liveScreenVideo,
        bitrate: 8_000_000,
        includeAudio: false,
        telemetry: params.telemetry,
      }),
      this.buildTrackRecorder({
        kind: 'cam',
        stream: params.camStream,
        videoEl: params.liveCamVideo,
        bitrate: 4_500_000,
        includeAudio: true,
        telemetry: params.telemetry,
      }),
    ]);

    this.screenRec = screenRec;
    this.camRec = camRec;
    this.startPerf = performance.now();

    let frameIdx = 0;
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
      const elapsedSec = (performance.now() - this.startPerf) / 1000;
      // Ensure strictly monotonic timestamps
      const minMonotonic = frameIdx * 0.0001;
      const ts = Math.max(minMonotonic, elapsedSec);
      frameIdx += 1;

      captureOne('screen', this.screenRec, params.liveScreenVideo, ts);
      captureOne('cam', this.camRec, params.liveCamVideo, ts);
    };

    // Capture t=0 frame immediately, then continue at 30fps via unthrottled Worker
    onTick();
    this.ticker = createWorkerTicker(LIVE_RECORD_FPS, onTick);
  }

  async stop(): Promise<RecordedTracksResult> {
    if (this.stopped) {
      return { screenBlob: null, camBlob: null, durationSec: 0 };
    }
    this.stopped = true;
    this.ticker?.stop();
    this.ticker = null;

    const durationSec = Math.max(0.5, (performance.now() - this.startPerf) / 1000);

    const finalizeOne = async (rec: SingleVideoTrackRecorder | null): Promise<Blob | null> => {
      if (!rec) return null;
      await Promise.allSettled(Array.from(rec.pendingPromises));
      rec.videoSource.close();
      rec.audioSource?.close();
      await rec.output.finalize();
      if (!rec.target.buffer || rec.target.buffer.byteLength === 0) return null;
      return new Blob([rec.target.buffer], { type: rec.mimeType });
    };

    const [screenBlob, camBlob] = await Promise.all([
      finalizeOne(this.screenRec),
      finalizeOne(this.camRec),
    ]);

    return { screenBlob, camBlob, durationSec };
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
  private audioSink: AudioBufferSink | null = null;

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
    telemetry: RecordingTelemetrySession | null;
    onTimeUpdate?: (timeSec: number) => void;
    onPlaybackEnded?: (resetTimeSec: number) => void;
  }): Promise<WebCodecsDualPlayer> {
    const player = new WebCodecsDualPlayer();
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

      const aTrack = await this.camInput.getPrimaryAudioTrack();
      if (aTrack && (await aTrack.canDecode())) {
        this.audioSink = new AudioBufferSink(aTrack);
      }
    }

    this.durationSec = Math.max(0.5, sDur, cDur);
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

    if (!this.audioCtx && this.audioSink) {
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

    // Launch independent pre-decoded video & audio pumps synchronized to master clock
    if (this.screenSink) {
      void this.pumpVideo('screen', this.screenSink, startMedia, trimEndSec, sessionId);
    }
    if (this.camSink) {
      void this.pumpVideo('cam', this.camSink, startMedia, trimEndSec, sessionId);
    }
    if (this.audioSink && this.audioCtx) {
      void this.pumpAudio(this.audioSink, this.audioCtx, startMedia, trimEndSec, sessionId);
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

  private async pumpAudio(
    sink: AudioBufferSink,
    ctx: AudioContext,
    startMediaSec: number,
    endMediaSec: number,
    sessionId: number
  ) {
    try {
      for await (const wrapped of sink.buffers(startMediaSec, endMediaSec)) {
        if (this.disposed || !this.playing || sessionId !== this.playSessionId) {
          break;
        }

        // Throttle pre-scheduling to ~1.5s ahead of current playback head
        while (
          this.playing &&
          sessionId === this.playSessionId &&
          wrapped.timestamp - this.getCurrentTime() > 1.5
        ) {
          await new Promise<void>((r) => window.setTimeout(r, 80));
        }

        if (this.disposed || !this.playing || sessionId !== this.playSessionId) {
          break;
        }

        const bufEnd = wrapped.timestamp + wrapped.duration;
        if (bufEnd <= startMediaSec) continue;

        const node = ctx.createBufferSource();
        node.buffer = wrapped.buffer;
        node.connect(ctx.destination);
        this.activeAudioNodes.add(node);
        node.onended = () => {
          this.activeAudioNodes.delete(node);
        };

        if (wrapped.timestamp < this.playStartMediaSec) {
          const offset = Math.max(0, this.playStartMediaSec - wrapped.timestamp);
          const playDur = Math.max(0, Math.min(wrapped.duration - offset, endMediaSec - this.playStartMediaSec));
          if (playDur > 0) {
            node.start(this.playStartClockSec, offset, playDur);
          }
        } else {
          const when = this.playStartClockSec + (wrapped.timestamp - this.playStartMediaSec);
          const maxDur = Math.max(0, endMediaSec - wrapped.timestamp);
          const playDur = Math.min(wrapped.duration, maxDur);
          if (playDur > 0) {
            node.start(Math.max(ctx.currentTime, when), 0, playDur);
          }
        }
      }
    } catch (err) {
      if (!(err instanceof InputDisposedError)) {
        console.warn('[WebCodecsEngine] Audio playback pump error:', err);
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

    const videoCodec = await getFirstEncodableVideoCodec(['avc', 'vp9', 'vp8'], {
      width: CANVAS_WIDTH,
      height: CANVAS_HEIGHT,
      quality: new Quality({ bitrate: 10_000_000 }),
      frameRate: EXPORT_FPS,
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
    if (this.audioSink) {
      const audioCodec = await getFirstEncodableAudioCodec(
        useMp4 ? ['aac', 'opus'] : ['opus'],
        {
          numberOfChannels: 1,
          sampleRate: 48000,
          quality: new Quality({ bitrate: 128_000 }),
        }
      );
      if (audioCodec) {
        audioBufferSource = new AudioBufferSource(
          {
            codec: audioCodec,
            quality: new Quality({ bitrate: 128_000 }),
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

    // Encode audio in parallel with deterministic video frame loop
    const audioPromise = (async () => {
      if (!audioBufferSource || !this.audioSink) return;
      for await (const wrapped of this.audioSink.buffers(trimStart, trimEnd)) {
        const sliced = sliceWrappedAudioBuffer(wrapped, trimStart, trimEnd);
        if (sliced) {
          await audioBufferSource.add(sliced);
        }
      }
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
    this.audioSink = null;
    this.screenFrame = null;
    this.camFrame = null;
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }
}

function sliceWrappedAudioBuffer(
  wrapped: WrappedAudioBuffer,
  windowStartSec: number,
  windowEndSec: number
): AudioBuffer | null {
  const { buffer, timestamp, duration } = wrapped;
  const sampleRate = buffer.sampleRate;
  const channels = buffer.numberOfChannels;

  const startCutSec = Math.max(0, windowStartSec - timestamp);
  const endCutSec = Math.max(0, timestamp + duration - windowEndSec);

  if (startCutSec <= 0.0005 && endCutSec <= 0.0005) {
    return buffer;
  }

  const startSample = Math.min(buffer.length, Math.round(startCutSec * sampleRate));
  const endSample = Math.max(
    startSample,
    buffer.length - Math.round(endCutSec * sampleRate)
  );
  const frameLength = endSample - startSample;
  if (frameLength <= 0) return null;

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
