/**
 * Recording & Playback Diagnostic Telemetry (enabled via `?debug=1` or `?debug=true`)
 *
 * Captures capture track settings, live compositor timings, WebCodecs encoder
 * packet/keyframe intervals, and WebCodecs Edit-mode frame presentation & seek latencies,
 * writing structured JSON to `.debug/telemetry-latest.json` via Vite dev middleware.
 */

export const IS_DEBUG_TELEMETRY: boolean = (() => {
  if (typeof window === 'undefined') return false;
  const val = new URLSearchParams(window.location.search).get('debug');
  return val === '1' || val === 'true';
})();

interface EncoderTrackTelemetry {
  codec: string;
  fullCodecString: string | null;
  width: number;
  height: number;
  targetBitrate: number;
  keyFrameIntervalSec: number;
  framesSubmitted: number;
  backpressureDrops: number;
  packetsEncoded: number;
  keyPacketsEncoded: number;
  totalBytes: number;
  keyPacketTimestampsSec: number[];
  maxEncodeGapMs: number;
  lastPacketWallPerf: number;
}

interface PlaybackGapEvent {
  atMediaTimeSec: number;
  ptsJumpMs: number;
  wallJumpMs: number;
}

interface WebCodecsPlaybackTrackDiag {
  width: number;
  height: number;
  codec: string | null;
  durationSec: number;
  framesPresented: number;
  ptsGapsOver75ms: PlaybackGapEvent[];
  maxPtsJumpMs: number;
  wallStallsOver80ms: PlaybackGapEvent[];
  maxWallStallMs: number;
  seekLatenciesMs: number[];
  lastPtsSec: number | null;
  lastWallPerf: number | null;
}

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
  private liveAudioSummary: Record<string, unknown> | null = null;

  private encoders: Record<'screen' | 'cam', EncoderTrackTelemetry | null> = {
    screen: null,
    cam: null,
  };

  private editPlayback: Record<'screen' | 'cam', WebCodecsPlaybackTrackDiag | null> = {
    screen: null,
    cam: null,
  };

  private exportSummary: Record<string, unknown> | null = null;
  private onStatusUpdate?: (msg: string) => void;

  constructor(onStatusUpdate?: (msg: string) => void) {
    this.sessionId = new Date().toISOString().replace(/[:.]/g, '-');
    this.onStatusUpdate = onStatusUpdate;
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
      audioLabel: aTrack?.label || null,
      audioSettings: aTrack?.getSettings?.() || null,
      videoElementWidth: params.liveCamVideo?.videoWidth || 0,
      videoElementHeight: params.liveCamVideo?.videoHeight || 0,
    };

    this.onStatusUpdate?.('Recording (WebCodecs)...');
  }

  registerWebCodecsVideoEncoder(
    kind: 'screen' | 'cam',
    info: {
      codec: string;
      width: number;
      height: number;
      targetBitrate: number;
      keyFrameIntervalSec: number;
    }
  ) {
    this.encoders[kind] = {
      ...info,
      fullCodecString: null,
      framesSubmitted: 0,
      backpressureDrops: 0,
      packetsEncoded: 0,
      keyPacketsEncoded: 0,
      totalBytes: 0,
      keyPacketTimestampsSec: [],
      maxEncodeGapMs: 0,
      lastPacketWallPerf: this.startPerf || performance.now(),
    };
  }

  recordLiveAudioCaptureSummary(summary: Record<string, unknown>) {
    this.liveAudioSummary = summary;
  }

  recordEncoderConfig(kind: 'screen' | 'cam', fullCodec: string) {
    const enc = this.encoders[kind];
    if (enc) enc.fullCodecString = fullCodec;
  }

  recordFrameSubmitted(kind: 'screen' | 'cam') {
    const enc = this.encoders[kind];
    if (enc) enc.framesSubmitted += 1;
  }

  recordBackpressureDrop(kind: 'screen' | 'cam') {
    const enc = this.encoders[kind];
    if (enc) enc.backpressureDrops += 1;
  }

  recordEncodedPacket(
    kind: 'screen' | 'cam',
    packet: { timestampSec: number; byteLength: number; isKey: boolean }
  ) {
    const enc = this.encoders[kind];
    if (!enc) return;
    const now = performance.now();
    const gap = now - enc.lastPacketWallPerf;
    enc.lastPacketWallPerf = now;
    if (enc.packetsEncoded > 0 && gap > enc.maxEncodeGapMs) {
      enc.maxEncodeGapMs = round2(gap);
    }
    enc.packetsEncoded += 1;
    enc.totalBytes += packet.byteLength;
    if (packet.isKey) {
      enc.keyPacketsEncoded += 1;
      enc.keyPacketTimestampsSec.push(round2(packet.timestampSec));
    }
  }

  recordVisibilityChange(hidden: boolean) {
    if (!this.isActive) return;
    this.visibilityEvents.push({
      atSec: round2((performance.now() - this.startPerf) / 1000),
      hidden,
    });
  }

  recordCompositorFrame(params: { drawMs: number; fromBackgroundWorker: boolean }) {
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
  }

  async finalizeRecording(params: {
    liveScreenVideo: HTMLVideoElement | null;
    liveCamVideo: HTMLVideoElement | null;
  }) {
    this.isActive = false;
    this.stopPerf = performance.now();

    this.screenSourceMeta.videoElementWidthEnd = params.liveScreenVideo?.videoWidth || 0;
    this.screenSourceMeta.videoElementHeightEnd = params.liveScreenVideo?.videoHeight || 0;
    this.camSourceMeta.videoElementWidthEnd = params.liveCamVideo?.videoWidth || 0;
    this.camSourceMeta.videoElementHeightEnd = params.liveCamVideo?.videoHeight || 0;

    await this.flushToDisk('recording-complete');
  }

  initEditTrack(
    kind: 'screen' | 'cam',
    meta: { width: number; height: number; codec: string | null; durationSec: number }
  ) {
    this.editPlayback[kind] = {
      width: meta.width,
      height: meta.height,
      codec: meta.codec,
      durationSec: round2(meta.durationSec),
      framesPresented: 0,
      ptsGapsOver75ms: [],
      maxPtsJumpMs: 0,
      wallStallsOver80ms: [],
      maxWallStallMs: 0,
      seekLatenciesMs: [],
      lastPtsSec: null,
      lastWallPerf: null,
    };
  }

  resetEditPlaybackContinuity() {
    for (const kind of ['screen', 'cam'] as const) {
      const diag = this.editPlayback[kind];
      if (diag) {
        diag.lastPtsSec = null;
        diag.lastWallPerf = null;
      }
    }
  }

  recordEditSeekLatency(kind: 'screen' | 'cam', latencyMs: number) {
    const diag = this.editPlayback[kind];
    if (diag) {
      diag.seekLatenciesMs.push(round2(latencyMs));
    }
  }

  recordWebCodecsPlaybackFrame(kind: 'screen' | 'cam', timestampSec: number) {
    const diag = this.editPlayback[kind];
    if (!diag) return;
    const now = performance.now();
    diag.framesPresented += 1;

    if (diag.lastPtsSec !== null && diag.lastWallPerf !== null) {
      const ptsJumpMs = (timestampSec - diag.lastPtsSec) * 1000;
      const wallJumpMs = now - diag.lastWallPerf;

      if (ptsJumpMs > 0 && ptsJumpMs < 2500) {
        if (ptsJumpMs > diag.maxPtsJumpMs) {
          diag.maxPtsJumpMs = round2(ptsJumpMs);
        }
        if (ptsJumpMs > 75) {
          diag.ptsGapsOver75ms.push({
            atMediaTimeSec: round2(timestampSec),
            ptsJumpMs: round2(ptsJumpMs),
            wallJumpMs: round2(wallJumpMs),
          });
        }
      }

      if (wallJumpMs > 0 && wallJumpMs < 2500) {
        if (wallJumpMs > diag.maxWallStallMs) {
          diag.maxWallStallMs = round2(wallJumpMs);
        }
        if (wallJumpMs > 80) {
          diag.wallStallsOver80ms.push({
            atMediaTimeSec: round2(timestampSec),
            ptsJumpMs: round2(ptsJumpMs),
            wallJumpMs: round2(wallJumpMs),
          });
        }
      }
    }

    diag.lastPtsSec = timestampSec;
    diag.lastWallPerf = now;
  }

  recordExportSummary(summary: Record<string, unknown>) {
    this.exportSummary = summary;
    void this.flushToDisk('export-complete');
  }

  buildReport(phase: string) {
    const durationSec = round2(
      ((this.stopPerf || performance.now()) - this.startPerf) / 1000
    );

    const summarizeEncoder = (enc: EncoderTrackTelemetry | null) => {
      if (!enc) return null;
      return {
        codec: enc.codec,
        fullCodecString: enc.fullCodecString,
        encodedSize: `${enc.width}x${enc.height}`,
        targetBitrate: enc.targetBitrate,
        keyFrameIntervalSec: enc.keyFrameIntervalSec,
        framesSubmitted: enc.framesSubmitted,
        backpressureDrops: enc.backpressureDrops,
        packetsEncoded: enc.packetsEncoded,
        effectiveEncodedFps: durationSec > 0 ? round2(enc.packetsEncoded / durationSec) : 0,
        keyPacketsEncoded: enc.keyPacketsEncoded,
        keyPacketTimestampsSec: enc.keyPacketTimestampsSec.slice(0, 60),
        totalBytes: enc.totalBytes,
        averageRecordedMbps:
          durationSec > 0 ? round2(((enc.totalBytes * 8) / durationSec) / 1_000_000) : 0,
        maxEncodeGapMs: enc.maxEncodeGapMs,
      };
    };

    const summarizePlayback = (diag: WebCodecsPlaybackTrackDiag | null) => {
      if (!diag) return null;
      return {
        width: diag.width,
        height: diag.height,
        codec: diag.codec,
        durationSec: diag.durationSec,
        framesPresented: diag.framesPresented,
        maxPtsJumpMs: diag.maxPtsJumpMs,
        ptsGapsOver75msCount: diag.ptsGapsOver75ms.length,
        ptsGapsOver75ms: diag.ptsGapsOver75ms.slice(0, 50),
        maxWallStallMs: diag.maxWallStallMs,
        wallStallsOver80msCount: diag.wallStallsOver80ms.length,
        wallStallsOver80ms: diag.wallStallsOver80ms.slice(0, 50),
        seekLatenciesMs: summarizeNumbers(diag.seekLatenciesMs),
      };
    };

    return {
      sessionId: this.sessionId,
      engine: 'webcodecs-mediabunny',
      phase,
      capturedAtIso: new Date().toISOString(),
      recordingDurationSec: durationSec,
      environment: {
        userAgent: navigator.userAgent,
        hardwareConcurrency: navigator.hardwareConcurrency || null,
        devicePixelRatio: window.devicePixelRatio,
        screenCssSize: `${window.screen.width}x${window.screen.height}`,
        hasVideoEncoder: typeof VideoEncoder !== 'undefined',
        hasVideoDecoder: typeof VideoDecoder !== 'undefined',
        hasAudioEncoder: typeof AudioEncoder !== 'undefined',
      },
      sources: {
        screen: this.screenSourceMeta,
        cam: this.camSourceMeta,
        liveAudioCapture: this.liveAudioSummary,
      },
      compositorMainThread: {
        rafTicks: this.rafTicks,
        workerBgTicks: this.workerBgTicks,
        effectiveCompositorFps:
          durationSec > 0 ? round2((this.rafTicks + this.workerBgTicks) / durationSec) : 0,
        drawDurationMs: summarizeNumbers(this.drawDurationsMs),
        interTickGapMs: summarizeNumbers(this.interTickGapsMs),
        mainThreadStallsOver50ms: this.mainThreadStallsOver50ms.slice(0, 50),
        visibilityEvents: this.visibilityEvents,
      },
      webCodecsEncoders: {
        screen: summarizeEncoder(this.encoders.screen),
        cam: summarizeEncoder(this.encoders.cam),
      },
      editPlaybackWebCodecs: {
        screen: summarizePlayback(this.editPlayback.screen),
        cam: summarizePlayback(this.editPlayback.cam),
      },
      exportSummary: this.exportSummary,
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
      }
    } catch (err) {
      console.warn('[NineSixteen Telemetry] Could not write to dev server:', err);
    }
  }
}
