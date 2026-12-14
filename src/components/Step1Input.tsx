import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Film,
  Play,
  Ruler,
  ShieldCheck,
  Sparkles,
  Square,
  Upload,
  Video,
} from 'lucide-react';
import type { AppMode, DistanceUnit, PitchConfig, VideoFrameSource } from '../types/cricket';
import { estimateCameraShake, rgbaToGray } from '../core/ballDetector';
import { PITCH_PRESETS, clamp, metersToUnit, unitToMeters } from '../core/units';

interface Step1InputProps {
  mode: AppMode;
  onModeChange: (mode: AppMode) => void;
  pitchConfig: PitchConfig;
  onPitchConfigChange: (config: PitchConfig) => void;
  stabilizationEnabled: boolean;
  onStabilizationChange: (val: boolean) => void;
  neuralEnabled: boolean;
  onNeuralChange: (val: boolean) => void;
  onSourceReady: (
    source: VideoFrameSource,
    fpsOverride: number,
    trimStartSec: number,
    trimEndSec: number,
    previewCanvas: HTMLCanvasElement | null
  ) => void;
  onLaunchDemo: (type: 'lbw' | 'no-batsman') => void;
  isGeneratingDemo: boolean;
}

const FPS_PRESETS = [30, 60, 120, 240];

export function Step1Input({
  mode,
  onModeChange,
  pitchConfig,
  onPitchConfigChange,
  stabilizationEnabled,
  onStabilizationChange,
  neuralEnabled,
  onNeuralChange,
  onSourceReady,
  onLaunchDemo,
  isGeneratingDemo,
}: Step1InputProps) {
  const [inputTab, setInputTab] = useState<'camera' | 'upload'>('upload');

  // Upload state
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoMeta, setVideoMeta] = useState<{
    width: number;
    height: number;
    durationSec: number;
    detectedFps: number;
  } | null>(null);
  const [fpsOverride, setFpsOverride] = useState<number>(60);
  const [trimStart, setTrimStart] = useState<number>(0);
  const [trimEnd, setTrimEnd] = useState<number>(0);
  const uploadVideoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Camera state
  const cameraVideoRef = useRef<HTMLVideoElement | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [autoTrigger, setAutoTrigger] = useState(false);
  const [shakeWarning, setShakeWarning] = useState(false);
  const [actualCamFps, setActualCamFps] = useState<number>(60);
  const [recordingSec, setRecordingSec] = useState(0);
  const [autoStatus, setAutoStatus] = useState<'idle' | 'watching' | 'triggered'>('idle');
  const prevGrayRef = useRef<Uint8Array | null>(null);
  const analysisCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const monitorTimerRef = useRef<number | null>(null);
  const recordTimerRef = useRef<number | null>(null);

  const stopCamera = useCallback(() => {
    if (monitorTimerRef.current !== null) {
      window.clearInterval(monitorTimerRef.current);
      monitorTimerRef.current = null;
    }
    if (recordTimerRef.current !== null) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }
    setCameraActive(false);
    setIsRecording(false);
    setAutoStatus('idle');
  }, []);

  useEffect(() => {
    return () => {
      stopCamera();
    };
  }, [stopCamera]);

  const captureCanvasFrame = (video: HTMLVideoElement): HTMLCanvasElement => {
    const c = document.createElement('canvas');
    const maxW = 720;
    const scale = video.videoWidth > maxW ? maxW / video.videoWidth : 1;
    c.width = Math.max(320, Math.round((video.videoWidth || 640) * scale));
    c.height = Math.max(180, Math.round((video.videoHeight || 360) * scale));
    const ctx = c.getContext('2d');
    if (ctx) {
      ctx.drawImage(video, 0, 0, c.width, c.height);
    }
    return c;
  };

  const startCamera = async () => {
    setCameraError(null);
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Camera access is not supported on this browser/context (HTTPS required on mobile).');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 60, min: 30 },
        },
        audio: false,
      });

      mediaStreamRef.current = stream;
      const track = stream.getVideoTracks()[0];
      const settings = track.getSettings();
      if (settings.frameRate) {
        setActualCamFps(Math.round(settings.frameRate));
      }

      // Attempt continuous exposure/focus lock where mobile hardware allows
      const caps = track.getCapabilities?.() as Record<string, unknown> | undefined;
      if (caps && 'focusMode' in caps && Array.isArray(caps.focusMode)) {
        const modes = caps.focusMode as string[];
        const desired = modes.includes('continuous') ? 'continuous' : modes[0];
        if (desired) {
          track.applyConstraints({ advanced: [{ focusMode: desired } as MediaTrackConstraintSet] }).catch(() => {});
        }
      }

      if (cameraVideoRef.current) {
        cameraVideoRef.current.srcObject = stream;
        await cameraVideoRef.current.play();
      }
      setCameraActive(true);
      prevGrayRef.current = null;

      // Start lightweight shake & auto-delivery monitoring loop
      const anCanvas = document.createElement('canvas');
      anCanvas.width = 160;
      anCanvas.height = 90;
      analysisCanvasRef.current = anCanvas;

      monitorTimerRef.current = window.setInterval(() => {
        const v = cameraVideoRef.current;
        const c = analysisCanvasRef.current;
        if (!v || !c || v.readyState < 2) return;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(v, 0, 0, c.width, c.height);
        const img = ctx.getImageData(0, 0, c.width, c.height);
        const gray = rgbaToGray(img.data);

        if (prevGrayRef.current) {
          const shake = estimateCameraShake(prevGrayRef.current, gray, c.width, c.height);
          setShakeWarning(shake.isShaky);

          // Auto-delivery release zone motion trigger
          if (autoTrigger && !isRecording) {
            setAutoStatus('watching');
            let diffSum = 0;
            let count = 0;
            for (let y = Math.floor(c.height * 0.45); y < Math.floor(c.height * 0.9); y++) {
              for (let x = Math.floor(c.width * 0.25); x < Math.floor(c.width * 0.75); x++) {
                const idx = y * c.width + x;
                diffSum += Math.abs(gray[idx] - prevGrayRef.current[idx]);
                count++;
              }
            }
            const meanMotion = count > 0 ? diffSum / count : 0;
            if (meanMotion > 16 && !shake.isShaky) {
              setAutoStatus('triggered');
              beginRecording(true);
            }
          }
        }
        prevGrayRef.current = gray;
      }, 150);
    } catch (err) {
      setCameraError(err instanceof Error ? err.message : 'Unable to access rear camera.');
    }
  };

  const beginRecording = (autoStop = false) => {
    const stream = mediaStreamRef.current;
    if (!stream || isRecording) return;

    chunksRef.current = [];
    const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
      ? 'video/webm;codecs=vp9'
      : MediaRecorder.isTypeSupported('video/webm')
      ? 'video/webm'
      : 'video/mp4';

    const recorder = new MediaRecorder(stream, { mimeType });
    recorderRef.current = recorder;

    recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) chunksRef.current.push(ev.data);
    };

    recorder.onstop = () => {
      if (recordTimerRef.current !== null) {
        window.clearInterval(recordTimerRef.current);
        recordTimerRef.current = null;
      }
      const blob = new Blob(chunksRef.current, { type: mimeType });
      const url = URL.createObjectURL(blob);
      const preview = cameraVideoRef.current ? captureCanvasFrame(cameraVideoRef.current) : null;
      setIsRecording(false);
      setRecordingSec(0);
      setAutoStatus('idle');
      setInputTab('upload');
      setUploadedFileName('Live Camera Delivery');
      setVideoUrl(url);
      if (preview) {
        // Pre-populate metadata smoothly once video loads
        setFpsOverride(actualCamFps || 60);
      }
    };

    recorder.start(250);
    setIsRecording(true);
    setRecordingSec(0);

    recordTimerRef.current = window.setInterval(() => {
      setRecordingSec((s) => {
        const next = +(s + 0.25).toFixed(2);
        if (autoStop && next >= 3.5) {
          recorder.stop();
        }
        return next;
      });
    }, 250);
  };

  const stopRecording = () => {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadError(null);
    if (!file.type.startsWith('video/') && !/\.(mp4|mov|webm|m4v)$/i.test(file.name)) {
      setUploadError('Please upload a valid MP4, MOV, or WebM video file.');
      return;
    }
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    const url = URL.createObjectURL(file);
    setUploadedFileName(file.name);
    setVideoUrl(url);
    setVideoMeta(null);
  };

  const handleVideoLoadedMetadata = () => {
    const v = uploadVideoRef.current;
    if (!v) return;
    const durationSec = Math.max(0.2, v.duration || 1);
    const detectedFps = durationSec > 6 ? 120 : 60; // heuristic hint for slow-mo mobile clips
    setVideoMeta({
      width: v.videoWidth || 640,
      height: v.videoHeight || 360,
      durationSec,
      detectedFps,
    });
    setFpsOverride(detectedFps === 120 ? 120 : 60);
    setTrimStart(0);
    setTrimEnd(Math.min(durationSec, durationSec));
  };

  const proceedWithUpload = () => {
    const v = uploadVideoRef.current;
    if (!v || !videoUrl || !videoMeta) return;
    const effectiveStart = Math.max(0, Math.min(trimStart, videoMeta.durationSec - 0.1));
    const effectiveEnd = Math.max(effectiveStart + 0.1, Math.min(trimEnd, videoMeta.durationSec));
    const clipDuration = effectiveEnd - effectiveStart;
    const frameCount = Math.max(8, Math.min(180, Math.round(clipDuration * Math.min(fpsOverride, 60))));
    const preview = captureCanvasFrame(v);

    onSourceReady(
      {
        id: `upload-${Date.now()}`,
        label: uploadedFileName || 'Uploaded Delivery',
        width: videoMeta.width,
        height: videoMeta.height,
        fps: fpsOverride,
        durationSec: clipDuration,
        frameCount,
        objectUrl: videoUrl,
        isDemo: false,
      },
      fpsOverride,
      effectiveStart,
      effectiveEnd,
      preview
    );
  };

  return (
    <div className="space-y-4">
      {/* Mode Selection Card */}
      <section className="broadcast-card rounded-2xl p-4 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-base sm:text-lg font-bold text-white flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-emerald-400" />
              1. Delivery Input &amp; Tracking Mode
            </h2>
            <p className="mt-0.5 text-xs sm:text-sm text-slate-400">
              Choose whether a batsman is present, then record live, upload a video, or run an instant demo.
            </p>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:w-auto w-full">
            <button
              type="button"
              onClick={() => onModeChange('no-batsman')}
              className={`rounded-xl border px-3 py-2.5 text-left transition ${
                mode === 'no-batsman'
                  ? 'border-emerald-400 bg-emerald-500/15 text-emerald-200'
                  : 'border-slate-700/70 bg-slate-900/70 text-slate-300 hover:border-slate-600'
              }`}
            >
              <div className="text-xs font-bold">No Batsman</div>
              <div className="text-[10px] text-slate-400">Nets / Solo / Machine</div>
            </button>
            <button
              type="button"
              onClick={() => onModeChange('batsman')}
              className={`rounded-xl border px-3 py-2.5 text-left transition ${
                mode === 'batsman'
                  ? 'border-sky-400 bg-sky-500/15 text-sky-200'
                  : 'border-slate-700/70 bg-slate-900/70 text-slate-300 hover:border-slate-600'
              }`}
            >
              <div className="text-xs font-bold">Batsman Mode</div>
              <div className="text-[10px] text-slate-400">Pads + LBW DRS Engine</div>
            </button>
          </div>
        </div>
      </section>

      {/* Pitch Size & Stabilization Card (asked upfront for small/custom pitches) */}
      <section className="broadcast-card rounded-2xl p-4 sm:p-5 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <Ruler className="h-4 w-4 text-emerald-400" />
              Pitch Size (Bowler Crease to Batter Crease)
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Playing on a small, gully, box, or kids pitch? Enter the exact length so speed &amp; LBW stay accurate.
            </p>
          </div>
          <div className="flex items-center gap-2 self-start sm:self-center">
            <div className="flex rounded-lg bg-slate-900 p-0.5 border border-slate-700">
              {(['m', 'yd', 'ft'] as DistanceUnit[]).map((u) => (
                <button
                  key={u}
                  type="button"
                  onClick={() => onPitchConfigChange({ ...pitchConfig, unit: u })}
                  className={`rounded-md px-2 py-1 text-[11px] font-bold uppercase transition ${
                    pitchConfig.unit === u
                      ? 'bg-emerald-500 text-slate-950'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  {u}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => onStabilizationChange(!stabilizationEnabled)}
              className={`rounded-lg border px-2.5 py-1 text-[11px] font-bold transition ${
                stabilizationEnabled
                  ? 'border-emerald-400/70 bg-emerald-500/15 text-emerald-200'
                  : 'border-slate-700 bg-slate-900 text-slate-400'
              }`}
              title="Automatically cancels handheld human camera shake"
            >
              Stabilize: {stabilizationEnabled ? 'ON' : 'OFF'}
            </button>
            <button
              type="button"
              onClick={() => onNeuralChange(!neuralEnabled)}
              className={`rounded-lg border px-2.5 py-1 text-[11px] font-bold transition ${
                neuralEnabled
                  ? 'border-sky-400/70 bg-sky-500/15 text-sky-200'
                  : 'border-slate-700 bg-slate-900 text-slate-400'
              }`}
              title="Run TensorFlow.js MobileNetV2 SAHI zoomed-crop ball detector + automatic person masking"
            >
              Neural CNN: {neuralEnabled ? 'ON' : 'OFF'}
            </button>
          </div>
        </div>

        <div className="grid gap-2.5 md:grid-cols-12 items-center">
          <div className="md:col-span-3 relative">
            <input
              type="number"
              step="0.1"
              min="3"
              max="99"
              aria-label="Pitch length"
              value={Number(metersToUnit(pitchConfig.lengthMeters, pitchConfig.unit).toFixed(2))}
              onChange={(e) => {
                const val = parseFloat(e.target.value);
                if (!Number.isFinite(val) || val <= 0) return;
                onPitchConfigChange({
                  ...pitchConfig,
                  lengthMeters: clamp(unitToMeters(val, pitchConfig.unit), 3, 30),
                  presetName: 'Custom',
                });
              }}
              className="w-full rounded-xl border border-emerald-500/40 bg-slate-950 px-3 py-2 pr-10 text-base font-extrabold text-emerald-300 tabular-nums focus:outline-none focus:ring-2 focus:ring-emerald-400/60"
            />
            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-bold uppercase text-slate-400">
              {pitchConfig.unit}
            </span>
          </div>
          <div className="md:col-span-9 grid grid-cols-3 sm:grid-cols-5 gap-1.5">
            {PITCH_PRESETS.map((preset) => {
              const selected = Math.abs(pitchConfig.lengthMeters - preset.lengthMeters) < 0.08;
              return (
                <button
                  key={preset.name}
                  type="button"
                  onClick={() =>
                    onPitchConfigChange({
                      ...pitchConfig,
                      lengthMeters: preset.lengthMeters,
                      widthMeters: preset.widthMeters,
                      presetName: preset.name,
                    })
                  }
                  className={`rounded-xl border px-2 py-1.5 text-center transition ${
                    selected
                      ? 'border-emerald-400 bg-emerald-500/15 text-emerald-200'
                      : 'border-slate-700/80 bg-slate-900/70 text-slate-300 hover:border-slate-500'
                  }`}
                >
                  <div className="text-xs font-bold">{preset.shortLabel}</div>
                  <div className="text-[10px] text-slate-400 tabular-nums">{preset.lengthMeters.toFixed(1)}m</div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Full Pitch vs Half Pitch (Bowling Wickets Off-Screen) */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-2.5 text-xs">
          <div className="text-slate-400">
            <span className="font-bold text-slate-200">Camera Framing:</span>{' '}
            {pitchConfig.viewMode === 'half'
              ? 'Release point + striker stumps visible (bowling wickets hidden)'
              : 'Both bowling & batting creases visible'}
          </div>
          <div className="flex rounded-lg bg-slate-900 p-0.5 border border-slate-700">
            <button
              type="button"
              onClick={() => onPitchConfigChange({ ...pitchConfig, viewMode: 'full' })}
              className={`rounded-md px-2.5 py-1 text-[11px] font-bold transition ${
                (pitchConfig.viewMode ?? 'full') === 'full'
                  ? 'bg-emerald-500 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              Full Pitch
            </button>
            <button
              type="button"
              onClick={() => onPitchConfigChange({ ...pitchConfig, viewMode: 'half', visibleFraction: pitchConfig.visibleFraction ?? 0.55 })}
              className={`rounded-md px-2.5 py-1 text-[11px] font-bold transition ${
                pitchConfig.viewMode === 'half'
                  ? 'bg-sky-400 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              Half Pitch (Release Only)
            </button>
          </div>
        </div>
      </section>

      {/* Instant Built-In Demo Mode */}
      <section className="broadcast-card rounded-2xl p-4 sm:p-5 border-emerald-500/25">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-amber-400" />
              <h3 className="text-sm font-bold text-white">Try Demo Delivery (End-to-End CV Pipeline)</h3>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              Generates real synthetic video frames and runs them through our Web Worker detector, Kalman tracker, homography, 3D replay, and LBW engine.
            </p>
          </div>
          <div className="flex flex-wrap gap-2 shrink-0">
            <button
              type="button"
              disabled={isGeneratingDemo}
              onClick={() => onLaunchDemo('lbw')}
              className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 rounded-xl bg-sky-500 px-3.5 py-2.5 text-xs font-bold text-slate-950 shadow-lg shadow-sky-900/40 hover:bg-sky-400 transition disabled:opacity-60"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              {isGeneratingDemo ? 'Building...' : 'Demo LBW Review'}
            </button>
            <button
              type="button"
              disabled={isGeneratingDemo}
              onClick={() => onLaunchDemo('no-batsman')}
              className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 py-2.5 text-xs font-bold text-slate-950 shadow-lg shadow-emerald-900/40 hover:bg-emerald-400 transition disabled:opacity-60"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              {isGeneratingDemo ? 'Building...' : 'Demo Solo Bowl'}
            </button>
          </div>
        </div>
      </section>

      {/* Input Source Switcher */}
      <section className="broadcast-card rounded-2xl overflow-hidden">
        <div className="grid grid-cols-2 border-b border-slate-800/80 bg-slate-950/60">
          <button
            type="button"
            onClick={() => {
              setInputTab('upload');
              stopCamera();
            }}
            className={`flex items-center justify-center gap-2 py-3 text-sm font-semibold transition border-b-2 ${
              inputTab === 'upload'
                ? 'border-emerald-400 text-emerald-300 bg-emerald-500/5'
                : 'border-transparent text-slate-400 hover:text-white'
            }`}
          >
            <Film className="h-4 w-4" />
            Upload Video
          </button>
          <button
            type="button"
            onClick={() => setInputTab('camera')}
            className={`flex items-center justify-center gap-2 py-3 text-sm font-semibold transition border-b-2 ${
              inputTab === 'camera'
                ? 'border-emerald-400 text-emerald-300 bg-emerald-500/5'
                : 'border-transparent text-slate-400 hover:text-white'
            }`}
          >
            <Camera className="h-4 w-4" />
            Live Camera
          </button>
        </div>

        <div className="p-4 sm:p-5">
          {inputTab === 'upload' ? (
            <div className="space-y-4">
              <input
                ref={fileInputRef}
                type="file"
                accept="video/mp4,video/quicktime,video/webm,video/*"
                className="hidden"
                onChange={handleFileChange}
              />

              {!videoUrl ? (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex w-full flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-slate-700 bg-slate-950/50 px-6 py-12 text-center hover:border-emerald-500/60 hover:bg-emerald-500/5 transition"
                >
                  <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                    <Upload className="h-7 w-7" />
                  </div>
                  <div>
                    <div className="text-sm sm:text-base font-bold text-white">
                      Tap to Upload Cricket Delivery Video
                    </div>
                    <div className="mt-1 text-xs text-slate-400">
                      Supports MP4, MOV, and WebM (30 / 60 / 120 / 240 fps slow-motion)
                    </div>
                  </div>
                </button>
              ) : (
                <div className="space-y-4">
                  <div className="relative overflow-hidden rounded-xl bg-black border border-slate-800">
                    <video
                      ref={uploadVideoRef}
                      src={videoUrl}
                      controls
                      playsInline
                      muted
                      onLoadedMetadata={handleVideoLoadedMetadata}
                      className="max-h-[340px] w-full object-contain"
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-1.5 text-emerald-300 font-semibold truncate">
                      <CheckCircle2 className="h-4 w-4 shrink-0" />
                      <span className="truncate">{uploadedFileName}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="text-slate-300 underline hover:text-white"
                    >
                      Change file
                    </button>
                  </div>

                  {videoMeta && (
                    <div className="grid gap-4 sm:grid-cols-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3.5">
                      {/* FPS Override */}
                      <div>
                        <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-2">
                          Video Frame Rate (FPS Override)
                        </label>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {FPS_PRESETS.map((fps) => (
                            <button
                              key={fps}
                              type="button"
                              onClick={() => setFpsOverride(fps)}
                              className={`rounded-lg px-2.5 py-1.5 text-xs font-bold tabular-nums border transition ${
                                fpsOverride === fps
                                  ? 'border-emerald-400 bg-emerald-500/20 text-emerald-200'
                                  : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500'
                              }`}
                            >
                              {fps}
                            </button>
                          ))}
                          <input
                            type="number"
                            min={15}
                            max={480}
                            value={fpsOverride}
                            onChange={(e) => setFpsOverride(Math.max(15, Number(e.target.value) || 60))}
                            className="w-16 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs font-bold text-white tabular-nums"
                          />
                        </div>
                        <p className="mt-1.5 text-[11px] text-slate-500">
                          Set actual capture FPS for accurate slow-motion speed calculations.
                        </p>
                      </div>

                      {/* Trim Handles */}
                      <div className="space-y-2.5">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                            Delivery Trim Window
                          </span>
                          <span className="text-xs font-bold text-emerald-300 tabular-nums">
                            {trimStart.toFixed(2)}s – {trimEnd.toFixed(2)}s
                          </span>
                        </div>
                        <div className="space-y-1">
                          <div className="flex items-center gap-2 text-[11px] text-slate-400">
                            <span className="w-10">Start</span>
                            <input
                              type="range"
                              min={0}
                              max={Math.max(0.1, videoMeta.durationSec - 0.1)}
                              step={0.05}
                              value={trimStart}
                              onChange={(e) => {
                                const val = Number(e.target.value);
                                setTrimStart(Math.min(val, trimEnd - 0.1));
                              }}
                              className="flex-1"
                            />
                          </div>
                          <div className="flex items-center gap-2 text-[11px] text-slate-400">
                            <span className="w-10">End</span>
                            <input
                              type="range"
                              min={0.1}
                              max={videoMeta.durationSec}
                              step={0.05}
                              value={trimEnd}
                              onChange={(e) => {
                                const val = Number(e.target.value);
                                setTrimEnd(Math.max(val, trimStart + 0.1));
                              }}
                              className="flex-1"
                            />
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={!videoMeta}
                    onClick={proceedWithUpload}
                    className="w-full rounded-xl bg-emerald-500 py-3.5 text-sm font-bold text-slate-950 shadow-lg shadow-emerald-900/40 hover:bg-emerald-400 transition disabled:opacity-50"
                  >
                    Continue to Step 2: Map Pitch &amp; Distance →
                  </button>
                </div>
              )}

              {uploadError && (
                <div className="flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  {uploadError}
                </div>
              )}
            </div>
          ) : (
            /* Live Camera Mode */
            <div className="space-y-4">
              <div className="relative overflow-hidden rounded-xl bg-black border border-slate-800 aspect-video flex items-center justify-center">
                <video
                  ref={cameraVideoRef}
                  playsInline
                  muted
                  className={`h-full w-full object-cover ${cameraActive ? 'block' : 'hidden'}`}
                />
                {!cameraActive && (
                  <div className="text-center p-6">
                    <Video className="mx-auto h-10 w-10 text-slate-500 mb-2" />
                    <p className="text-sm font-semibold text-slate-300">Rear Camera Preview</p>
                    <p className="text-xs text-slate-500 mt-1">
                      Requests 60fps+ environment camera with continuous focus where supported.
                    </p>
                  </div>
                )}

                {cameraActive && (
                  <>
                    {/* Live Pitch Alignment Overlay Hint */}
                    <svg className="pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none">
                      <polygon
                        points="24,90 76,90 61,44 39,44"
                        fill="rgba(16,185,129,0.08)"
                        stroke="rgba(16,185,129,0.7)"
                        strokeWidth="0.6"
                        strokeDasharray="2 1.5"
                      />
                    </svg>

                    {/* Tripod Stability Badge */}
                    <div
                      className={`absolute top-2.5 left-2.5 inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-bold backdrop-blur-md border ${
                        shakeWarning
                          ? 'bg-amber-500/20 border-amber-400/60 text-amber-200'
                          : 'bg-slate-950/70 border-emerald-500/50 text-emerald-300'
                      }`}
                    >
                      <span className={`h-2 w-2 rounded-full ${shakeWarning ? 'bg-amber-400 animate-pulse' : 'bg-emerald-400'}`} />
                      {shakeWarning ? 'Camera Shake Detected' : `Tripod Stable • ${actualCamFps} fps`}
                    </div>

                    {isRecording && (
                      <div className="absolute top-2.5 right-2.5 inline-flex items-center gap-1.5 rounded-full bg-rose-600/90 px-2.5 py-1 text-[11px] font-bold text-white tabular-nums">
                        <span className="h-2 w-2 rounded-full bg-white animate-pulse" />
                        REC {recordingSec.toFixed(1)}s
                      </div>
                    )}

                    {autoTrigger && autoStatus === 'watching' && !isRecording && (
                      <div className="absolute bottom-2.5 left-1/2 -translate-x-1/2 rounded-full bg-sky-500/20 border border-sky-400/60 px-3 py-1 text-[11px] font-bold text-sky-200 backdrop-blur-md">
                        Watching release zone for delivery...
                      </div>
                    )}
                  </>
                )}
              </div>

              {cameraError && (
                <div className="flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  {cameraError}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2.5">
                {!cameraActive ? (
                  <button
                    type="button"
                    onClick={startCamera}
                    className="flex-1 rounded-xl bg-emerald-500 py-3.5 text-sm font-bold text-slate-950 hover:bg-emerald-400 transition"
                  >
                    Enable Rear Camera (60fps)
                  </button>
                ) : (
                  <>
                    {!isRecording ? (
                      <button
                        type="button"
                        onClick={() => beginRecording(false)}
                        className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-rose-500 py-3.5 text-sm font-bold text-white hover:bg-rose-400 transition"
                      >
                        <span className="h-3 w-3 rounded-full bg-white" />
                        Record Delivery
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={stopRecording}
                        className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-amber-500 py-3.5 text-sm font-bold text-slate-950 hover:bg-amber-400 transition"
                      >
                        <Square className="h-4 w-4 fill-current" />
                        Stop &amp; Review ({recordingSec.toFixed(1)}s)
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setAutoTrigger((v) => !v)}
                      className={`rounded-xl border px-3.5 py-3.5 text-xs font-bold transition ${
                        autoTrigger
                          ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                          : 'border-slate-700 bg-slate-900 text-slate-300'
                      }`}
                    >
                      Auto-Trigger: {autoTrigger ? 'ON' : 'OFF'}
                    </button>

                    <button
                      type="button"
                      onClick={stopCamera}
                      className="rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-3.5 text-xs font-bold text-slate-300 hover:text-white"
                    >
                      Close
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
