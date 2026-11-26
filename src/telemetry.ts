/**
 * Recording & Playback Diagnostic Telemetry (enabled via `?debug=1` or `?debug=true`)
 *
 * Automatically captures capture track settings, actual decoded video dimensions,
 * pre-encoder frame delivery cadence, main-thread / compositor frame timings,
 * MediaRecorder codec & chunk timings, and post-recording playback PTS frame gaps,
 * then writes structured JSON to `.debug/telemetry-latest.json` via Vite dev middleware.
 */

export const IS_DEBUG_TELEMETRY: boolean = (() => {
  if (typeof window === 'undefined') return false;
  const val = new URLSearchParams(window.location.search).get('debug');
  return val === '1' || val === 'true';
})();

interface VideoQualitySnapshot {
  totalVideoFrames: number;
  droppedVideoFrames: number;
  corruptedVideoFrames?: number;
}

interface SourceGapEvent {
  atSec: number;
  gapMs: number;
  hidden: boolean;
}

interface LiveTrackFrameTracker {
  lastTotalFrames: number;
  lastFrameAdvancePerf: number;
  framesDeliveredDuringRec: number;
  rvfcCallbacks: number;
  lastRvfcMediaTime: number | null;
  gapsOver80ms: SourceGapEvent[];
  maxGapMs: number;
}

interface ChunkEvent {
  index: number;
  atSec: number;
  wallDeltaMs: number;
  sizeBytes: number;
  effectiveMbps: number;
}

interface RecorderDiagnostics {
  mimeType: string;
  targetVideoBitsPerSecond: number;
  lastChunkPerf: number;
  totalBytes: number;
  chunks: ChunkEvent[];
}

interface PlaybackGapEvent {
  atMediaTimeSec: number;
  ptsJumpMs: number;
  wallJumpMs: number;
}

interface EditTrackPlaybackDiagnostics {
  videoWidth: number;
  videoHeight: number;
  durationSec: number;
  rvfcSupported: boolean;
  rvfcFramesObserved: number;
  decodedFramesObserved: number;
  qualitySnapshot: VideoQualitySnapshot | null;
  ptsGapsOver75ms: PlaybackGapEvent[];
  maxPtsJumpMs: number;
  wallStallsOver80ms: PlaybackGapEvent[];
  maxWallStallMs: number;
  decodeGapsOver80ms: Array<{
    atMediaTimeSec: number;
    wallGapMs: number;
    mediaAdvanceMs: number;
  }>;
  maxDecodeWallGapMs: number;
}

type VideoWithRVFC = HTMLVideoElement & {
  requestVideoFrameCallback?: (
    callback: (
      now: number,
      metadata: { mediaTime: number; presentedFrames: number; expectedDisplayTime?: number }
    ) => void
  ) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return round2(sorted[idx]);
}

function summarizeNumbers(values: number[]) {
  if (values.length === 0) {
    return { count: 0, avg: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((acc, v) => acc + v, 0);
  return {
    count: values.length,
    avg: round2(sum / values.length),
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: round2(sorted[sorted.length - 1]),
  };
}

function readPlaybackQuality(video: HTMLVideoElement | null): VideoQualitySnapshot | null {
  if (!video || typeof video.getVideoPlaybackQuality !== 'function') return null;
  const q = video.getVideoPlaybackQuality();
  return {
    totalVideoFrames: q.totalVideoFrames,
    droppedVideoFrames: q.droppedVideoFrames,
    ...(typeof (q as unknown as { corruptedVideoFrames?: number }).corruptedVideoFrames === 'number'
      ? {
          corruptedVideoFrames: (q as unknown as { corruptedVideoFrames: number })
            .corruptedVideoFrames,
        }
      : {}),
  };
}

function probeSupportedMimeTypes(): Record<string, boolean> {
  const candidates = [
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4;codecs=avc1',
    'video/mp4',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp8',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp9',
    'video/webm;codecs=av1,opus',
    'video/webm',
  ];
  const result: Record<string, boolean> = {};
  for (const c of candidates) {
    result[c] = typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c);
  }
  return result;
}

export class RecordingTelemetrySession {
  readonly sessionId: string;
  private startPerf = 0;
  private stopPerf = 0;
  private isActive = false;

  private lastCompositorTickPerf = 0;
  private rafTicks = 0;
  private workerBgTicks = 0;
  private drawDurationsMs: number[] = [];
  private interTickGapsMs: number[] = [];
  private mainThreadStallsOver50ms: Array<{
    atSec: number;
    gapMs: number;
    drawMs: number;
    hidden: boolean;
  }> = [];
  private visibilityEvents: Array<{ atSec: number; hidden: boolean }> = [];

  private screenSourceMeta: Record<string, unknown> = {};
  private camSourceMeta: Record<string, unknown> = {};
  private screenQualityStart: VideoQualitySnapshot | null = null;
  private camQualityStart: VideoQualitySnapshot | null = null;
  private screenQualityEnd: VideoQualitySnapshot | null = null;
  private camQualityEnd: VideoQualitySnapshot | null = null;

  private liveScreenTracker: LiveTrackFrameTracker = this.createEmptyLiveTracker();
  private liveCamTracker: LiveTrackFrameTracker = this.createEmptyLiveTracker();
  private liveRvfcCleanup: Array<() => void> = [];

  private recorders: Record<'screen' | 'cam', RecorderDiagnostics | null> = {
    screen: null,
    cam: null,
  };

  private editDiagnostics: {
    screen: EditTrackPlaybackDiagnostics | null;
    cam: EditTrackPlaybackDiagnostics | null;
  } = {
    screen: null,
    cam: null,
  };

  private editDecodeState: Record<
    'screen' | 'cam',
    { lastFrames: number; lastWall: number; lastMediaTime: number }
  > = {
    screen: { lastFrames: -1, lastWall: 0, lastMediaTime: 0 },
    cam: { lastFrames: -1, lastWall: 0, lastMediaTime: 0 },
  };

  private onStatusUpdate?: (msg: string) => void;

  constructor(onStatusUpdate?: (msg: string) => void) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    this.sessionId = `${stamp}`;
    this.onStatusUpdate = onStatusUpdate;
  }

  private createEmptyLiveTracker(): LiveTrackFrameTracker {
    return {
      lastTotalFrames: -1,
      lastFrameAdvancePerf: 0,
      framesDeliveredDuringRec: 0,
      rvfcCallbacks: 0,
      lastRvfcMediaTime: null,
      gapsOver80ms: [],
      maxGapMs: 0,
    };
  }

  startRecording(params: {
    screenStream: MediaStream | null;
    camStream: MediaStream | null;
    isRealScreen: boolean;
    isRealCam: boolean;
    liveScreenVideo: HTMLVideoElement | null;
    liveCamVideo: HTMLVideoElement | null;
  }) {
    this.startPerf = performance.now();
    this.lastCompositorTickPerf = this.startPerf;
    this.isActive = true;

    const sTrack = params.screenStream?.getVideoTracks()[0] || null;
    const cTrack = params.camStream?.getVideoTracks()[0] || null;
    const aTrack = params.camStream?.getAudioTracks()[0] || null;

    this.screenSourceMeta = {
      isRealScreen: params.isRealScreen,
      label: sTrack?.label || null,
      readyState: sTrack?.readyState || null,
      muted: sTrack?.muted ?? null,
      settings: sTrack?.getSettings?.() || null,
      constraints: sTrack?.getConstraints?.() || null,
      videoElementWidth: params.liveScreenVideo?.videoWidth || 0,
      videoElementHeight: params.liveScreenVideo?.videoHeight || 0,
    };

    this.camSourceMeta = {
      isRealCam: params.isRealCam,
      label: cTrack?.label || null,
      readyState: cTrack?.readyState || null,
      settings: cTrack?.getSettings?.() || null,
      constraints: cTrack?.getConstraints?.() || null,
      audioSettings: aTrack?.getSettings?.() || null,
      videoElementWidth: params.liveCamVideo?.videoWidth || 0,
      videoElementHeight: params.liveCamVideo?.videoHeight || 0,
    };

    this.screenQualityStart = readPlaybackQuality(params.liveScreenVideo);
    this.camQualityStart = readPlaybackQuality(params.liveCamVideo);

    this.liveScreenTracker = this.initLiveTracker(params.liveScreenVideo);
    this.liveCamTracker = this.initLiveTracker(params.liveCamVideo);

    this.attachLiveRvfc(params.liveScreenVideo, this.liveScreenTracker);
    this.attachLiveRvfc(params.liveCamVideo, this.liveCamTracker);

    this.onStatusUpdate?.('Recording telemetry active...');
  }

  private initLiveTracker(video: HTMLVideoElement | null): LiveTrackFrameTracker {
    const q = readPlaybackQuality(video);
    return {
      lastTotalFrames: q ? q.totalVideoFrames : -1,
      lastFrameAdvancePerf: this.startPerf,
      framesDeliveredDuringRec: 0,
      rvfcCallbacks: 0,
      lastRvfcMediaTime: null,
      gapsOver80ms: [],
      maxGapMs: 0,
    };
  }

  private attachLiveRvfc(video: HTMLVideoElement | null, tracker: LiveTrackFrameTracker) {
    const v = video as VideoWithRVFC | null;
    if (!v || typeof v.requestVideoFrameCallback !== 'function') return;

    let handle = 0;
    let cancelled = false;
    const step = (_now: number, meta: { mediaTime: number }) => {
      if (cancelled || !this.isActive) return;
      tracker.rvfcCallbacks += 1;
      tracker.lastRvfcMediaTime = meta.mediaTime;
      handle = v.requestVideoFrameCallback!(step);
    };
    handle = v.requestVideoFrameCallback(step);
    this.liveRvfcCleanup.push(() => {
      cancelled = true;
      if (typeof v.cancelVideoFrameCallback === 'function') {
        v.cancelVideoFrameCallback(handle);
      }
    });
  }

  registerRecorder(
    kind: 'screen' | 'cam',
    mimeType: string,
    targetVideoBitsPerSecond: number
  ) {
    this.recorders[kind] = {
      mimeType,
      targetVideoBitsPerSecond,
      lastChunkPerf: this.startPerf || performance.now(),
      totalBytes: 0,
      chunks: [],
    };
  }

  recordChunk(kind: 'screen' | 'cam', sizeBytes: number) {
    const rec = this.recorders[kind];
    if (!rec) return;
    const now = performance.now();
    const atSec = round2((now - this.startPerf) / 1000);
    const wallDeltaMs = round2(now - rec.lastChunkPerf);
    rec.lastChunkPerf = now;
    rec.totalBytes += sizeBytes;
    const effectiveMbps =
      wallDeltaMs > 0 ? round2(((sizeBytes * 8) / (wallDeltaMs / 1000)) / 1_000_000) : 0;

    rec.chunks.push({
      index: rec.chunks.length,
      atSec,
      wallDeltaMs,
      sizeBytes,
      effectiveMbps,
    });
  }

  recordVisibilityChange(hidden: boolean) {
    if (!this.isActive) return;
    this.visibilityEvents.push({
      atSec: round2((performance.now() - this.startPerf) / 1000),
      hidden,
    });
  }

  recordCompositorFrame(params: {
    drawMs: number;
    fromBackgroundWorker: boolean;
    liveScreenVideo: HTMLVideoElement | null;
    liveCamVideo: HTMLVideoElement | null;
  }) {
    if (!this.isActive) return;
    const now = performance.now();
    const gapMs = now - this.lastCompositorTickPerf;
    this.lastCompositorTickPerf = now;

    if (params.fromBackgroundWorker) {
      this.workerBgTicks += 1;
    } else {
      this.rafTicks += 1;
    }

    this.drawDurationsMs.push(params.drawMs);
    this.interTickGapsMs.push(gapMs);

    if (gapMs > 50 && this.interTickGapsMs.length > 2) {
      this.mainThreadStallsOver50ms.push({
        atSec: round2((now - this.startPerf) / 1000),
        gapMs: round2(gapMs),
        drawMs: round2(params.drawMs),
        hidden: document.hidden,
      });
    }

    this.sampleLiveVideoProgress(now, params.liveScreenVideo, this.liveScreenTracker);
    this.sampleLiveVideoProgress(now, params.liveCamVideo, this.liveCamTracker);
  }

  private sampleLiveVideoProgress(
    now: number,
    video: HTMLVideoElement | null,
    tracker: LiveTrackFrameTracker
  ) {
    const q = readPlaybackQuality(video);
    if (!q) return;
    if (tracker.lastTotalFrames < 0) {
      tracker.lastTotalFrames = q.totalVideoFrames;
      tracker.lastFrameAdvancePerf = now;
      return;
    }

    const deltaFrames = q.totalVideoFrames - tracker.lastTotalFrames;
    if (deltaFrames > 0) {
      const gapMs = now - tracker.lastFrameAdvancePerf;
      if (gapMs > tracker.maxGapMs) {
        tracker.maxGapMs = round2(gapMs);
      }
      if (gapMs > 80) {
        tracker.gapsOver80ms.push({
          atSec: round2((now - this.startPerf) / 1000),
          gapMs: round2(gapMs),
          hidden: document.hidden,
        });
      }
      tracker.framesDeliveredDuringRec += deltaFrames;
      tracker.lastTotalFrames = q.totalVideoFrames;
      tracker.lastFrameAdvancePerf = now;
    }
  }

  async finalizeRecording(params: {
    liveScreenVideo: HTMLVideoElement | null;
    liveCamVideo: HTMLVideoElement | null;
  }) {
    this.isActive = false;
    this.stopPerf = performance.now();
    this.liveRvfcCleanup.forEach((fn) => fn());
    this.liveRvfcCleanup = [];

    this.screenQualityEnd = readPlaybackQuality(params.liveScreenVideo);
    this.camQualityEnd = readPlaybackQuality(params.liveCamVideo);

    // Update final video element dimensions in case metadata settled slightly after start
    this.screenSourceMeta.videoElementWidthEnd = params.liveScreenVideo?.videoWidth || 0;
    this.screenSourceMeta.videoElementHeightEnd = params.liveScreenVideo?.videoHeight || 0;
    this.camSourceMeta.videoElementWidthEnd = params.liveCamVideo?.videoWidth || 0;
    this.camSourceMeta.videoElementHeightEnd = params.liveCamVideo?.videoHeight || 0;

    await this.flushToDisk('recording-complete');
  }

  /**
   * Attaches frame-by-frame PTS gap inspection to Edit mode `<video>` elements
   * so we can verify exact missing frame timestamps baked into the recorded blobs.
   */
  attachEditPlaybackInspector(
    editScreenVideo: HTMLVideoElement | null,
    editCamVideo: HTMLVideoElement | null
  ): () => void {
    const cleanups: Array<() => void> = [];

    const setupTrack = (
      kind: 'screen' | 'cam',
      video: HTMLVideoElement | null
    ) => {
      if (!video) return;
      const v = video as VideoWithRVFC;
      const rvfcSupported = typeof v.requestVideoFrameCallback === 'function';

      const diag: EditTrackPlaybackDiagnostics = {
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
        durationSec: Number.isFinite(video.duration) ? round2(video.duration) : 0,
        rvfcSupported,
        rvfcFramesObserved: 0,
        decodedFramesObserved: 0,
        qualitySnapshot: readPlaybackQuality(video),
        ptsGapsOver75ms: [],
        maxPtsJumpMs: 0,
        wallStallsOver80ms: [],
        maxWallStallMs: 0,
        decodeGapsOver80ms: [],
        maxDecodeWallGapMs: 0,
      };
      this.editDiagnostics[kind] = diag;
      this.editDecodeState[kind] = { lastFrames: -1, lastWall: 0, lastMediaTime: 0 };

      const onLoadedMeta = () => {
        diag.videoWidth = video.videoWidth;
        diag.videoHeight = video.videoHeight;
        diag.durationSec = Number.isFinite(video.duration) ? round2(video.duration) : 0;
      };
      video.addEventListener('loadedmetadata', onLoadedMeta);
      cleanups.push(() => video.removeEventListener('loadedmetadata', onLoadedMeta));

      if (rvfcSupported) {
        let lastPts: number | null = null;
        let lastWall: number | null = null;
        let handle = 0;
        let cancelled = false;

        const onFrame = (now: number, meta: { mediaTime: number }) => {
          if (cancelled) return;
          diag.videoWidth = video.videoWidth || diag.videoWidth;
          diag.videoHeight = video.videoHeight || diag.videoHeight;
          diag.qualitySnapshot = readPlaybackQuality(video);

          if (!video.paused && !video.seeking) {
            diag.rvfcFramesObserved += 1;
            if (lastPts !== null && lastWall !== null) {
              const ptsDeltaMs = (meta.mediaTime - lastPts) * 1000;
              const wallDeltaMs = now - lastWall;

              // Ignore loop wraps / manual seeks (negative or > 2.5s jumps)
              if (ptsDeltaMs > 0 && ptsDeltaMs < 2500) {
                if (ptsDeltaMs > diag.maxPtsJumpMs) {
                  diag.maxPtsJumpMs = round2(ptsDeltaMs);
                }
                if (ptsDeltaMs > 75) {
                  diag.ptsGapsOver75ms.push({
                    atMediaTimeSec: round2(meta.mediaTime),
                    ptsJumpMs: round2(ptsDeltaMs),
                    wallJumpMs: round2(wallDeltaMs),
                  });
                }
              }

              if (wallDeltaMs > 0 && wallDeltaMs < 2500) {
                if (wallDeltaMs > diag.maxWallStallMs) {
                  diag.maxWallStallMs = round2(wallDeltaMs);
                }
                if (wallDeltaMs > 80) {
                  diag.wallStallsOver80ms.push({
                    atMediaTimeSec: round2(meta.mediaTime),
                    ptsJumpMs: round2(ptsDeltaMs),
                    wallJumpMs: round2(wallDeltaMs),
                  });
                }
              }
            }
            lastPts = meta.mediaTime;
            lastWall = now;
          } else {
            lastPts = null;
            lastWall = null;
          }

          handle = v.requestVideoFrameCallback!(onFrame);
        };

        handle = v.requestVideoFrameCallback!(onFrame);
        cleanups.push(() => {
          cancelled = true;
          v.cancelVideoFrameCallback?.(handle);
        });
      } else {
        // Fallback polling for browsers without requestVideoFrameCallback
        let lastTime: number | null = null;
        let lastWall: number | null = null;
        const interval = window.setInterval(() => {
          if (video.paused || video.seeking) {
            lastTime = null;
            lastWall = null;
            return;
          }
          const now = performance.now();
          const t = video.currentTime;
          diag.qualitySnapshot = readPlaybackQuality(video);
          if (lastTime !== null && lastWall !== null) {
            const wallDeltaMs = now - lastWall;
            const mediaDeltaMs = (t - lastTime) * 1000;
            if (mediaDeltaMs === 0 && wallDeltaMs > 80) {
              diag.wallStallsOver80ms.push({
                atMediaTimeSec: round2(t),
                ptsJumpMs: 0,
                wallJumpMs: round2(wallDeltaMs),
              });
            }
          } else {
            lastTime = t;
            lastWall = now;
          }
          if (lastTime !== t) {
            lastTime = t;
            lastWall = now;
          }
        }, 25);
        cleanups.push(() => window.clearInterval(interval));
      }

      const onPauseOrEnded = () => {
        diag.qualitySnapshot = readPlaybackQuality(video);
        void this.flushToDisk('edit-playback');
      };
      video.addEventListener('pause', onPauseOrEnded);
      video.addEventListener('ended', onPauseOrEnded);
      cleanups.push(() => {
        video.removeEventListener('pause', onPauseOrEnded);
        video.removeEventListener('ended', onPauseOrEnded);
      });
    };

    setupTrack('screen', editScreenVideo);
    setupTrack('cam', editCamVideo);

    // Also flush periodically every 4s if actively playing in Edit mode
    const flushTimer = window.setInterval(() => {
      const sPlaying = editScreenVideo && !editScreenVideo.paused;
      const cPlaying = editCamVideo && !editCamVideo.paused;
      if (sPlaying || cPlaying) {
        void this.flushToDisk('edit-playback-live');
      }
    }, 4000);
    cleanups.push(() => window.clearInterval(flushTimer));

    return () => {
      cleanups.forEach((fn) => fn());
    };
  }

  recordEditCompositorFrame(
    editScreenVideo: HTMLVideoElement | null,
    editCamVideo: HTMLVideoElement | null
  ) {
    const now = performance.now();
    const sample = (kind: 'screen' | 'cam', video: HTMLVideoElement | null) => {
      const diag = this.editDiagnostics[kind];
      if (!video || !diag) return;
      diag.videoWidth = video.videoWidth || diag.videoWidth;
      diag.videoHeight = video.videoHeight || diag.videoHeight;

      if (video.paused || video.seeking) {
        this.editDecodeState[kind].lastFrames = -1;
        return;
      }

      const q = readPlaybackQuality(video);
      if (!q) return;
      diag.qualitySnapshot = q;

      const st = this.editDecodeState[kind];
      if (st.lastFrames < 0) {
        st.lastFrames = q.totalVideoFrames;
        st.lastWall = now;
        st.lastMediaTime = video.currentTime;
        return;
      }

      const deltaFrames = q.totalVideoFrames - st.lastFrames;
      if (deltaFrames > 0) {
        const wallGapMs = now - st.lastWall;
        const mediaAdvanceMs = (video.currentTime - st.lastMediaTime) * 1000;
        diag.decodedFramesObserved += deltaFrames;

        if (wallGapMs > 0 && wallGapMs < 2500) {
          if (wallGapMs > diag.maxDecodeWallGapMs) {
            diag.maxDecodeWallGapMs = round2(wallGapMs);
          }
          if (wallGapMs > 80) {
            diag.decodeGapsOver80ms.push({
              atMediaTimeSec: round2(video.currentTime),
              wallGapMs: round2(wallGapMs),
              mediaAdvanceMs: round2(mediaAdvanceMs),
            });
          }
        }

        st.lastFrames = q.totalVideoFrames;
        st.lastWall = now;
        st.lastMediaTime = video.currentTime;
      }
    };

    sample('screen', editScreenVideo);
    sample('cam', editCamVideo);
  }

  buildReport(phase: string) {
    const durationSec = round2(
      ((this.stopPerf || performance.now()) - this.startPerf) / 1000
    );

    const summarizeLiveTracker = (
      tracker: LiveTrackFrameTracker,
      qStart: VideoQualitySnapshot | null,
      qEnd: VideoQualitySnapshot | null
    ) => ({
      framesDeliveredDuringRec: tracker.framesDeliveredDuringRec,
      effectiveSourceFps:
        durationSec > 0 ? round2(tracker.framesDeliveredDuringRec / durationSec) : 0,
      rvfcCallbacksDuringRec: tracker.rvfcCallbacks,
      droppedDecodeFramesDuringRec:
        qStart && qEnd ? qEnd.droppedVideoFrames - qStart.droppedVideoFrames : null,
      maxInterFrameGapMs: tracker.maxGapMs,
      gapsOver80msCount: tracker.gapsOver80ms.length,
      gapsOver80ms: tracker.gapsOver80ms.slice(0, 60),
    });

    const summarizeRecorder = (rec: RecorderDiagnostics | null) => {
      if (!rec) return null;
      return {
        mimeType: rec.mimeType,
        targetVideoBitsPerSecond: rec.targetVideoBitsPerSecond,
        totalBytes: rec.totalBytes,
        averageRecordedMbps:
          durationSec > 0 ? round2(((rec.totalBytes * 8) / durationSec) / 1_000_000) : 0,
        chunkCount: rec.chunks.length,
        chunkWallDeltasMs: summarizeNumbers(rec.chunks.map((c) => c.wallDeltaMs)),
        chunks: rec.chunks,
      };
    };

    return {
      sessionId: this.sessionId,
      phase,
      capturedAtIso: new Date().toISOString(),
      recordingDurationSec: durationSec,
      environment: {
        userAgent: navigator.userAgent,
        hardwareConcurrency: navigator.hardwareConcurrency || null,
        devicePixelRatio: window.devicePixelRatio,
        screenCssSize: `${window.screen.width}x${window.screen.height}`,
        screenPhysicalApprox: `${Math.round(window.screen.width * window.devicePixelRatio)}x${Math.round(window.screen.height * window.devicePixelRatio)}`,
        hasRequestVideoFrameCallback:
          typeof HTMLVideoElement !== 'undefined' &&
          'requestVideoFrameCallback' in HTMLVideoElement.prototype,
        supportedRecorderMimeTypes: probeSupportedMimeTypes(),
      },
      sources: {
        screen: this.screenSourceMeta,
        cam: this.camSourceMeta,
      },
      livePreEncoderDelivery: {
        screen: summarizeLiveTracker(
          this.liveScreenTracker,
          this.screenQualityStart,
          this.screenQualityEnd
        ),
        cam: summarizeLiveTracker(
          this.liveCamTracker,
          this.camQualityStart,
          this.camQualityEnd
        ),
      },
      compositorMainThread: {
        rafTicks: this.rafTicks,
        workerBgTicks: this.workerBgTicks,
        effectiveCompositorFps:
          durationSec > 0
            ? round2((this.rafTicks + this.workerBgTicks) / durationSec)
            : 0,
        drawDurationMs: summarizeNumbers(this.drawDurationsMs),
        drawOver8msCount: this.drawDurationsMs.filter((d) => d > 8).length,
        drawOver16msCount: this.drawDurationsMs.filter((d) => d > 16).length,
        interTickGapMs: summarizeNumbers(this.interTickGapsMs),
        mainThreadStallsOver50ms: this.mainThreadStallsOver50ms.slice(0, 50),
        visibilityEvents: this.visibilityEvents,
      },
      recorders: {
        screen: summarizeRecorder(this.recorders.screen),
        cam: summarizeRecorder(this.recorders.cam),
      },
      editPlaybackPostEncoder: this.editDiagnostics,
    };
  }

  async flushToDisk(phase: string): Promise<void> {
    if (!IS_DEBUG_TELEMETRY) return;
    const payload = this.buildReport(phase);
    try {
      const res = await fetch('/__debug/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        this.onStatusUpdate?.(`Saved (${phase})`);
      } else {
        console.warn('[NineSixteen Telemetry] Server returned', res.status);
      }
    } catch (err) {
      console.warn('[NineSixteen Telemetry] Could not write to dev server:', err);
    }
  }
}
