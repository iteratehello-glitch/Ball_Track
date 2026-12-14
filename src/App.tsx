import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AppMode,
  BatsmanCorridor,
  CalibrationCorners,
  CalibrationProfile,
  ColorLockProfile,
  DeliveryRecord,
  DeliveryTelemetry,
  LBWVerdict,
  PitchConfig,
  SpeedUnit,
  TrackingPoint,
  VideoFrameSource,
  WorkflowStep,
} from './types/cricket';
import { DEFAULT_PITCH_CONFIG } from './core/units';
import { buildPitchHomography, createDefaultCalibrationCorners } from './core/homography';
import { reconstruct3DTrajectory } from './core/kalman';
import { computeDeliveryTelemetry } from './core/telemetry';
import { detectImpactFrameIndex, evaluateLBWVerdict } from './core/lbwEngine';
import { detectBatsmanPads } from './core/poseDetector';
import { generateDemoDeliverySource } from './core/demoGenerator';
import { stabilizeFrames } from './core/stabilizer';
import { runNeuralDetectionOverFrames, type FrameNeuralResult } from './core/neuralDetector';
import {
  clearSessionDeliveries,
  deleteCalibrationProfile,
  deleteSessionDelivery,
  loadCalibrationProfiles,
  loadSessionDeliveries,
  saveCalibrationProfile,
  saveSessionDelivery,
} from './core/storage';
import type { WorkerRequest, WorkerResponse } from './workers/tracking.worker';
import { Header } from './components/Header';
import { Step1Input } from './components/Step1Input';
import { Step2Calibrate } from './components/Step2Calibrate';
import { Step3Track } from './components/Step3Track';
import { Step4Replay } from './components/Step4Replay';
import { SessionModal } from './components/SessionModal';

export function App() {
  const [step, setStep] = useState<WorkflowStep>(1);
  const [mode, setMode] = useState<AppMode>('no-batsman');
  const [speedUnit, setSpeedUnit] = useState<SpeedUnit>('kmh');

  // Pitch & Calibration state
  const [pitchConfig, setPitchConfig] = useState<PitchConfig>(DEFAULT_PITCH_CONFIG);
  const [corners, setCorners] = useState<CalibrationCorners>(createDefaultCalibrationCorners);
  const [profiles, setProfiles] = useState<CalibrationProfile[]>(() => loadCalibrationProfiles());

  // Video & Frames state
  const [source, setSource] = useState<VideoFrameSource | null>(null);
  const [frames, setFrames] = useState<HTMLCanvasElement[]>([]);
  const [previewCanvas, setPreviewCanvas] = useState<HTMLCanvasElement | null>(null);
  const [trimRange, setTrimRange] = useState<{ start: number; end: number }>({ start: 0, end: 0 });

  // Tracking & DRS state
  const [stabilizationEnabled, setStabilizationEnabled] = useState(true);
  const [neuralEnabled, setNeuralEnabled] = useState(true);
  const [neuralSummary, setNeuralSummary] = useState<{
    available: boolean;
    ballHits: number;
    personCount: number;
  } | null>(null);
  const cachedNeuralRef = useRef<{ sourceId: string; perFrame: FrameNeuralResult[] } | null>(null);
  const [stabilizationSummary, setStabilizationSummary] = useState<{
    applied: boolean;
    maxJitterPx: number;
  } | null>(null);
  const [isGeneratingDemo, setIsGeneratingDemo] = useState(false);
  const [isTracking, setIsTracking] = useState(false);
  const [trackingProgress, setTrackingProgress] = useState(0);
  const [trackingError, setTrackingError] = useState<string | null>(null);
  const [trackPoints, setTrackPoints] = useState<TrackingPoint[]>([]);
  const [frameCandidates, setFrameCandidates] = useState<
    Array<{ frameIndex: number; candidates: Array<{ x: number; y: number; score: number }> }>
  >([]);
  const [telemetry, setTelemetry] = useState<DeliveryTelemetry | null>(null);
  const [lbwVerdict, setLbwVerdict] = useState<LBWVerdict | null>(null);
  const [batsmanCorridor, setBatsmanCorridor] = useState<BatsmanCorridor | null>(null);
  const [colorLock, setColorLock] = useState<ColorLockProfile | null>(null);
  const [explicitImpactFrame, setExplicitImpactFrame] = useState<number | null>(null);
  const [releaseAnchor, setReleaseAnchor] = useState<{ frameIndex: number; x2d: number; y2d: number } | null>(null);
  const [bounceAnchor, setBounceAnchor] = useState<{ frameIndex: number; x2d: number; y2d: number } | null>(null);
  const [shotOffered, setShotOffered] = useState(true);
  const [batInvolved, setBatInvolved] = useState(false);

  // Session History
  const [deliveries, setDeliveries] = useState<DeliveryRecord[]>(() => loadSessionDeliveries());
  const [sessionModalOpen, setSessionModalOpen] = useState(false);
  const [deliverySaved, setDeliverySaved] = useState(false);

  const workerRef = useRef<Worker | null>(null);

  // Create dedicated Web Worker for CV processing (with graceful fallback if restricted)
  useEffect(() => {
    try {
      const worker = new Worker(new URL('./workers/tracking.worker.ts', import.meta.url), {
        type: 'module',
      });
      workerRef.current = worker;
      return () => {
        worker.terminate();
        workerRef.current = null;
      };
    } catch {
      setTrackingError('Web Worker could not be initialized in this browser context.');
      return undefined;
    }
  }, []);

  /**
   * Recompute 3D physics trajectory, telemetry, and LBW verdict instantly
   * whenever pitchConfig, mode, shotOffered, batInvolved, impact frame, or manual points change.
   */
  const recomputePhysics = useCallback(
    (
      rawPts: Array<{
        frameIndex: number;
        timestampSec: number;
        x2d: number;
        y2d: number;
        radiusPx?: number;
        confidence?: number;
        isManual?: boolean;
        isInterpolated?: boolean;
      }>,
      activePitch: PitchConfig,
      activeCorners: CalibrationCorners,
      activeMode: AppMode,
      activeImpactFrame: number | null,
      activeShotOffered: boolean,
      activeBatInvolved: boolean
    ) => {
      if (rawPts.length < 2) {
        setTrackPoints([]);
        setTelemetry(null);
        setLbwVerdict(null);
        return;
      }

      const homography = buildPitchHomography(activeCorners, activePitch);
      const initial = reconstruct3DTrajectory(rawPts, homography, null);
      const impactIdx =
        activeMode === 'batsman'
          ? activeImpactFrame ??
            detectImpactFrameIndex(initial, activePitch, {
              corners: activeCorners,
              batsmanCorridor,
            })
          : null;

      const finalTrack = reconstruct3DTrajectory(
        rawPts,
        homography,
        impactIdx,
        bounceAnchor?.frameIndex ?? null
      );
      const tel = computeDeliveryTelemetry(finalTrack, activePitch, homography);
      const verdict =
        activeMode === 'batsman'
          ? evaluateLBWVerdict(tel, activePitch, {
              shotOffered: activeShotOffered,
              batInvolved: activeBatInvolved,
            })
          : null;

      setTrackPoints(finalTrack);
      setTelemetry(tel);
      setLbwVerdict(verdict);
      setDeliverySaved(false);
    },
    []
  );

  // Recalculate dynamically whenever pitch distance / mode / DRS toggles change
  useEffect(() => {
    if (trackPoints.length < 2) return;
    recomputePhysics(
      trackPoints,
      pitchConfig,
      corners,
      mode,
      explicitImpactFrame,
      shotOffered,
      batInvolved
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pitchConfig.lengthMeters, pitchConfig.stumpHeightMeters, pitchConfig.stumpWidthMeters, pitchConfig.viewMode, pitchConfig.visibleFraction, mode, shotOffered, batInvolved, explicitImpactFrame]);

  /**
   * Extract downscaled frames from an uploaded HTMLVideoElement URL
   * while keeping memory footprint strictly bounded for mobile Safari/Chrome.
   */
  const extractFramesFromVideoUrl = async (
    url: string,
    startSec: number,
    endSec: number,
    fps: number,
    onProgress: (frac: number) => void
  ): Promise<HTMLCanvasElement[]> => {
    const video = document.createElement('video');
    video.src = url;
    video.muted = true;
    video.playsInline = true;
    video.crossOrigin = 'anonymous';

    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error('Failed to decode video file.'));
    });

    const maxW = 640;
    const scale = video.videoWidth > maxW ? maxW / video.videoWidth : 1;
    const w = Math.max(320, Math.round((video.videoWidth || 640) * scale));
    const h = Math.max(180, Math.round((video.videoHeight || 360) * scale));

    const clipDur = Math.max(0.2, endSec - startSec);
    const targetFps = Math.min(60, Math.max(15, fps));
    const total = Math.max(8, Math.min(120, Math.round(clipDur * targetFps)));
    const extracted: HTMLCanvasElement[] = [];

    for (let i = 0; i < total; i++) {
      const t = startSec + (i / Math.max(1, total - 1)) * clipDur;
      const targetTime = Math.min(Math.max(0, (video.duration || t) - 0.01), t);
      if (Math.abs(video.currentTime - targetTime) > 0.004) {
        video.currentTime = targetTime;
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            video.removeEventListener('seeked', finish);
            resolve();
          };
          video.addEventListener('seeked', finish);
          window.setTimeout(finish, 600);
        });
      }

      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      if (ctx) ctx.drawImage(video, 0, 0, w, h);
      extracted.push(c);
      onProgress((i + 1) / total);
    }

    // Release temporary video element memory immediately
    video.src = '';
    video.load();
    return extracted;
  };

  /**
   * Run actual Web Worker CV pipeline over a sequence of frames.
   */
  const runWorkerTracking = useCallback(
    async (
      activeFrames: HTMLCanvasElement[],
      activeSource: VideoFrameSource,
      activeMode: AppMode,
      activePitch: PitchConfig,
      activeCorners: CalibrationCorners,
      suggestedImpactFrame: number | null = null,
      seedPoint: { frameIndex: number; x2d: number; y2d: number } | null = null,
      overrideColorLock?: ColorLockProfile | null,
      extraAnchors?: Array<{ frameIndex: number; x2d: number; y2d: number }>,
      explicitBounceFrameIndex?: number | null
    ) => {
      const worker = workerRef.current;
      if (!worker || activeFrames.length === 0) return;

      setIsTracking(true);
      setTrackingError(null);
      setTrackingProgress(0.05);
      setDeliverySaved(false);
      setExplicitImpactFrame(suggestedImpactFrame);

      // Run optional Batsman pad/leg corridor detection strictly in Batsman Mode
      // and build full body suppression box (pads up to helmet) so bat swings & shirt edges lose to real balls
      let batsmanBody: { xMin: number; xMax: number; yMin: number; yMax: number } | null = null;
      if (activeMode === 'batsman') {
        const midFrame = activeFrames[Math.floor(activeFrames.length * 0.5)] || activeFrames[0];
        try {
          const corridor = await Promise.race([
            detectBatsmanPads(midFrame, activeCorners, true),
            new Promise<BatsmanCorridor | null>((res) => setTimeout(() => res(null), 1200)),
          ]);
          if (corridor) {
            setBatsmanCorridor(corridor);
            const legH = Math.max(0.08, corridor.yMax - corridor.yMin);
            batsmanBody = {
              xMin: corridor.xMin,
              xMax: corridor.xMax,
              yMin: Math.max(0.05, corridor.yMin - legH * 1.45),
              yMax: corridor.yMax,
            };
          }
        } catch {
          setBatsmanCorridor(null);
        }
      } else {
        setBatsmanCorridor(null);
      }

      // Run Neural Vision CNN (SAHI zoomed sports-ball + automatic person exclusion masks)
      // when enabled and not already cached for this clip!
      let neuralPerFrame: FrameNeuralResult[] | undefined;
      if (neuralEnabled && !activeSource.isDemo) {
        if (cachedNeuralRef.current && cachedNeuralRef.current.sourceId === activeSource.id) {
          neuralPerFrame = cachedNeuralRef.current.perFrame;
        } else {
          setTrackingProgress(0.35);
          const nRes = await runNeuralDetectionOverFrames(
            activeFrames,
            activeCorners,
            overrideColorLock !== undefined ? overrideColorLock : colorLock,
            (frac) => setTrackingProgress(0.35 + frac * 0.35)
          );
          if (nRes.available) {
            neuralPerFrame = nRes.perFrame;
            cachedNeuralRef.current = { sourceId: activeSource.id, perFrame: nRes.perFrame };
            setNeuralSummary({
              available: true,
              ballHits: nRes.totalBallsFound,
              personCount: Math.round(nRes.totalPersonsFound / Math.max(1, nRes.perFrame.length)),
            });
          } else {
            setNeuralSummary({ available: false, ballHits: 0, personCount: 0 });
          }
        }
      } else if (activeSource.isDemo) {
        setNeuralSummary(null);
      }

      const w = activeFrames[0].width;
      const h = activeFrames[0].height;

      const initMsg: WorkerRequest = {
        type: 'INIT_SESSION',
        width: w,
        height: h,
        fps: activeSource.fps,
        pitchConfig: activePitch,
        corners: activeCorners,
        colorLock: overrideColorLock !== undefined ? overrideColorLock : colorLock,
        mode: activeMode,
        shotOffered,
        batInvolved,
        batsmanBody,
        neuralPerFrame,
      };
      worker.postMessage(initMsg);

      // Feed frames sequentially with transferable ArrayBuffers for zero-copy speed
      await new Promise<void>((resolve, reject) => {
        let processedCount = 0;

        const handleMessage = (ev: MessageEvent<WorkerResponse>) => {
          const msg = ev.data;
          if (msg.type === 'FRAME_DONE') {
            processedCount++;
            setTrackingProgress(0.1 + 0.8 * (processedCount / activeFrames.length));
            if (processedCount === activeFrames.length) {
              worker.postMessage({
                type: 'FINALIZE',
                explicitImpactFrameIndex: suggestedImpactFrame,
                explicitBounceFrameIndex: explicitBounceFrameIndex ?? bounceAnchor?.frameIndex ?? null,
                seedPoint,
                anchors: extraAnchors,
              } satisfies WorkerRequest);
            }
          } else if (msg.type === 'TRACK_COMPLETE') {
            worker.removeEventListener('message', handleMessage);
            setTrackPoints(msg.points);
            setFrameCandidates(msg.frameCandidates ?? []);
            setTelemetry(msg.telemetry);
            setLbwVerdict(msg.lbwVerdict);
            if (msg.impactFrameIndex != null) setExplicitImpactFrame(msg.impactFrameIndex);
            setTrackingProgress(1);
            resolve();
          } else if (msg.type === 'ERROR') {
            worker.removeEventListener('message', handleMessage);
            reject(new Error(msg.message));
          }
        };

        worker.addEventListener('message', handleMessage);

        // Extract RGBA buffers frame by frame and release immediately
        const feedAll = async () => {
          const scratch = document.createElement('canvas');
          scratch.width = w;
          scratch.height = h;
          const sCtx = scratch.getContext('2d', { willReadFrequently: true });
          if (!sCtx) {
            reject(new Error('2D canvas context unavailable'));
            return;
          }

          for (let i = 0; i < activeFrames.length; i++) {
            sCtx.clearRect(0, 0, w, h);
            sCtx.drawImage(activeFrames[i], 0, 0, w, h);
            const imgData = sCtx.getImageData(0, 0, w, h);
            const buf = imgData.data.buffer;
            worker.postMessage(
              {
                type: 'PROCESS_FRAME',
                frameIndex: i,
                timestampSec: i / Math.max(15, activeSource.fps),
                width: w,
                height: h,
                buffer: buf,
              } satisfies WorkerRequest,
              [buf]
            );
            // Yield every 6 frames to keep mobile UI locked at 60fps
            if (i % 6 === 0) {
              await new Promise((r) => setTimeout(r, 0));
            }
          }
        };

        feedAll().catch(reject);
      }).catch((err) => {
        setTrackingError(err instanceof Error ? err.message : 'Tracking failed');
      });

      setIsTracking(false);
    },
    [colorLock, shotOffered, batInvolved, bounceAnchor, neuralEnabled]
  );

  const handleSourceReady = (
    newSource: VideoFrameSource,
    _fpsOverride: number,
    trimStartSec: number,
    trimEndSec: number,
    preview: HTMLCanvasElement | null
  ) => {
    setSource(newSource);
    setTrimRange({ start: trimStartSec, end: trimEndSec });
    setPreviewCanvas(preview);
    setFrames(newSource.frames ?? []);
    setStabilizationSummary(null);
    setNeuralSummary(null);
    cachedNeuralRef.current = null;
    setTrackPoints([]);
    setFrameCandidates([]);
    setReleaseAnchor(null);
    setBounceAnchor(null);
    setTelemetry(null);
    setLbwVerdict(null);
    setDeliverySaved(false);
    setStep(2);
  };

  const handleLaunchDemo = async (type: 'lbw' | 'no-batsman') => {
    setIsGeneratingDemo(true);
    setTrackingError(null);
    const targetMode: AppMode = type === 'lbw' ? 'batsman' : 'no-batsman';
    setMode(targetMode);
    setShotOffered(true);
    setBatInvolved(false);

    try {
      const demo = generateDemoDeliverySource({
        type,
        pitchConfig,
        corners,
        width: 640,
        height: 360,
        fps: 60,
      });

      setSource(demo.source);
      setFrames(demo.source.frames ?? []);
      setStabilizationSummary(null);
      setPreviewCanvas(demo.source.frames?.[Math.floor((demo.source.frames?.length ?? 1) * 0.45)] ?? null);
      setTrimRange({ start: 0, end: demo.source.durationSec });

      // Run the REAL Web Worker CV tracking pipeline on the synthetic video frames!
      await runWorkerTracking(
        demo.source.frames ?? [],
        demo.source,
        targetMode,
        pitchConfig,
        corners,
        demo.suggestedImpactFrame
      );
      setStep(3);
    } catch (err) {
      setTrackingError(err instanceof Error ? err.message : 'Demo generation failed');
    } finally {
      setIsGeneratingDemo(false);
    }
  };

  const handleRunTrackingFromStep2 = async () => {
    if (!source) return;
    setTrackingError(null);
    let activeFrames = frames;
    if (activeFrames.length === 0 && source.objectUrl) {
      setIsTracking(true);
      setTrackingProgress(0.02);
      try {
        activeFrames = await extractFramesFromVideoUrl(
          source.objectUrl,
          trimRange.start,
          trimRange.end,
          source.fps,
          (f) => setTrackingProgress(f * 0.25)
        );

        // Apply real frame stabilization for handheld human-shot videos
        if (stabilizationEnabled && activeFrames.length >= 3) {
          const stab = stabilizeFrames(activeFrames, (f) => setTrackingProgress(0.25 + f * 0.2));
          activeFrames = stab.frames;
          setStabilizationSummary({
            applied: stab.appliedStabilization,
            maxJitterPx: stab.maxJitterPx,
          });
        } else {
          setStabilizationSummary(null);
        }

        setFrames(activeFrames);
      } catch (err) {
        setTrackingError(err instanceof Error ? err.message : 'Could not extract frames');
        setIsTracking(false);
        return;
      }
    }
    await runWorkerTracking(activeFrames, source, mode, pitchConfig, corners, null);
    setStep(3);
  };

  const handlePinManualPoint = (frameIndex: number, x2d: number, y2d: number) => {
    const fps = source?.fps || 60;
    const timestampSec = frameIndex / Math.max(15, fps);
    const existing = trackPoints.filter((p) => p.frameIndex !== frameIndex);
    const updated = [
      ...existing,
      {
        frameIndex,
        timestampSec,
        x2d,
        y2d,
        isManual: true,
        isInterpolated: false,
        confidence: 1,
        radiusPx: 7,
      },
    ].sort((a, b) => a.frameIndex - b.frameIndex);

    recomputePhysics(updated, pitchConfig, corners, mode, explicitImpactFrame, shotOffered, batInvolved);
  };

  const handleDeletePoint = (frameIndex: number) => {
    const updated = trackPoints.filter((p) => p.frameIndex !== frameIndex);
    recomputePhysics(updated, pitchConfig, corners, mode, explicitImpactFrame, shotOffered, batInvolved);
  };

  /**
   * User tapped the actual ball, release point, or bounce point:
   * Lock onto its sampled color profile and re-run Viterbi tracking anchored
   * directly through all marked points (Release + Bounce + Ball).
   */
  const handleSeedAndRetrack = async (
    frameIndex: number,
    x2d: number,
    y2d: number,
    sampledColor: ColorLockProfile | null,
    anchorKind: 'ball' | 'release' | 'bounce' = 'ball'
  ) => {
    if (!source || frames.length === 0) return;
    if (sampledColor) {
      setColorLock(sampledColor);
    }

    let nextRelease = releaseAnchor;
    let nextBounce = bounceAnchor;
    if (anchorKind === 'release') {
      nextRelease = { frameIndex, x2d, y2d };
      setReleaseAnchor(nextRelease);
    } else if (anchorKind === 'bounce') {
      nextBounce = { frameIndex, x2d, y2d };
      setBounceAnchor(nextBounce);
    }

    const anchors: Array<{ frameIndex: number; x2d: number; y2d: number }> = [];
    if (nextRelease) anchors.push(nextRelease);
    if (nextBounce) anchors.push(nextBounce);

    await runWorkerTracking(
      frames,
      source,
      mode,
      pitchConfig,
      corners,
      null,
      anchorKind === 'ball' ? { frameIndex, x2d, y2d } : null,
      sampledColor ?? colorLock,
      anchors,
      nextBounce?.frameIndex ?? null
    );
  };

  const handleClearAnchors = async () => {
    setReleaseAnchor(null);
    setBounceAnchor(null);
    if (source && frames.length > 0) {
      await runWorkerTracking(frames, source, mode, pitchConfig, corners, null, null, colorLock, [], null);
    }
  };

  const handleSaveDelivery = () => {
    if (!telemetry) return;
    const record: DeliveryRecord = {
      id: `del-${Date.now()}`,
      createdAt: Date.now(),
      label: source?.label || `Delivery #${deliveries.length + 1}`,
      mode,
      pitchConfig: { ...pitchConfig },
      telemetry,
      lbwVerdict,
      trackPoints,
    };
    const next = saveSessionDelivery(record);
    setDeliveries(next);
    setDeliverySaved(true);
  };

  const handleLoadDelivery = (record: DeliveryRecord) => {
    setMode(record.mode);
    setPitchConfig(record.pitchConfig);
    setTrackPoints(record.trackPoints);
    setTelemetry(record.telemetry);
    setLbwVerdict(record.lbwVerdict);
    setDeliverySaved(true);
    setStep(4);
  };

  return (
    <div className="min-h-dvh bg-[#070b12] text-slate-100 flex flex-col">
      <Header
        step={step}
        onStepChange={setStep}
        mode={mode}
        onModeChange={setMode}
        canProceedToCalibrate={Boolean(source || previewCanvas)}
        canProceedToTrack={frames.length > 0 || trackPoints.length > 0}
        canProceedToReplay={Boolean(telemetry && trackPoints.length >= 2)}
        sessionCount={deliveries.length}
        onOpenSessions={() => setSessionModalOpen(true)}
      />

      <main className="mx-auto w-full max-w-6xl flex-1 px-3 sm:px-5 py-4 pb-safe space-y-4">
        {trackingError && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs sm:text-sm text-rose-200">
            {trackingError}
          </div>
        )}

        {step === 1 && (
          <Step1Input
            mode={mode}
            onModeChange={setMode}
            pitchConfig={pitchConfig}
            onPitchConfigChange={setPitchConfig}
            stabilizationEnabled={stabilizationEnabled}
            onStabilizationChange={setStabilizationEnabled}
            neuralEnabled={neuralEnabled}
            onNeuralChange={setNeuralEnabled}
            onSourceReady={handleSourceReady}
            onLaunchDemo={handleLaunchDemo}
            isGeneratingDemo={isGeneratingDemo}
          />
        )}

        {step === 2 && (
          <Step2Calibrate
            pitchConfig={pitchConfig}
            onPitchConfigChange={setPitchConfig}
            corners={corners}
            onCornersChange={setCorners}
            previewCanvas={previewCanvas}
            profiles={profiles}
            onSaveProfile={(name) => {
              const next = saveCalibrationProfile({
                id: `prof-${Date.now()}`,
                name,
                createdAt: Date.now(),
                pitchConfig: { ...pitchConfig },
                corners: { ...corners },
              });
              setProfiles(next);
            }}
            onLoadProfile={(prof) => {
              setPitchConfig(prof.pitchConfig);
              setCorners(prof.corners);
            }}
            onDeleteProfile={(id) => setProfiles(deleteCalibrationProfile(id))}
            onRunTracking={handleRunTrackingFromStep2}
            isTracking={isTracking}
            trackingProgress={trackingProgress}
          />
        )}

        {step === 3 && source && (
          <Step3Track
            source={source}
            frames={frames}
            mode={mode}
            pitchConfig={pitchConfig}
            corners={corners}
            trackPoints={trackPoints}
            frameCandidates={frameCandidates}
            telemetry={telemetry}
            lbwVerdict={lbwVerdict}
            batsmanCorridor={batsmanCorridor}
            colorLock={colorLock}
            shotOffered={shotOffered}
            batInvolved={batInvolved}
            speedUnit={speedUnit}
            stabilizationSummary={stabilizationSummary}
            neuralSummary={neuralSummary}
            onSpeedUnitChange={setSpeedUnit}
            onColorLockChange={setColorLock}
            onShotOfferedChange={setShotOffered}
            onBatInvolvedChange={setBatInvolved}
            onSetImpactFrame={setExplicitImpactFrame}
            onPinManualPoint={handlePinManualPoint}
            onDeletePoint={handleDeletePoint}
            onSeedAndRetrack={handleSeedAndRetrack}
            releaseAnchor={releaseAnchor}
            bounceAnchor={bounceAnchor}
            onClearAnchors={handleClearAnchors}
            isRetracking={isTracking}
            onOpen3DReplay={() => setStep(4)}
            onEditPitchSize={() => setStep(2)}
          />
        )}

        {step === 4 && telemetry && (
          <Step4Replay
            mode={mode}
            pitchConfig={pitchConfig}
            trackPoints={trackPoints}
            telemetry={telemetry}
            lbwVerdict={lbwVerdict}
            speedUnit={speedUnit}
            onSaveDelivery={handleSaveDelivery}
            deliverySaved={deliverySaved}
          />
        )}
      </main>

      <SessionModal
        open={sessionModalOpen}
        onClose={() => setSessionModalOpen(false)}
        deliveries={deliveries}
        speedUnit={speedUnit}
        onDelete={(id) => setDeliveries(deleteSessionDelivery(id))}
        onClearAll={() => {
          clearSessionDeliveries();
          setDeliveries([]);
        }}
        onLoadDelivery={handleLoadDelivery}
      />
    </div>
  );
}

export default App;
