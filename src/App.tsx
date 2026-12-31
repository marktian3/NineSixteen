import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BackgroundStyle,
  CropRect,
  DEFAULT_SEGMENT_CONFIG,
  LAYOUT_META,
  LayoutPreset,
  SegmentConfig,
  TimelineSegment,
} from './types';
import { CANVAS_HEIGHT, CANVAS_WIDTH, renderCompositeFrame } from './compositor';
import { ScreenCropSelector } from './components/ScreenCropSelector';
import { TimelineEditor } from './components/TimelineEditor';
import { createDemoStreams, DemoStreamsController } from './demoStreams';
import { IS_DEBUG_TELEMETRY, RecordingTelemetrySession } from './telemetry';
import { WebCodecsDualPlayer, WebCodecsRecorderSession } from './webcodecsEngine';
import { VoiceIsolationMode } from './audioCleanup';
import {
  areSegmentsContiguousInSource,
  packTimelineSegments,
} from './timelineMath';
import {
  AlertCircle,
  Camera,
  CircleDot,
  FlipHorizontal,
  Mic,
  Square,
} from 'lucide-react';

type StudioMode = 'live' | 'edit';

function isStreamLive(stream: MediaStream | null): boolean {
  if (!stream) return false;
  return stream.active && stream.getVideoTracks().some((t) => t.readyState === 'live');
}

export function App() {
  // Studio mode: 'live' (setup & recording) vs 'edit' (post-recording non-destructive timeline)
  const [mode, setMode] = useState<StudioMode>('live');

  // Active configuration in live mode
  const [liveConfig, setLiveConfig] = useState<SegmentConfig>(DEFAULT_SEGMENT_CONFIG);

  // Live capture states (true when user's real Screen / real Camera is active; falls back to Demo when false)
  const [hasScreen, setHasScreen] = useState(false);
  const [hasCam, setHasCam] = useState(false);
  const [cameraDevices, setCameraDevices] = useState<MediaDeviceInfo[]>([]);
  const [micDevices, setMicDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedCamId, setSelectedCamId] = useState<string>('');
  const [selectedMicId, setSelectedMicId] = useState<string>('');
  const [micStreamEpoch, setMicStreamEpoch] = useState<number>(0);
  const micMeterBarRef = useRef<HTMLDivElement | null>(null);
  const meterAudioCtxRef = useRef<AudioContext | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [isStoppingRecording, setIsStoppingRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [segments, setSegments] = useState<TimelineSegment[]>([]);
  const [selectedSegmentId, setSelectedSegmentId] = useState<string | null>(null);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [trimStart, setTrimStart] = useState(0);
  const [trimEnd, setTrimEnd] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);

  // Live MediaStream preview video elements (Edit mode uses WebCodecs CanvasSink with zero <video> DOM elements)
  const liveScreenVideoRef = useRef<HTMLVideoElement | null>(null);
  const liveCamVideoRef = useRef<HTMLVideoElement | null>(null);

  // Main 9:16 composite canvas (1080x1920)
  const compositeCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // MediaStreams & WebCodecs Sessions
  const screenStreamRef = useRef<MediaStream | null>(null);
  const camStreamRef = useRef<MediaStream | null>(null);
  const demoControllerRef = useRef<DemoStreamsController | null>(null);

  const recorderSessionRef = useRef<WebCodecsRecorderSession | null>(null);
  const editPlayerRef = useRef<WebCodecsDualPlayer | null>(null);
  const recordStartPerfRef = useRef<number>(0);
  const recordedSegmentsLogRef = useRef<TimelineSegment[]>([]);
  const telemetryRef = useRef<RecordingTelemetrySession | null>(null);
  const [debugStatus, setDebugStatus] = useState<string | null>(
    IS_DEBUG_TELEMETRY ? 'Ready' : null
  );
  const [voiceIsolationMode, setVoiceIsolationMode] = useState<VoiceIsolationMode>('natural');
  const [hasVoiceIsolation, setHasVoiceIsolation] = useState(false);
  const [undoStack, setUndoStack] = useState<
    Array<{
      segments: TimelineSegment[];
      trimStart: number;
      trimEnd: number;
      selectedSegmentId: string | null;
    }>
  >([]);
  const [redoStack, setRedoStack] = useState<
    Array<{
      segments: TimelineSegment[];
      trimStart: number;
      trimEnd: number;
      selectedSegmentId: string | null;
    }>
  >([]);

  // Interactive canvas drag state (bubble move or split ratio drag)
  const canvasDragRef = useRef<{
    type: 'bubble' | 'split' | null;
    offsetX: number;
    offsetY: number;
  }>({ type: null, offsetX: 0, offsetY: 0 });

  // Determine the currently active SegmentConfig (either liveConfig or the active timeline segment)
  const activeEditSegment = useMemo(() => {
    if (mode !== 'edit' || segments.length === 0) return null;
    return (
      segments.find((s) => s.id === selectedSegmentId) ||
      segments.find((s) => currentTime >= s.startTime && currentTime <= s.endTime) ||
      segments[0]
    );
  }, [mode, segments, selectedSegmentId, currentTime]);

  const currentConfig: SegmentConfig = useMemo(() => {
    if (mode === 'edit' && activeEditSegment) {
      return activeEditSegment.config;
    }
    return liveConfig;
  }, [mode, activeEditSegment, liveConfig]);

  // Update config helper
  const updateConfig = useCallback(
    (updater: (prev: SegmentConfig) => SegmentConfig) => {
      if (mode === 'edit') {
        setSegments((prevSegments) => {
          const targetId =
            selectedSegmentId ||
            prevSegments.find((s) => currentTime >= s.startTime && currentTime <= s.endTime)?.id ||
            prevSegments[0]?.id;
          if (!targetId) return prevSegments;
          return prevSegments.map((seg) =>
            seg.id === targetId ? { ...seg, config: updater(seg.config) } : seg
          );
        });
      } else {
        setLiveConfig((prev) => {
          const next = updater(prev);
          if (isRecording && recordedSegmentsLogRef.current.length > 0) {
            const elapsed = (performance.now() - recordStartPerfRef.current) / 1000;
            const log = recordedSegmentsLogRef.current;
            const last = log[log.length - 1];
            if (last.config.layout !== next.layout && elapsed - last.startTime > 0.4) {
              last.endTime = elapsed;
              last.sourceEnd = elapsed;
              log.push({
                id: `seg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                startTime: elapsed,
                endTime: elapsed + 0.1,
                sourceStart: elapsed,
                sourceEnd: elapsed + 0.1,
                config: structuredClone(next),
              });
            } else {
              last.config = structuredClone(next);
            }
          }
          return next;
        });
      }
    },
    [mode, selectedSegmentId, currentTime, isRecording]
  );

  // Attach demo fallback stream to screen video element
  const attachDemoScreen = useCallback(() => {
    const demoScreen = demoControllerRef.current?.screenStream || null;
    if (liveScreenVideoRef.current && demoScreen) {
      liveScreenVideoRef.current.srcObject = demoScreen;
      liveScreenVideoRef.current.play().catch(() => {});
    }
  }, []);

  // Attach demo fallback stream to camera video element
  const attachDemoCam = useCallback(() => {
    const demoCam = demoControllerRef.current?.camStream || null;
    if (liveCamVideoRef.current && demoCam) {
      liveCamVideoRef.current.srcObject = demoCam;
      liveCamVideoRef.current.play().catch(() => {});
    }
  }, []);

  // Auto-load background demo fallback feeds on mount (StrictMode-safe)
  useEffect(() => {
    const demo = createDemoStreams();
    demoControllerRef.current = demo;

    if (!screenStreamRef.current && liveScreenVideoRef.current) {
      liveScreenVideoRef.current.srcObject = demo.screenStream;
      liveScreenVideoRef.current.play().catch(() => {});
    }
    if (!camStreamRef.current && liveCamVideoRef.current) {
      liveCamVideoRef.current.srcObject = demo.camStream;
      liveCamVideoRef.current.play().catch(() => {});
    }

    return () => {
      demo.stop();
      if (demoControllerRef.current === demo) {
        demoControllerRef.current = null;
      }
    };
  }, []);

  // Connect or Change Real Screen / Window Share
  const handleConnectScreen = async () => {
    setErrorBanner(null);
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: 2560, max: 2560 },
          height: { ideal: 1440, max: 1440 },
          frameRate: { ideal: 60, max: 60 },
        },
        audio: false,
      });

      // Stop previous real screen stream if switching windows/screens
      screenStreamRef.current?.getTracks().forEach((t) => t.stop());
      screenStreamRef.current = stream;

      if (liveScreenVideoRef.current) {
        liveScreenVideoRef.current.srcObject = stream;
        await liveScreenVideoRef.current.play().catch(() => {});
      }
      setHasScreen(true);

      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        screenStreamRef.current = null;
        setHasScreen(false);
        attachDemoScreen();
      });
    } catch (err) {
      console.warn('Screen selection cancelled or failed:', err);
    }
  };

  // Turn Off Real Screen Share -> automatically fall back to Demo screen
  const handleDisableScreen = () => {
    setErrorBanner(null);
    screenStreamRef.current?.getTracks().forEach((t) => t.stop());
    screenStreamRef.current = null;
    setHasScreen(false);
    attachDemoScreen();
  };

  // Helpers to identify built-in MacBook / FaceTime camera & MacBook microphone
  const isBuiltInMacCamera = (label: string) => /macbook|facetime|built-in/i.test(label);
  const isBuiltInMacMic = (label: string) => /macbook|built-in/i.test(label);

  // Enumerate, deduplicate (e.g. duplicate Continuity Camera/Mic entries), and sort MacBook hardware first
  const refreshMediaDevices = useCallback(async (): Promise<{
    cameras: MediaDeviceInfo[];
    mics: MediaDeviceInfo[];
  }> => {
    if (!navigator.mediaDevices?.enumerateDevices) return { cameras: [], mics: [] };
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();

      const dedupeAndSort = (
        list: MediaDeviceInfo[],
        isPreferred: (label: string) => boolean
      ): MediaDeviceInfo[] => {
        const seenLabels = new Set<string>();
        const unique: MediaDeviceInfo[] = [];
        for (const dev of list) {
          if (dev.deviceId === 'default' || dev.deviceId === 'communications') continue;
          const normLabel = dev.label.trim().toLowerCase();
          if (normLabel) {
            if (seenLabels.has(normLabel)) continue;
            seenLabels.add(normLabel);
          }
          unique.push(dev);
        }
        // If filtering out 'default' left nothing (unlikely), fall back to raw list
        const finalUnique = unique.length > 0 ? unique : list;
        finalUnique.sort((a, b) => {
          const aPref = isPreferred(a.label) ? 0 : 1;
          const bPref = isPreferred(b.label) ? 0 : 1;
          return aPref - bPref;
        });
        return finalUnique;
      };

      const uniqueCams = dedupeAndSort(
        devices.filter((d) => d.kind === 'videoinput'),
        isBuiltInMacCamera
      );
      const uniqueMics = dedupeAndSort(
        devices.filter((d) => d.kind === 'audioinput'),
        isBuiltInMacMic
      );

      setCameraDevices(uniqueCams);
      setMicDevices(uniqueMics);
      return { cameras: uniqueCams, mics: uniqueMics };
    } catch {
      // Ignore enumeration errors before permission grant
      return { cameras: [], mics: [] };
    }
  }, []);

  useEffect(() => {
    void refreshMediaDevices();
    const onChange = () => {
      void refreshMediaDevices();
    };
    navigator.mediaDevices?.addEventListener?.('devicechange', onChange);
    return () => {
      navigator.mediaDevices?.removeEventListener?.('devicechange', onChange);
    };
  }, [refreshMediaDevices]);

  const startCameraStream = async (camDeviceId?: string, micDeviceId?: string) => {
    setErrorBanner(null);

    // Create/resume the meter AudioContext synchronously inside the user-gesture turn
    // BEFORE awaiting getUserMedia (whose permission prompt expires transient activation).
    try {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!meterAudioCtxRef.current || meterAudioCtxRef.current.state === 'closed') {
        meterAudioCtxRef.current = new Ctx();
      }
      if (meterAudioCtxRef.current.state === 'suspended') {
        void meterAudioCtxRef.current.resume().catch(() => {});
      }
    } catch {
      // ignore if Web Audio unavailable
    }

    try {
      let targetCamId = camDeviceId;
      let targetMicId = micDeviceId;

      if (!targetCamId || !targetMicId) {
        const existing = await refreshMediaDevices();
        if (!targetCamId) {
          const macCam = existing.cameras.find((d) => isBuiltInMacCamera(d.label));
          if (macCam?.deviceId) targetCamId = macCam.deviceId;
        }
        if (!targetMicId) {
          const macMic = existing.mics.find((d) => isBuiltInMacMic(d.label));
          if (macMic?.deviceId) targetMicId = macMic.deviceId;
        }
      }

      const buildConstraints = (cId?: string, mId?: string): MediaStreamConstraints => ({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 60 },
          ...(cId ? { deviceId: { exact: cId } } : {}),
        },
        // Keep WebRTC voice processing disabled so browser AGC/AEC never progressively ducks
        // continuous speech over time. Note: on macOS Firefox this bypasses CoreAudio's +30 dB
        // VoiceProcessingIO preamp, which `normalizeMonoSpeechBuffer` in webcodecsEngine.ts
        // normalizes via a single constant scalar gain on finalize.
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          ...(mId ? { deviceId: { exact: mId } } : {}),
        },
      });

      let stream = await navigator.mediaDevices.getUserMedia(
        buildConstraints(targetCamId, targetMicId)
      );

      // Now that permission is granted, refresh labels and check if macOS defaulted to Continuity iPhone Camera OR iPhone Mic
      const updated = await refreshMediaDevices();
      const macCam = updated.cameras.find((d) => isBuiltInMacCamera(d.label));
      const macMic = updated.mics.find((d) => isBuiltInMacMic(d.label));

      const openedCamLabel = stream.getVideoTracks()[0]?.label || '';
      const openedMicLabel = stream.getAudioTracks()[0]?.label || '';

      const needCamSwitch =
        !camDeviceId &&
        Boolean(macCam?.deviceId) &&
        !isBuiltInMacCamera(openedCamLabel) &&
        stream.getVideoTracks()[0]?.getSettings()?.deviceId !== macCam?.deviceId;

      const needMicSwitch =
        !micDeviceId &&
        Boolean(macMic?.deviceId) &&
        !isBuiltInMacMic(openedMicLabel) &&
        stream.getAudioTracks()[0]?.getSettings()?.deviceId !== macMic?.deviceId;

      if (needCamSwitch || needMicSwitch) {
        const nextCamId = needCamSwitch
          ? macCam!.deviceId
          : targetCamId || stream.getVideoTracks()[0]?.getSettings()?.deviceId;
        const nextMicId = needMicSwitch
          ? macMic!.deviceId
          : targetMicId || stream.getAudioTracks()[0]?.getSettings()?.deviceId;

        stream.getTracks().forEach((t) => t.stop());
        stream = await navigator.mediaDevices.getUserMedia(buildConstraints(nextCamId, nextMicId));
        targetCamId = nextCamId;
        targetMicId = nextMicId;
      }

      // Stop previous camera/mic stream tracks if switching devices
      camStreamRef.current?.getTracks().forEach((t) => t.stop());

      camStreamRef.current = stream;
      if (liveCamVideoRef.current) {
        liveCamVideoRef.current.srcObject = stream;
        await liveCamVideoRef.current.play().catch(() => {});
      }

      const activeCamId =
        stream.getVideoTracks()[0]?.getSettings()?.deviceId || targetCamId || '';
      const matchedCam =
        updated.cameras.find((d) => d.deviceId === activeCamId) ||
        updated.cameras.find(
          (d) =>
            d.label &&
            d.label.trim().toLowerCase() ===
              (stream.getVideoTracks()[0]?.label || '').trim().toLowerCase()
        );

      const activeMicId =
        stream.getAudioTracks()[0]?.getSettings()?.deviceId || targetMicId || '';
      const matchedMic =
        updated.mics.find((d) => d.deviceId === activeMicId) ||
        updated.mics.find(
          (d) =>
            d.label &&
            d.label.trim().toLowerCase() ===
              (stream.getAudioTracks()[0]?.label || '').trim().toLowerCase()
        );

      setSelectedCamId(matchedCam?.deviceId || activeCamId);
      setSelectedMicId(matchedMic?.deviceId || activeMicId);
      setHasCam(true);
      setMicStreamEpoch((n) => n + 1);
    } catch (err) {
      console.warn('Webcam/mic selection cancelled or failed:', err);
      setErrorBanner('Could not access camera/microphone. Check browser permissions.');
    }
  };

  // Zero-re-render Live Microphone Level Meter (updates DOM bar directly via ref)
  useEffect(() => {
    if (!hasCam || mode !== 'live') {
      if (micMeterBarRef.current) {
        micMeterBarRef.current.style.transform = 'scaleX(0)';
      }
      return;
    }

    const aTrack = camStreamRef.current?.getAudioTracks().find((t) => t.readyState === 'live');
    if (!aTrack) return;

    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!meterAudioCtxRef.current || meterAudioCtxRef.current.state === 'closed') {
      meterAudioCtxRef.current = new Ctx();
    }
    const ctx = meterAudioCtxRef.current;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }

    const resumeOnGesture = () => {
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
    };
    window.addEventListener('pointerdown', resumeOnGesture, { passive: true });

    // Persistent references inside effect scope so Firefox GC never collects the source node
    const meterStream = new MediaStream([aTrack]);
    const sourceNode = ctx.createMediaStreamSource(meterStream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048; // ~43ms window at 48kHz so 50ms polling never misses syllable peaks
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    sourceNode.connect(analyser);
    analyser.connect(silentGain);
    silentGain.connect(ctx.destination);

    const timeData = new Float32Array(analyser.fftSize);
    let smoothed = 0;
    let noiseFloor = 0.0016;
    let rollingSpeechPeak = 0.011;

    const timer = window.setInterval(() => {
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }

      analyser.getFloatTimeDomainData(timeData);
      let peak = 0;
      for (let i = 0; i < timeData.length; i++) {
        const abs = Math.abs(timeData[i]);
        if (abs > peak) peak = abs;
      }

      // Auto-ranging dB envelope: tracks ambient noise floor downward quickly (upward very slowly)
      // and tracks the mic's speech ceiling dynamically so both raw padded macOS MEMS mics
      // (~0.0085 speech) and hot USB mics (~0.35 speech) bounce naturally across 40–90%.
      if (peak > 0.0001) {
        if (peak < noiseFloor) {
          noiseFloor = noiseFloor * 0.85 + peak * 0.15;
        } else if (peak < noiseFloor * 2.0) {
          noiseFloor = noiseFloor * 0.992 + peak * 0.008;
        }
      }

      const gateThreshold = Math.max(0.0022, noiseFloor * 2.2);
      let target = 0;

      if (peak > gateThreshold) {
        if (peak > rollingSpeechPeak) {
          rollingSpeechPeak = rollingSpeechPeak * 0.35 + peak * 0.65;
        } else {
          rollingSpeechPeak = Math.max(gateThreshold * 4, rollingSpeechPeak * 0.996);
        }

        const floorDb = 20 * Math.log10(gateThreshold);
        const ceilDb = Math.max(floorDb + 8, 20 * Math.log10(rollingSpeechPeak * 1.15));
        const curDb = 20 * Math.log10(peak);
        const ratio = Math.max(0, Math.min(1, (curDb - floorDb) / (ceilDb - floorDb)));
        target = 0.14 + 0.86 * ratio;
      } else {
        rollingSpeechPeak = Math.max(gateThreshold * 4, rollingSpeechPeak * 0.998);
      }

      smoothed = target > smoothed ? smoothed * 0.25 + target * 0.75 : smoothed * 0.72;
      if (smoothed < 0.01) smoothed = 0;

      if (micMeterBarRef.current) {
        micMeterBarRef.current.style.transform = `scaleX(${smoothed.toFixed(3)})`;
      }
    }, 50);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('pointerdown', resumeOnGesture);
      try {
        sourceNode.disconnect();
        analyser.disconnect();
        silentGain.disconnect();
      } catch {
        // ignore
      }
    };
  }, [hasCam, mode, micStreamEpoch]);

  // Start/Stop Webcam + Mic (falls back to Demo camera when turned Off)
  const handleToggleCam = async () => {
    setErrorBanner(null);
    if (hasCam) {
      camStreamRef.current?.getTracks().forEach((t) => t.stop());
      camStreamRef.current = null;
      setHasCam(false);
      setSelectedCamId('');
      setSelectedMicId('');
      attachDemoCam();
      return;
    }

    await startCameraStream();
  };

  // Pause synthetic background demo canvas loop whenever both real streams are connected or in edit mode
  useEffect(() => {
    demoControllerRef.current?.setPaused(mode === 'edit' || (hasScreen && hasCam));
  }, [mode, hasScreen, hasCam]);

  // Keep refs to liveConfig, segments, and currentTime so UI interactions never restart the render loop
  const currentTimeRef = useRef(currentTime);
  currentTimeRef.current = currentTime;
  const liveConfigRef = useRef(liveConfig);
  liveConfigRef.current = liveConfig;
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;

  // Main 9:16 Canvas Render Loop (60fps rAF when tab is visible + 30fps Web Worker ticker when tab is backgrounded)
  useEffect(() => {
    let rafId = 0;

    const drawCurrentFrame = (fromBackgroundWorker = false) => {
      const canvas = compositeCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const t0 = IS_DEBUG_TELEMETRY ? performance.now() : 0;

      if (mode === 'live') {
        renderCompositeFrame(
          ctx,
          CANVAS_WIDTH,
          CANVAS_HEIGHT,
          liveScreenVideoRef.current,
          liveCamVideoRef.current,
          liveConfigRef.current
        );
        if (IS_DEBUG_TELEMETRY) {
          telemetryRef.current?.recordCompositorFrame({
            drawMs: performance.now() - t0,
            fromBackgroundWorker,
          });
        }
      } else {
        const player = editPlayerRef.current;
        const t = player ? player.getCurrentTime() : currentTimeRef.current;
        const curSegments = segmentsRef.current;
        const seg =
          curSegments.find((s) => t >= s.startTime && t <= s.endTime) ||
          curSegments[curSegments.length - 1] || {
            config: liveConfigRef.current,
          };
        renderCompositeFrame(
          ctx,
          CANVAS_WIDTH,
          CANVAS_HEIGHT,
          player?.getScreenFrame() ?? null,
          player?.getCamFrame() ?? null,
          seg.config
        );
      }
    };

    const renderLoop = () => {
      drawCurrentFrame(false);
      rafId = requestAnimationFrame(renderLoop);
    };

    rafId = requestAnimationFrame(renderLoop);

    // Inline Web Worker ticker so canvas keeps rendering at 30fps when user switches to another browser tab
    const workerBlob = new Blob(
      [
        `let id = null;
         onmessage = (e) => {
           if (e.data === 'start') {
             if (!id) id = setInterval(() => postMessage('tick'), 1000 / 30);
           } else if (e.data === 'stop') {
             if (id) { clearInterval(id); id = null; }
           }
         };`,
      ],
      { type: 'application/javascript' }
    );
    const workerUrl = URL.createObjectURL(workerBlob);
    const bgWorker = new Worker(workerUrl);

    bgWorker.onmessage = () => {
      if (document.hidden) {
        drawCurrentFrame(true);
      }
    };

    const handleVisibilityChange = () => {
      if (IS_DEBUG_TELEMETRY) {
        telemetryRef.current?.recordVisibilityChange(document.hidden);
      }
      if (document.hidden) {
        bgWorker.postMessage('start');
      } else {
        bgWorker.postMessage('stop');
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    if (document.hidden) {
      bgWorker.postMessage('start');
    }

    return () => {
      cancelAnimationFrame(rafId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      bgWorker.postMessage('stop');
      bgWorker.terminate();
      URL.revokeObjectURL(workerUrl);
    };
  }, [mode]);

  // Recording elapsed timer (floor to whole seconds so React only re-renders 1x/sec)
  useEffect(() => {
    if (!isRecording) return;
    const interval = window.setInterval(() => {
      setRecordingSeconds(Math.floor((performance.now() - recordStartPerfRef.current) / 1000));
    }, 500);
    return () => window.clearInterval(interval);
  }, [isRecording]);

  // Dispose any active WebCodecs / Web Audio sessions on unmount
  useEffect(() => {
    return () => {
      void recorderSessionRef.current?.stop();
      editPlayerRef.current?.dispose();
      if (meterAudioCtxRef.current && meterAudioCtxRef.current.state !== 'closed') {
        void meterAudioCtxRef.current.close().catch(() => {});
        meterAudioCtxRef.current = null;
      }
    };
  }, []);

  // Start Dual-Track WebCodecs Recording (Raw Screen + Raw Camera/Mic with 1s forced keyframes)
  const handleStartRecording = async () => {
    try {
      setErrorBanner(null);
      editPlayerRef.current?.dispose();
      editPlayerRef.current = null;

      const activeScreenStream =
        isStreamLive(screenStreamRef.current) && screenStreamRef.current
          ? screenStreamRef.current
          : demoControllerRef.current?.screenStream || null;

      const activeCamStream =
        isStreamLive(camStreamRef.current) && camStreamRef.current
          ? camStreamRef.current
          : demoControllerRef.current?.camStream || null;

      recordStartPerfRef.current = performance.now();
      setRecordingSeconds(0);
      recordedSegmentsLogRef.current = [
        {
          id: `seg-${Date.now()}`,
          startTime: 0,
          endTime: 0,
          sourceStart: 0,
          sourceEnd: 0,
          config: structuredClone(liveConfig),
        },
      ];

      const telemetry = IS_DEBUG_TELEMETRY
        ? new RecordingTelemetrySession(setDebugStatus)
        : null;
      telemetryRef.current = telemetry;
      telemetry?.startRecording({
        screenStream: activeScreenStream,
        camStream: activeCamStream,
        isRealScreen: isStreamLive(screenStreamRef.current),
        isRealCam: isStreamLive(camStreamRef.current),
        liveScreenVideo: liveScreenVideoRef.current,
        liveCamVideo: liveCamVideoRef.current,
      });

      const session = await WebCodecsRecorderSession.start({
        screenStream: isStreamLive(activeScreenStream) ? activeScreenStream : null,
        camStream: isStreamLive(activeCamStream) ? activeCamStream : null,
        liveScreenVideo: liveScreenVideoRef.current,
        liveCamVideo: liveCamVideoRef.current,
        telemetry,
      });

      recorderSessionRef.current = session;
      setIsRecording(true);
    } catch (err) {
      console.error('Failed to start WebCodecs recording:', err);
      setErrorBanner(
        err instanceof Error
          ? `Recording failed to start: ${err.message}`
          : 'Recording failed to start.'
      );
      setIsRecording(false);
    }
  };

  const handleStopRecording = async () => {
    const session = recorderSessionRef.current;
    if (!session || isStoppingRecording) return;

    setIsStoppingRecording(true);
    setIsRecording(false);
    recorderSessionRef.current = null;

    try {
      const {
        screenBlob,
        camBlob,
        audioBuffer,
        naturalAudioBuffer,
        maxAudioBuffer,
        durationSec,
      } = await session.stop();
      const telemetry = telemetryRef.current;

      const player = await WebCodecsDualPlayer.create({
        screenBlob,
        camBlob,
        audioBuffer,
        naturalAudioBuffer,
        maxAudioBuffer,
        voiceIsolationMode,
        telemetry,
        onTimeUpdate: (t) => setCurrentTime(t),
        onPlaybackEnded: (resetTo) => {
          setCurrentTime(resetTo);
          setIsPlaying(false);
        },
      });

      editPlayerRef.current = player;
      setHasVoiceIsolation(player.hasVoiceIsolation());
      const finalDuration = Math.max(0.8, player.getDuration() || durationSec);
      const rawSegments = recordedSegmentsLogRef.current.map((s, idx, arr) =>
        idx === arr.length - 1
          ? { ...s, endTime: finalDuration, sourceEnd: finalDuration }
          : s
      );
      const { segments: finalSegments, duration: packedDuration } =
        packTimelineSegments(rawSegments);
      player.setSegments(finalSegments);

      setUndoStack([]);
      setRedoStack([]);
      setDuration(packedDuration);
      setTrimStart(0);
      setTrimEnd(packedDuration);
      setCurrentTime(0);
      setSegments(finalSegments);
      setSelectedSegmentId(finalSegments[0]?.id || null);
      setMode('edit');

      void telemetry?.finalizeRecording({
        liveScreenVideo: liveScreenVideoRef.current,
        liveCamVideo: liveCamVideoRef.current,
      });
    } catch (err) {
      console.error('Failed to finalize recording:', err);
      setErrorBanner(
        err instanceof Error
          ? `Failed to finalize recording: ${err.message}`
          : 'Failed to finalize recording.'
      );
    } finally {
      setIsStoppingRecording(false);
    }
  };

  const handleSeek = useCallback(
    (time: number) => {
      const clamped = Math.max(0, Math.min(duration || 100, time));
      setCurrentTime(clamped);
      void editPlayerRef.current?.seek(clamped);
    },
    [duration]
  );

  const handleTogglePlay = useCallback(async () => {
    if (mode !== 'edit' || !editPlayerRef.current) return;
    if (isPlaying) {
      editPlayerRef.current.pause();
      setIsPlaying(false);
    } else {
      await editPlayerRef.current.play(currentTime, trimStart, trimEnd);
      setIsPlaying(true);
    }
  }, [mode, isPlaying, currentTime, trimStart, trimEnd]);

  const pushUndoSnapshot = useCallback(() => {
    setUndoStack((prev) => [
      ...prev.slice(-49),
      {
        segments: structuredClone(segments),
        trimStart,
        trimEnd,
        selectedSegmentId,
      },
    ]);
    setRedoStack([]);
  }, [segments, trimStart, trimEnd, selectedSegmentId]);

  const applyEditedSegments = useCallback(
    (
      nextRawSegments: TimelineSegment[],
      nextSelectedId: string | null,
      seekTargetSec?: number,
      explicitTrim?: { start: number; end: number }
    ) => {
      const { segments: packed, duration: nextDur } = packTimelineSegments(nextRawSegments);
      const wasTrimmedToEnd = Math.abs(trimEnd - duration) < 0.08;
      const nextTrimStart = explicitTrim
        ? Math.max(0, Math.min(nextDur - 0.1, explicitTrim.start))
        : Math.max(0, Math.min(nextDur - 0.1, trimStart));
      const nextTrimEnd = explicitTrim
        ? Math.max(nextTrimStart + 0.1, Math.min(nextDur, explicitTrim.end))
        : wasTrimmedToEnd
          ? nextDur
          : Math.max(nextTrimStart + 0.1, Math.min(nextDur, trimEnd));

      if (isPlaying) {
        editPlayerRef.current?.pause();
        setIsPlaying(false);
      }

      editPlayerRef.current?.setSegments(packed);
      editPlayerRef.current?.setTrimBounds(nextTrimStart, nextTrimEnd);

      const nextPlayhead = Math.max(
        0,
        Math.min(nextDur, seekTargetSec !== undefined ? seekTargetSec : currentTime)
      );

      setSegments(packed);
      setDuration(nextDur);
      setTrimStart(nextTrimStart);
      setTrimEnd(nextTrimEnd);
      setSelectedSegmentId(nextSelectedId);
      setCurrentTime(nextPlayhead);
      void editPlayerRef.current?.seek(nextPlayhead);
    },
    [trimStart, trimEnd, duration, isPlaying, currentTime]
  );

  // Split segment at current playhead (Post-recording non-destructive edit)
  const handleSplitAtPlayhead = useCallback(() => {
    if (mode !== 'edit') return;
    const splitTime = currentTime;
    const idx = segments.findIndex(
      (s) => splitTime > s.startTime + 0.2 && splitTime < s.endTime - 0.2
    );
    if (idx === -1) return;

    pushUndoSnapshot();
    const target = segments[idx];
    const splitSourceTime = target.sourceStart + (splitTime - target.startTime);
    const firstHalf: TimelineSegment = {
      ...target,
      endTime: splitTime,
      sourceEnd: splitSourceTime,
    };
    const secondHalf: TimelineSegment = {
      id: `seg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      startTime: splitTime,
      endTime: target.endTime,
      sourceStart: splitSourceTime,
      sourceEnd: target.sourceEnd,
      config: structuredClone(target.config),
    };
    const next = [...segments];
    next.splice(idx, 1, firstHalf, secondHalf);
    applyEditedSegments(next, secondHalf.id, splitTime);
  }, [mode, currentTime, segments, pushUndoSnapshot, applyEditedSegments]);

  const handleDeleteSegment = useCallback(
    (segmentId: string) => {
      if (mode !== 'edit' || segments.length <= 1) return;
      const idx = segments.findIndex((s) => s.id === segmentId);
      if (idx === -1) return;

      pushUndoSnapshot();
      const deletedStart = segments[idx].startTime;
      const next = segments.filter((s) => s.id !== segmentId);
      const nextSelected = next[Math.min(idx, next.length - 1)]?.id ?? null;
      applyEditedSegments(next, nextSelected, deletedStart);
    },
    [mode, segments, pushUndoSnapshot, applyEditedSegments]
  );

  const handleDeleteSegmentSplit = useCallback(
    (segmentId: string) => {
      const idx = segments.findIndex((s) => s.id === segmentId);
      if (idx <= 0) return;
      if (!areSegmentsContiguousInSource(segments[idx - 1], segments[idx])) return;

      pushUndoSnapshot();
      const mergedPrev: TimelineSegment = {
        ...segments[idx - 1],
        endTime: segments[idx].endTime,
        sourceEnd: segments[idx].sourceEnd,
      };
      const next = [...segments];
      next.splice(idx - 1, 2, mergedPrev);
      applyEditedSegments(next, mergedPrev.id);
    },
    [segments, pushUndoSnapshot, applyEditedSegments]
  );

  const handleUndo = useCallback(() => {
    if (mode !== 'edit' || undoStack.length === 0) return;
    const prevSnap = undoStack[undoStack.length - 1];
    setUndoStack((s) => s.slice(0, -1));
    setRedoStack((r) => [
      ...r.slice(-49),
      {
        segments: structuredClone(segments),
        trimStart,
        trimEnd,
        selectedSegmentId,
      },
    ]);
    applyEditedSegments(prevSnap.segments, prevSnap.selectedSegmentId, undefined, {
      start: prevSnap.trimStart,
      end: prevSnap.trimEnd,
    });
  }, [mode, undoStack, segments, trimStart, trimEnd, selectedSegmentId, applyEditedSegments]);

  const handleRedo = useCallback(() => {
    if (mode !== 'edit' || redoStack.length === 0) return;
    const nextSnap = redoStack[redoStack.length - 1];
    setRedoStack((r) => r.slice(0, -1));
    setUndoStack((u) => [
      ...u.slice(-49),
      {
        segments: structuredClone(segments),
        trimStart,
        trimEnd,
        selectedSegmentId,
      },
    ]);
    applyEditedSegments(nextSnap.segments, nextSnap.selectedSegmentId, undefined, {
      start: nextSnap.trimStart,
      end: nextSnap.trimEnd,
    });
  }, [mode, redoStack, segments, trimStart, trimEnd, selectedSegmentId, applyEditedSegments]);

  // Deterministic Offline Frame-by-Frame Export via WebCodecs (1080x1920 @ 30fps -> MP4)
  const handleExportEditedVideo = async () => {
    const player = editPlayerRef.current;
    if (!player || isExporting) return;

    setIsExporting(true);
    setExportProgress(0);
    setIsPlaying(false);
    setErrorBanner(null);

    try {
      const { blob, ext } = await player.exportEditedVideo({
        trimStart,
        trimEnd,
        segments,
        fallbackConfig: liveConfig,
        onProgress: setExportProgress,
      });

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `NineSixteen-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${ext}`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      console.error('Export failed:', err);
      setErrorBanner(
        err instanceof Error ? `Export failed: ${err.message}` : 'Video export failed.'
      );
    } finally {
      setIsExporting(false);
      setExportProgress(0);
    }
  };

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }
      const isMod = e.metaKey || e.ctrlKey;
      if (isMod && e.key.toLowerCase() === 'z' && mode === 'edit') {
        e.preventDefault();
        if (e.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
        return;
      }
      if (isMod && e.key.toLowerCase() === 'y' && mode === 'edit') {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (e.key === '1') {
        updateConfig((c) => ({ ...c, layout: 'split-top-cam' }));
      } else if (e.key === '2') {
        updateConfig((c) => ({ ...c, layout: 'circle-bubble' }));
      } else if (e.key === ' ' && mode === 'edit') {
        e.preventDefault();
        handleTogglePlay();
      } else if ((e.key === 's' || e.key === 'S') && mode === 'edit') {
        e.preventDefault();
        handleSplitAtPlayhead();
      } else if ((e.key === 'Backspace' || e.key === 'Delete') && mode === 'edit') {
        if (activeEditSegment && segments.length > 1) {
          e.preventDefault();
          handleDeleteSegment(activeEditSegment.id);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    mode,
    updateConfig,
    handleTogglePlay,
    handleSplitAtPlayhead,
    handleDeleteSegment,
    handleUndo,
    handleRedo,
    activeEditSegment,
    segments.length,
  ]);

  // Direct 9:16 Canvas Interaction
  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = compositeCanvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const normX = (e.clientX - rect.left) / rect.width;
    const normY = (e.clientY - rect.top) / rect.height;

    const isBubbleActive = currentConfig.layout === 'circle-bubble';

    if (isBubbleActive) {
      const dx = normX - currentConfig.bubbleX;
      const dy = (normY - currentConfig.bubbleY) * (CANVAS_HEIGHT / CANVAS_WIDTH);
      const dist = Math.hypot(dx, dy);
      if (dist <= currentConfig.bubbleRadius * 1.25) {
        e.currentTarget.setPointerCapture(e.pointerId);
        canvasDragRef.current = {
          type: 'bubble',
          offsetX: normX - currentConfig.bubbleX,
          offsetY: normY - currentConfig.bubbleY,
        };
        return;
      }
    } else {
      if (Math.abs(normY - currentConfig.splitRatio) < 0.05) {
        e.currentTarget.setPointerCapture(e.pointerId);
        canvasDragRef.current = {
          type: 'split',
          offsetX: 0,
          offsetY: 0,
        };
      }
    }
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!canvasDragRef.current.type || !compositeCanvasRef.current) return;
    const rect = compositeCanvasRef.current.getBoundingClientRect();
    const normX = (e.clientX - rect.left) / rect.width;
    const normY = (e.clientY - rect.top) / rect.height;

    if (canvasDragRef.current.type === 'bubble') {
      const r = currentConfig.bubbleRadius;
      const rY = (r * CANVAS_WIDTH) / CANVAS_HEIGHT;
      const nextX = Math.max(
        r + 0.02,
        Math.min(1 - r - 0.02, normX - canvasDragRef.current.offsetX)
      );
      const nextY = Math.max(
        rY + 0.02,
        Math.min(1 - rY - 0.02, normY - canvasDragRef.current.offsetY)
      );
      updateConfig((c) => ({ ...c, bubbleX: nextX, bubbleY: nextY }));
    } else if (canvasDragRef.current.type === 'split') {
      const nextRatio = Math.max(0.18, Math.min(0.6, normY));
      updateConfig((c) => ({ ...c, splitRatio: Number(nextRatio.toFixed(2)) }));
    }
  };

  const handleCanvasPointerUp = () => {
    canvasDragRef.current.type = null;
  };

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-zinc-950 text-zinc-100">
      {/* Hidden Video Elements for Live Raw MediaStream Capture Only */}
      <video ref={liveScreenVideoRef} muted playsInline className="hidden" />
      <video ref={liveCamVideoRef} muted playsInline className="hidden" />

      {/* Error Banner if any */}
      {errorBanner && (
        <div className="bg-rose-950/90 border-b border-rose-800 px-5 py-2 text-xs text-rose-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{errorBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            className="text-rose-300 hover:text-white underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Workspace Area */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left Sidebar: Branding, Layout Controls, Sources, and Primary Action */}
        <aside className="w-80 shrink-0 border-r border-zinc-800/80 bg-zinc-950/60 flex flex-col">
          {/* Sidebar Brand Header */}
          <div className="h-13 shrink-0 px-4 border-b border-zinc-800/80 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-violet-600 to-fuchsia-600 flex items-center justify-center font-bold text-xs tracking-tighter">
                9:16
              </div>
              <span className="font-semibold text-sm tracking-tight text-white">NineSixteen</span>
            </div>
            {IS_DEBUG_TELEMETRY && (
              <span
                title="Debug telemetry enabled (?debug=1) — writes to .debug/telemetry-latest.json"
                className="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-amber-300 text-[10px] font-mono truncate max-w-[140px]"
              >
                DBG: {debugStatus || 'On'}
              </span>
            )}
          </div>

          {/* Scrollable Controls */}
          <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
            {/* Segmented 2-Mode Layout Switcher */}
            <div className="grid grid-cols-2 gap-1 p-1 bg-zinc-900 rounded-xl border border-zinc-800">
            {(
              [
                { id: 'split-top-cam', label: 'Split' },
                { id: 'circle-bubble', label: 'Bubble' },
              ] as { id: LayoutPreset; label: string }[]
            ).map((tab) => {
              const isActive = currentConfig.layout === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() =>
                    updateConfig((c) => ({
                      ...c,
                      layout: tab.id,
                    }))
                  }
                  className={`py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                    isActive
                      ? 'bg-violet-600 text-white shadow-sm'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          {/* Contextual Layout Controls */}
          <div className="bg-zinc-900/70 border border-zinc-800/80 rounded-xl p-3 space-y-3">
            {/* Split Ratio Slider */}
            {currentConfig.layout === 'split-top-cam' && (
              <div className="space-y-1.5">
                <div className="flex justify-between text-xs">
                  <span className="text-zinc-400">Split Ratio</span>
                  <span className="font-mono text-zinc-200">
                    {Math.round(currentConfig.splitRatio * 100)} /{' '}
                    {100 - Math.round(currentConfig.splitRatio * 100)}
                  </span>
                </div>
                <input
                  type="range"
                  min={0.18}
                  max={0.55}
                  step={0.01}
                  value={currentConfig.splitRatio}
                  onChange={(e) =>
                    updateConfig((c) => ({ ...c, splitRatio: parseFloat(e.target.value) }))
                  }
                  className="w-full accent-violet-500"
                />
              </div>
            )}

            {/* Bubble Controls */}
            {currentConfig.layout === 'circle-bubble' && (
              <div className="space-y-2.5">
                <div className="space-y-1">
                  <div className="flex justify-between text-xs">
                    <span className="text-zinc-400">Size</span>
                    <span className="font-mono text-zinc-200">
                      {Math.round(((currentConfig.bubbleRadius - 0.12) / (0.32 - 0.12)) * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.12}
                    max={0.32}
                    step={0.01}
                    value={currentConfig.bubbleRadius}
                    onChange={(e) =>
                      updateConfig((c) => ({ ...c, bubbleRadius: parseFloat(e.target.value) }))
                    }
                    className="w-full accent-violet-500"
                  />
                </div>

                <div className="grid grid-cols-2 gap-1.5">
                  {(['circle', 'rounded'] as const).map((shape) => (
                    <button
                      key={shape}
                      type="button"
                      onClick={() => updateConfig((c) => ({ ...c, bubbleShape: shape }))}
                      className={`py-1 rounded-lg text-xs border transition cursor-pointer capitalize ${
                        currentConfig.bubbleShape === shape
                          ? 'bg-violet-600/25 border-violet-500 text-white'
                          : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {shape === 'rounded' ? 'Squircle' : 'Circle'}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Canvas Padding Slider */}
            <div className="space-y-1 pt-1 border-t border-zinc-800/60">
              <div className="flex justify-between text-xs">
                <span className="text-zinc-400">Padding</span>
                <span className="font-mono text-zinc-200">{currentConfig.canvasPadding}px</span>
              </div>
              <input
                type="range"
                min={0}
                max={32}
                step={2}
                value={currentConfig.canvasPadding}
                onChange={(e) =>
                  updateConfig((c) => ({ ...c, canvasPadding: parseInt(e.target.value, 10) }))
                }
                className="w-full accent-violet-500"
              />
            </div>
          </div>

          {/* Screen Box: Single Source of Truth for Screen Framing & Cropping (Demo fallback when !hasScreen) */}
          <ScreenCropSelector
            screenVideo={
              mode === 'live'
                ? liveScreenVideoRef.current
                : (editPlayerRef.current?.getScreenFrame() ?? null)
            }
            getScreenSource={
              mode === 'live'
                ? () => liveScreenVideoRef.current
                : () => editPlayerRef.current?.getScreenFrame() ?? null
            }
            crop={currentConfig.screenCrop}
            layout={currentConfig.layout}
            splitRatio={currentConfig.splitRatio}
            isDemo={mode === 'live' && !hasScreen}
            onChangeCrop={(nextCrop: CropRect) =>
              updateConfig((c) => ({
                ...c,
                screenCrop: nextCrop,
              }))
            }
            onConnectRealScreen={mode === 'live' ? handleConnectScreen : undefined}
            onDisableScreen={mode === 'live' && hasScreen ? handleDisableScreen : undefined}
          />

          {/* Camera Box: Starts as 'Enable Camera', transitions to Camera Controls when enabled */}
          {hasCam ? (
            <div className="bg-zinc-900/70 border border-zinc-800/80 rounded-xl p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs text-zinc-400">Camera</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => updateConfig((c) => ({ ...c, mirrorCam: !c.mirrorCam }))}
                    className={`flex items-center gap-1 px-2 py-0.5 rounded text-[11px] border transition cursor-pointer ${
                      currentConfig.mirrorCam
                        ? 'bg-violet-600/20 border-violet-500/50 text-violet-200'
                        : 'bg-zinc-950 border-zinc-800 text-zinc-400'
                    }`}
                  >
                    <FlipHorizontal className="w-3 h-3" />
                    <span>Mirror</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleToggleCam}
                    className="px-2 py-0.5 rounded text-[11px] bg-zinc-950 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 border border-zinc-800 transition cursor-pointer"
                  >
                    Off
                  </button>
                </div>
              </div>

              {cameraDevices.length > 0 && (
                <select
                  value={selectedCamId}
                  onChange={(e) => {
                    const nextCamId = e.target.value;
                    setSelectedCamId(nextCamId);
                    void startCameraStream(nextCamId, selectedMicId || undefined);
                  }}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-violet-500"
                >
                  {cameraDevices.map((dev, idx) => (
                    <option key={dev.deviceId || idx} value={dev.deviceId}>
                      {dev.label || `Camera ${idx + 1}`}
                    </option>
                  ))}
                </select>
              )}

              {/* Microphone Selector + Live Input Level Meter */}
              <div className="space-y-1.5 pt-1 border-t border-zinc-800/60">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1.5 text-zinc-400">
                    <Mic className="w-3 h-3 text-emerald-400" />
                    <span>Microphone</span>
                  </span>
                </div>

                {micDevices.length > 0 && (
                  <select
                    value={selectedMicId}
                    onChange={(e) => {
                      const nextMicId = e.target.value;
                      setSelectedMicId(nextMicId);
                      void startCameraStream(selectedCamId || undefined, nextMicId);
                    }}
                    className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-violet-500"
                  >
                    {micDevices.map((dev, idx) => (
                      <option key={dev.deviceId || idx} value={dev.deviceId}>
                        {dev.label || `Microphone ${idx + 1}`}
                      </option>
                    ))}
                  </select>
                )}

                <div
                  title="Live microphone input level"
                  className="h-1.5 w-full rounded-full bg-zinc-950 border border-zinc-800/90 overflow-hidden"
                >
                  <div
                    ref={micMeterBarRef}
                    style={{ transform: 'scaleX(0)' }}
                    className="h-full w-full origin-left bg-gradient-to-r from-emerald-500 via-emerald-400 to-amber-400 transition-transform duration-75"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex justify-between text-xs">
                  <span className="text-zinc-400">Zoom</span>
                  <span className="font-mono text-zinc-300">
                    {currentConfig.camZoom.toFixed(1)}×
                  </span>
                </div>
                <input
                  type="range"
                  min={1.0}
                  max={2.2}
                  step={0.05}
                  value={currentConfig.camZoom}
                  onChange={(e) =>
                    updateConfig((c) => ({ ...c, camZoom: parseFloat(e.target.value) }))
                  }
                  className="w-full accent-violet-500"
                />
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={handleToggleCam}
              className="w-full py-8 bg-zinc-900/70 hover:bg-zinc-900 border border-zinc-800/80 hover:border-zinc-700 rounded-xl flex flex-col items-center justify-center gap-2 text-zinc-300 hover:text-white transition cursor-pointer"
            >
              <Camera className="w-5 h-5 text-violet-400" />
              <span className="text-xs font-medium">Enable Camera</span>
            </button>
          )}
          </div>

          {/* Pinned Sidebar Footer: Primary Record / Stop Action */}
          {mode === 'live' && (
            <div className="p-4 border-t border-zinc-800/80 bg-zinc-950/80 shrink-0">
              {!isRecording ? (
                <button
                  type="button"
                  disabled={isStoppingRecording}
                  onClick={handleStartRecording}
                  className="w-full py-2.5 px-4 rounded-xl bg-rose-600 hover:bg-rose-500 disabled:opacity-60 text-white font-semibold text-xs shadow-lg shadow-rose-600/25 flex items-center justify-center gap-2 transition cursor-pointer"
                >
                  <CircleDot className="w-4 h-4 fill-current" />
                  <span>{isStoppingRecording ? 'Finalizing...' : 'Record'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleStopRecording}
                  className="w-full py-2.5 px-4 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-semibold text-xs shadow-lg shadow-rose-600/40 animate-pulse flex items-center justify-center gap-2 transition cursor-pointer"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                  <span>Stop Recording</span>
                  <span className="font-mono opacity-90">
                    ({Math.floor(recordingSeconds / 60)}:
                    {String(Math.floor(recordingSeconds % 60)).padStart(2, '0')})
                  </span>
                </button>
              )}
            </div>
          )}
        </aside>

        {/* Center Stage: Live 9:16 Vertical Canvas Preview */}
        <main className="flex-1 min-w-0 flex flex-col items-center justify-center p-6 bg-zinc-950 relative overflow-hidden">
          <div className="absolute w-96 h-96 bg-violet-600/10 rounded-full blur-3xl pointer-events-none" />

          {/* Interactive 9:16 Phone Frame Container */}
          <div className="relative h-full max-h-[92vh] aspect-[9/16] rounded-[28px] p-2 bg-zinc-900/90 border border-zinc-800 shadow-2xl flex flex-col">
            <div className="relative w-full h-full rounded-[20px] overflow-hidden bg-black">
              <canvas
                ref={compositeCanvasRef}
                width={CANVAS_WIDTH}
                height={CANVAS_HEIGHT}
                onPointerDown={handleCanvasPointerDown}
                onPointerMove={handleCanvasPointerMove}
                onPointerUp={handleCanvasPointerUp}
                onPointerCancel={handleCanvasPointerUp}
                className="w-full h-full object-contain cursor-grab active:cursor-grabbing"
              />

              {/* Live Recording Badge Overlay (UI only, not baked into canvas) */}
              {isRecording && (
                <div className="absolute top-3 left-3 flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-rose-600/90 text-white text-[11px] font-semibold shadow-lg pointer-events-none">
                  <span className="w-2 h-2 rounded-full bg-white animate-ping" />
                  <span>REC</span>
                </div>
              )}
            </div>
          </div>
        </main>
      </div>

      {/* Bottom Post-Recording Multi-Track Timeline Editor */}
      {mode === 'edit' && (
        <TimelineEditor
          duration={duration}
          currentTime={currentTime}
          isPlaying={isPlaying}
          isExporting={isExporting}
          exportProgress={exportProgress}
          trimStart={trimStart}
          trimEnd={trimEnd}
          segments={segments}
          selectedSegmentId={selectedSegmentId}
          onSeek={handleSeek}
          onTogglePlay={handleTogglePlay}
          onSplitAtPlayhead={handleSplitAtPlayhead}
          onDeleteSegment={handleDeleteSegment}
          onDeleteSegmentSplit={handleDeleteSegmentSplit}
          canUndo={undoStack.length > 0}
          canRedo={redoStack.length > 0}
          onUndo={handleUndo}
          onRedo={handleRedo}
          onSelectSegment={(id) => setSelectedSegmentId(id)}
          onTrimChange={(s, e) => {
            setTrimStart(s);
            setTrimEnd(e);
            editPlayerRef.current?.setTrimBounds(s, e);
          }}
          onExportVideo={handleExportEditedVideo}
          hasVoiceIsolation={hasVoiceIsolation}
          voiceIsolationMode={voiceIsolationMode}
          onChangeVoiceIsolationMode={(nextMode) => {
            setVoiceIsolationMode(nextMode);
            editPlayerRef.current?.setVoiceIsolationMode(nextMode);
          }}
          onDiscardAndNewRecording={() => {
            editPlayerRef.current?.dispose();
            editPlayerRef.current = null;
            setHasVoiceIsolation(false);
            setUndoStack([]);
            setRedoStack([]);
            setIsPlaying(false);
            setMode('live');
          }}
        />
      )}
    </div>
  );
}
export default App;
