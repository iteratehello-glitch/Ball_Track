import { useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Crosshair,
  Layers,
  Palette,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Target,
  Trash2,
} from 'lucide-react';
import type {
  AppMode,
  BatsmanCorridor,
  CalibrationCorners,
  ColorLockProfile,
  DeliveryTelemetry,
  LBWVerdict,
  PitchConfig,
  SpeedUnit,
  TrackingPoint,
  VideoFrameSource,
} from '../types/cricket';
import { formatDistance, formatSpeed } from '../core/units';
import { sampleColorAtPoint } from '../core/ballDetector';

interface Step3TrackProps {
  source: VideoFrameSource;
  frames: HTMLCanvasElement[];
  mode: AppMode;
  pitchConfig: PitchConfig;
  corners: CalibrationCorners;
  trackPoints: TrackingPoint[];
  frameCandidates?: Array<{
    frameIndex: number;
    candidates: Array<{ x: number; y: number; score: number }>;
  }>;
  telemetry: DeliveryTelemetry | null;
  lbwVerdict: LBWVerdict | null;
  batsmanCorridor: BatsmanCorridor | null;
  colorLock: ColorLockProfile | null;
  shotOffered: boolean;
  batInvolved: boolean;
  speedUnit: SpeedUnit;
  stabilizationSummary: { applied: boolean; maxJitterPx: number } | null;
  neuralSummary?: { available: boolean; ballHits: number; personCount: number } | null;
  onSpeedUnitChange: (unit: SpeedUnit) => void;
  onColorLockChange: (lock: ColorLockProfile | null) => void;
  onShotOfferedChange: (val: boolean) => void;
  onBatInvolvedChange: (val: boolean) => void;
  onSetImpactFrame: (frameIndex: number) => void;
  onPinManualPoint: (frameIndex: number, x2d: number, y2d: number) => void;
  onDeletePoint: (frameIndex: number) => void;
  onSeedAndRetrack: (
    frameIndex: number,
    x2d: number,
    y2d: number,
    colorProfile: ColorLockProfile | null,
    anchorKind?: 'ball' | 'release' | 'bounce'
  ) => void;
  releaseAnchor: { frameIndex: number; x2d: number; y2d: number } | null;
  bounceAnchor: { frameIndex: number; x2d: number; y2d: number } | null;
  onClearAnchors: () => void;
  isRetracking: boolean;
  onOpen3DReplay: () => void;
  onEditPitchSize: () => void;
}

const SPEED_OPTIONS = [0.1, 0.25, 0.5, 1];

export function Step3Track({
  source,
  frames,
  mode,
  pitchConfig,
  corners,
  trackPoints,
  frameCandidates = [],
  telemetry,
  lbwVerdict,
  batsmanCorridor,
  colorLock,
  shotOffered,
  batInvolved,
  speedUnit,
  stabilizationSummary,
  neuralSummary,
  onSpeedUnitChange,
  onColorLockChange,
  onShotOfferedChange,
  onBatInvolvedChange,
  onSetImpactFrame,
  onPinManualPoint,
  onDeletePoint,
  onSeedAndRetrack,
  releaseAnchor,
  bounceAnchor,
  onClearAnchors,
  isRetracking,
  onOpen3DReplay,
  onEditPitchSize,
}: Step3TrackProps) {
  const [frameIdx, setFrameIdx] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState(0.25);
  const [toolMode, setToolMode] = useState<
    'inspect' | 'pin-ball' | 'color-lock' | 'seed-retrack' | 'mark-release' | 'mark-bounce'
  >('inspect');
  const [showPitchOverlay, setShowPitchOverlay] = useState(true);
  const [showCandidates, setShowCandidates] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);
  const staticOverlayRef = useRef<HTMLCanvasElement | null>(null);
  const frameIdxRef = useRef(0);
  const sliderInputRef = useRef<HTMLInputElement | null>(null);
  const frameLabelRef = useRef<HTMLSpanElement | null>(null);

  const totalFrames = Math.max(1, frames.length);
  const currentPoint = trackPoints.find((p) => p.frameIndex === frameIdx) ?? null;

  useEffect(() => {
    frameIdxRef.current = frameIdx;
  }, [frameIdx]);

  // Keep frameIdx inside valid bounds
  useEffect(() => {
    if (frameIdx >= totalFrames) {
      setFrameIdx(Math.max(0, totalFrames - 1));
    }
  }, [totalFrames, frameIdx]);

  // Pre-render the static overlay layer (pitch trapezoid, trajectory ribbon, bounce/impact/release rings)
  // ONLY when calibration or tracking data changes — NOT on every playback frame!
  useEffect(() => {
    const w = frames[0]?.width || source.width || 640;
    const h = frames[0]?.height || source.height || 360;
    const sc = staticOverlayRef.current ?? document.createElement('canvas');
    staticOverlayRef.current = sc;
    sc.width = w;
    sc.height = h;
    const oCtx = sc.getContext('2d');
    if (!oCtx) return;

    oCtx.clearRect(0, 0, w, h);

    if (showPitchOverlay) {
      oCtx.save();
      const bl = { x: corners.bowlerLeft.x * w, y: corners.bowlerLeft.y * h };
      const br = { x: corners.bowlerRight.x * w, y: corners.bowlerRight.y * h };
      const sr = { x: corners.strikerRight.x * w, y: corners.strikerRight.y * h };
      const sl = { x: corners.strikerLeft.x * w, y: corners.strikerLeft.y * h };

      oCtx.fillStyle = 'rgba(210, 180, 130, 0.14)';
      oCtx.strokeStyle = 'rgba(248, 250, 252, 0.65)';
      oCtx.lineWidth = 1.6;
      oCtx.beginPath();
      oCtx.moveTo(bl.x, bl.y);
      oCtx.lineTo(br.x, br.y);
      oCtx.lineTo(sr.x, sr.y);
      oCtx.lineTo(sl.x, sl.y);
      oCtx.closePath();
      oCtx.fill();
      oCtx.stroke();

      const sb = { x: corners.stumpBase.x * w, y: corners.stumpBase.y * h };
      const st = { x: corners.stumpTop.x * w, y: corners.stumpTop.y * h };
      oCtx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
      oCtx.lineWidth = 2.2;
      oCtx.beginPath();
      oCtx.moveTo(sb.x, sb.y);
      oCtx.lineTo(st.x, st.y);
      oCtx.stroke();

      oCtx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
      oCtx.lineWidth = 2;
      oCtx.beginPath();
      oCtx.moveTo(sl.x, sl.y);
      oCtx.lineTo(sr.x, sr.y);
      oCtx.moveTo(bl.x, bl.y);
      oCtx.lineTo(br.x, br.y);
      oCtx.stroke();

      oCtx.fillStyle = 'rgba(248, 250, 252, 0.9)';
      oCtx.font = 'bold 10px sans-serif';
      oCtx.textAlign = 'center';
      const isHalf = pitchConfig.viewMode === 'half';
      const pitchOverlayLabel = isHalf
        ? `HALF PITCH • ${formatDistance(pitchConfig.lengthMeters * (pitchConfig.visibleFraction ?? 0.55), pitchConfig.unit, 1)} / ${formatDistance(pitchConfig.lengthMeters, pitchConfig.unit)}`
        : `PITCH ${formatDistance(pitchConfig.lengthMeters, pitchConfig.unit)}`;
      oCtx.fillText(
        pitchOverlayLabel,
        (bl.x + br.x) * 0.5,
        Math.min(h - 6, (bl.y + br.y) * 0.5 - 6)
      );
      oCtx.restore();
    }

    if (mode === 'batsman' && batsmanCorridor) {
      oCtx.save();
      oCtx.strokeStyle = 'rgba(56, 189, 248, 0.72)';
      oCtx.fillStyle = 'rgba(56, 189, 248, 0.08)';
      oCtx.lineWidth = 1.5;
      oCtx.setLineDash([5, 4]);
      const bx = batsmanCorridor.xMin * w;
      const by = batsmanCorridor.yMin * h;
      const bw = (batsmanCorridor.xMax - batsmanCorridor.xMin) * w;
      const bh = (batsmanCorridor.yMax - batsmanCorridor.yMin) * h;
      oCtx.fillRect(bx, by, bw, bh);
      oCtx.strokeRect(bx, by, bw, bh);
      oCtx.setLineDash([]);
      oCtx.fillStyle = 'rgba(56, 189, 248, 0.9)';
      oCtx.font = 'bold 10px sans-serif';
      oCtx.fillText(`PADS (${batsmanCorridor.source})`, bx, Math.max(12, by - 4));
      oCtx.restore();
    }

    if (trackPoints.length >= 2) {
      oCtx.save();
      oCtx.lineCap = 'round';
      oCtx.lineJoin = 'round';
      oCtx.strokeStyle = 'rgba(16, 185, 129, 0.35)';
      oCtx.lineWidth = 7;
      oCtx.beginPath();
      trackPoints.forEach((p, idx) => {
        if (idx === 0) oCtx.moveTo(p.x2d * w, p.y2d * h);
        else oCtx.lineTo(p.x2d * w, p.y2d * h);
      });
      oCtx.stroke();

      oCtx.strokeStyle = '#34d399';
      oCtx.lineWidth = 2.6;
      oCtx.beginPath();
      trackPoints.forEach((p, idx) => {
        if (idx === 0) oCtx.moveTo(p.x2d * w, p.y2d * h);
        else oCtx.lineTo(p.x2d * w, p.y2d * h);
      });
      oCtx.stroke();
      oCtx.restore();

      if (telemetry && telemetry.projectedPath2d.length >= 2) {
        oCtx.save();
        oCtx.strokeStyle =
          (mode === 'batsman' ? lbwVerdict?.wickets : telemetry.hitsStumpsNoBat) === 'Hitting'
            ? '#f43f5e'
            : (mode === 'batsman' ? lbwVerdict?.wickets : telemetry.hitsStumpsNoBat) === "Umpire's Call"
            ? '#f59e0b'
            : '#38bdf8';
        oCtx.lineWidth = 2.5;
        oCtx.setLineDash([6, 5]);
        oCtx.beginPath();
        telemetry.projectedPath2d.forEach((p, idx) => {
          if (idx === 0) oCtx.moveTo(p.x * w, p.y * h);
          else oCtx.lineTo(p.x * w, p.y * h);
        });
        oCtx.stroke();
        oCtx.restore();
      }

      const releasePt = trackPoints.find((p) => p.phase === 'release') ?? trackPoints[0];
      if (releasePt) {
        oCtx.save();
        oCtx.strokeStyle = '#38bdf8';
        oCtx.fillStyle = 'rgba(56, 189, 248, 0.25)';
        oCtx.lineWidth = 2;
        oCtx.beginPath();
        oCtx.arc(releasePt.x2d * w, releasePt.y2d * h, 8, 0, Math.PI * 2);
        oCtx.fill();
        oCtx.stroke();
        oCtx.fillStyle = '#bae6fd';
        oCtx.font = 'bold 10px sans-serif';
        oCtx.fillText('RELEASE', releasePt.x2d * w + 11, releasePt.y2d * h - 4);
        oCtx.restore();
      }

      const bouncePt = trackPoints.find((p) => p.phase === 'bounce');
      if (bouncePt) {
        oCtx.save();
        oCtx.strokeStyle = '#fbbf24';
        oCtx.lineWidth = 2.2;
        oCtx.beginPath();
        oCtx.ellipse(bouncePt.x2d * w, bouncePt.y2d * h, 14, 6, 0, 0, Math.PI * 2);
        oCtx.stroke();
        oCtx.fillStyle = '#fde68a';
        oCtx.font = 'bold 10px sans-serif';
        oCtx.fillText('BOUNCE', bouncePt.x2d * w + 16, bouncePt.y2d * h + 3);
        oCtx.restore();
      }

      const impactPt = trackPoints.find((p) => p.phase === 'impact');
      if (mode === 'batsman' && impactPt) {
        oCtx.save();
        oCtx.strokeStyle = '#f43f5e';
        oCtx.fillStyle = 'rgba(244,63,94,0.28)';
        oCtx.lineWidth = 2.2;
        oCtx.beginPath();
        oCtx.arc(impactPt.x2d * w, impactPt.y2d * h, 11, 0, Math.PI * 2);
        oCtx.fill();
        oCtx.stroke();
        oCtx.fillStyle = '#fecdd3';
        oCtx.font = 'bold 10px sans-serif';
        oCtx.fillText('IMPACT', impactPt.x2d * w + 14, impactPt.y2d * h - 4);
        oCtx.restore();
      }

      trackPoints.forEach((p) => {
        if (!p.isManual) return;
        oCtx.strokeStyle = '#e879f9';
        oCtx.lineWidth = 1.5;
        oCtx.beginPath();
        oCtx.arc(p.x2d * w, p.y2d * h, 7, 0, Math.PI * 2);
        oCtx.stroke();
      });
    }
  }, [frames, source, trackPoints, telemetry, lbwVerdict, batsmanCorridor, mode, showPitchOverlay, corners, pitchConfig.lengthMeters, pitchConfig.unit, pitchConfig.viewMode, pitchConfig.visibleFraction]);

  // Fast direct canvas painter used both during smooth rAF playback and manual scrubbing
  const paintFrameToCanvas = (idx: number) => {
    const base = canvasRef.current;
    const ov = overlayRef.current;
    if (!base || !ov) return;

    const frame = frames[idx];
    const w = frame?.width || source.width || 640;
    const h = frame?.height || source.height || 360;
    if (base.width !== w || base.height !== h) {
      base.width = w;
      base.height = h;
      ov.width = w;
      ov.height = h;
    }

    const bCtx = base.getContext('2d');
    const oCtx = ov.getContext('2d');
    if (!bCtx || !oCtx) return;

    if (frame) {
      bCtx.drawImage(frame, 0, 0, w, h);
    }

    oCtx.clearRect(0, 0, w, h);
    if (staticOverlayRef.current) {
      oCtx.drawImage(staticOverlayRef.current, 0, 0, w, h);
    }

    if (showCandidates) {
      const fc = frameCandidates.find((c) => c.frameIndex === idx);
      if (fc) {
        oCtx.save();
        fc.candidates.forEach((cand, cIdx) => {
          oCtx.strokeStyle = cIdx === 0 ? '#38bdf8' : 'rgba(56, 189, 248, 0.55)';
          oCtx.lineWidth = cIdx === 0 ? 2 : 1.2;
          oCtx.beginPath();
          oCtx.arc(cand.x * w, cand.y * h, 8, 0, Math.PI * 2);
          oCtx.stroke();
          oCtx.fillStyle = '#bae6fd';
          oCtx.font = 'bold 9px monospace';
          oCtx.fillText(`${Math.round(cand.score * 100)}`, cand.x * w + 10, cand.y * h + 3);
        });
        oCtx.restore();
      }
    }

    const pt = trackPoints.find((p) => p.frameIndex === idx);
    if (pt) {
      oCtx.save();
      oCtx.strokeStyle = '#ffffff';
      oCtx.lineWidth = 2.4;
      oCtx.beginPath();
      oCtx.arc(pt.x2d * w, pt.y2d * h, 12, 0, Math.PI * 2);
      oCtx.stroke();
      oCtx.fillStyle = '#10b981';
      oCtx.beginPath();
      oCtx.arc(pt.x2d * w, pt.y2d * h, 3, 0, Math.PI * 2);
      oCtx.fill();
      oCtx.restore();
    }
  };

  // Silky-smooth 60fps requestAnimationFrame playback bypassing React re-renders per frame!
  useEffect(() => {
    if (!isPlaying || totalFrames <= 1) return;
    let rafId = 0;
    let lastTime = performance.now();
    let floatFrame = frameIdxRef.current;
    const baseFps = Math.min(60, Math.max(15, source.fps || 30));

    const tick = (now: number) => {
      const dtSec = Math.min(0.05, Math.max(0, (now - lastTime) / 1000));
      lastTime = now;
      floatFrame += dtSec * baseFps * playbackSpeed;
      if (floatFrame >= totalFrames) {
        floatFrame = floatFrame % totalFrames;
      }
      const nextIdx = Math.floor(floatFrame);
      if (nextIdx !== frameIdxRef.current) {
        frameIdxRef.current = nextIdx;
        paintFrameToCanvas(nextIdx);
        // Update scrubber DOM & counter text directly without triggering full React tree re-render!
        if (sliderInputRef.current) sliderInputRef.current.value = String(nextIdx);
        if (frameLabelRef.current) frameLabelRef.current.textContent = String(nextIdx + 1);
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      // Sync final paused frame back to React state cleanly
      setFrameIdx(frameIdxRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying, playbackSpeed, totalFrames, source.fps, showCandidates]);

  // Repaint on manual scrub or overlay data update when paused
  useEffect(() => {
    paintFrameToCanvas(frameIdx);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frameIdx, frames, source, trackPoints, frameCandidates, showCandidates, showPitchOverlay, telemetry, lbwVerdict, batsmanCorridor, mode, corners]);

  const handleOverlayClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const ov = overlayRef.current;
    const base = canvasRef.current;
    if (!ov || !base) return;
    const rect = ov.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));

    if (toolMode === 'pin-ball') {
      onPinManualPoint(frameIdx, x, y);
      setToolMode('inspect');
    } else if (
      toolMode === 'seed-retrack' ||
      toolMode === 'mark-release' ||
      toolMode === 'mark-bounce'
    ) {
      setIsPlaying(false);
      let sampled: ColorLockProfile | null = null;
      const ctx = base.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        const img = ctx.getImageData(0, 0, base.width, base.height);
        sampled = sampleColorAtPoint(img.data, base.width, base.height, x, y, 1);
      }
      const kind =
        toolMode === 'mark-release'
          ? 'release'
          : toolMode === 'mark-bounce'
          ? 'bounce'
          : 'ball';
      onSeedAndRetrack(frameIdx, x, y, sampled, kind);
      setToolMode('inspect');
    } else if (toolMode === 'color-lock') {
      const ctx = base.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        const img = ctx.getImageData(0, 0, base.width, base.height);
        const profile = sampleColorAtPoint(img.data, base.width, base.height, x, y);
        onColorLockChange(profile);
      }
      setToolMode('inspect');
    }
  };

  return (
    <div className="space-y-4">
      {/* Main Frame-by-Frame Inspector */}
      <section className="broadcast-card rounded-2xl p-3 sm:p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm sm:text-base font-bold text-white">
              3. Track &amp; Inspect — Frame-by-Frame Telemetry
            </h2>
            <p className="text-[11px] text-slate-400">
              Frame <span ref={frameLabelRef}>{frameIdx + 1}</span> / {totalFrames} • {source.fps} FPS • Pitch{' '}
              <button
                type="button"
                onClick={onEditPitchSize}
                className="font-bold text-emerald-300 underline hover:text-emerald-200"
              >
                {formatDistance(pitchConfig.lengthMeters, pitchConfig.unit)}
              </button>
              {stabilizationSummary?.applied && (
                <span className="ml-2 inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300 border border-emerald-500/30">
                  <Sparkles className="h-2.5 w-2.5" />
                  Stabilized ({stabilizationSummary.maxJitterPx.toFixed(1)}px)
                </span>
              )}
              {neuralSummary?.available && (
                <span className="ml-2 inline-flex items-center gap-1 rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-bold text-sky-300 border border-sky-500/30">
                  CNN: {neuralSummary.ballHits} ball hits • {neuralSummary.personCount} people masked
                </span>
              )}
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShowCandidates((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-bold transition ${
                showCandidates
                  ? 'border-sky-400/70 bg-sky-500/15 text-sky-200'
                  : 'border-slate-700 bg-slate-900 text-slate-400'
              }`}
              title="Inspect raw detected ball candidates on this frame"
            >
              Blobs
            </button>
            <button
              type="button"
              onClick={() => setShowPitchOverlay((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-bold transition ${
                showPitchOverlay
                  ? 'border-amber-400/70 bg-amber-500/15 text-amber-200'
                  : 'border-slate-700 bg-slate-900 text-slate-400'
              }`}
              title="Show calibrated pitch overlay on video"
            >
              <Layers className="h-3.5 w-3.5" />
              Pitch
            </button>
            <button
              type="button"
              onClick={() => onSpeedUnitChange(speedUnit === 'kmh' ? 'mph' : 'kmh')}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-bold uppercase text-emerald-300"
            >
              {speedUnit === 'kmh' ? 'km/h' : 'mph'}
            </button>
            <button
              type="button"
              onClick={onOpen3DReplay}
              className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-400 transition"
            >
              3D Replay &amp; DRS →
            </button>
          </div>
        </div>

        {/* Video + Trajectory Overlay Canvas */}
        <div className="relative overflow-hidden rounded-xl border border-slate-700/80 bg-black">
          <canvas ref={canvasRef} className="block w-full h-auto" />
          <canvas
            ref={overlayRef}
            onClick={handleOverlayClick}
            className={`absolute inset-0 h-full w-full ${
              toolMode !== 'inspect' ? 'cursor-crosshair' : 'cursor-default'
            }`}
          />
          {toolMode !== 'inspect' && (
            <div className="pointer-events-none absolute top-2.5 left-1/2 -translate-x-1/2 rounded-full bg-slate-950/95 border border-emerald-400/80 px-3.5 py-1.5 text-[11px] font-bold text-emerald-300 shadow-lg text-center max-w-[90%]">
              {toolMode === 'mark-release'
                ? 'Tap where the ball is RELEASED from the hand'
                : toolMode === 'mark-bounce'
                ? 'Tap where the ball BOUNCES (even if wide or outside pitch edge)'
                : toolMode === 'seed-retrack'
                ? 'Tap the ACTUAL ball on this frame to lock color & re-track'
                : toolMode === 'pin-ball'
                ? 'Tap exact ball center on this frame to pin & recalculate'
                : 'Tap the ball to lock soft HSV color boost'}
            </div>
          )}
          {isRetracking && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-950/55 backdrop-blur-[2px]">
              <div className="inline-flex items-center gap-2 rounded-xl border border-emerald-400/60 bg-slate-950/90 px-4 py-2.5 text-xs font-bold text-emerald-300 shadow-xl">
                <RefreshCw className="h-4 w-4 animate-spin" />
                Re-tracking from your selected ball...
              </div>
            </div>
          )}
          {currentPoint && (
            <div className="pointer-events-none absolute bottom-2 left-2 rounded-lg bg-slate-950/80 border border-slate-700/80 px-2.5 py-1 text-[10px] font-mono text-slate-200 backdrop-blur-sm">
              Phase: <span className="text-emerald-300 uppercase font-bold">{currentPoint.phase}</span>
              {' • '}H: <span className="text-white">{(currentPoint.pos3d.z * 100).toFixed(0)}cm</span>
              {' • '}X: <span className="text-white">{(currentPoint.pos3d.x * 100).toFixed(0)}cm</span>
            </div>
          )}
        </div>

        {/* Precision Scrubber & Controls */}
        <div className="space-y-2.5">
          <input
            ref={sliderInputRef}
            type="range"
            min={0}
            max={Math.max(0, totalFrames - 1)}
            value={frameIdx}
            onChange={(e) => {
              setIsPlaying(false);
              setFrameIdx(Number(e.target.value));
            }}
            className="w-full"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setIsPlaying(false);
                  setFrameIdx((p) => Math.max(0, p - 1));
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs font-bold text-slate-200 hover:bg-slate-800"
              >
                <ChevronLeft className="h-4 w-4" />
                -1
              </button>
              <button
                type="button"
                onClick={() => setIsPlaying((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-bold text-slate-950 hover:bg-emerald-400"
              >
                {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5 fill-current" />}
                {isPlaying ? 'Pause' : 'Play'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsPlaying(false);
                  setFrameIdx((p) => Math.min(totalFrames - 1, p + 1));
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs font-bold text-slate-200 hover:bg-slate-800"
              >
                +1
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>

            <div className="flex items-center gap-1">
              {SPEED_OPTIONS.map((spd) => (
                <button
                  key={spd}
                  type="button"
                  onClick={() => setPlaybackSpeed(spd)}
                  className={`rounded-md px-2 py-1.5 text-[11px] font-bold tabular-nums border transition ${
                    playbackSpeed === spd
                      ? 'border-emerald-400 bg-emerald-500/20 text-emerald-200'
                      : 'border-slate-800 bg-slate-900 text-slate-400 hover:text-white'
                  }`}
                >
                  {spd}x
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Human-in-the-Loop Correction & Re-Tracking Toolbar */}
        <div className="flex flex-wrap items-center gap-2 border-t border-slate-800/80 pt-3">
          <button
            type="button"
            disabled={isRetracking}
            onClick={() => {
              setIsPlaying(false);
              setToolMode(toolMode === 'seed-retrack' ? 'inspect' : 'seed-retrack');
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-bold transition ${
              toolMode === 'seed-retrack'
                ? 'border-emerald-300 bg-emerald-500 text-slate-950 shadow-lg shadow-emerald-900/50'
                : 'border-emerald-500/60 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
            }`}
          >
            <Target className="h-3.5 w-3.5" />
            Set Actual Ball &amp; Re-Track
          </button>

          <button
            type="button"
            disabled={isRetracking}
            onClick={() => {
              setIsPlaying(false);
              setToolMode(toolMode === 'mark-release' ? 'inspect' : 'mark-release');
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-bold transition ${
              toolMode === 'mark-release'
                ? 'border-sky-300 bg-sky-400 text-slate-950'
                : releaseAnchor
                ? 'border-sky-400/70 bg-sky-500/20 text-sky-200'
                : 'border-slate-700 bg-slate-900 text-slate-300 hover:text-white'
            }`}
          >
            {releaseAnchor ? `Release F${releaseAnchor.frameIndex + 1}` : 'Mark Release'}
          </button>

          <button
            type="button"
            disabled={isRetracking}
            onClick={() => {
              setIsPlaying(false);
              setToolMode(toolMode === 'mark-bounce' ? 'inspect' : 'mark-bounce');
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-bold transition ${
              toolMode === 'mark-bounce'
                ? 'border-amber-300 bg-amber-400 text-slate-950'
                : bounceAnchor
                ? 'border-amber-400/70 bg-amber-500/20 text-amber-200'
                : 'border-slate-700 bg-slate-900 text-slate-300 hover:text-white'
            }`}
          >
            {bounceAnchor ? `Bounce F${bounceAnchor.frameIndex + 1}` : 'Mark Bounce'}
          </button>

          {(releaseAnchor || bounceAnchor) && (
            <button
              type="button"
              onClick={onClearAnchors}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-[11px] font-semibold text-slate-400 hover:text-white"
            >
              Reset Marks
            </button>
          )}

          <button
            type="button"
            onClick={onEditPitchSize}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/20"
          >
            Recalibrate Pitch
          </button>

          <button
            type="button"
            onClick={() => setToolMode(toolMode === 'pin-ball' ? 'inspect' : 'pin-ball')}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition ${
              toolMode === 'pin-ball'
                ? 'border-fuchsia-400 bg-fuchsia-500/20 text-fuchsia-200'
                : 'border-slate-700 bg-slate-900 text-slate-300 hover:text-white'
            }`}
          >
            <Crosshair className="h-3.5 w-3.5" />
            Pin/Adjust Ball
          </button>

          {currentPoint && (
            <button
              type="button"
              onClick={() => onDeletePoint(frameIdx)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-semibold text-rose-300 hover:border-rose-500/50"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete Point
            </button>
          )}

          <button
            type="button"
            onClick={() => setToolMode(toolMode === 'color-lock' ? 'inspect' : 'color-lock')}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition ${
              toolMode === 'color-lock'
                ? 'border-amber-400 bg-amber-500/20 text-amber-200'
                : 'border-slate-700 bg-slate-900 text-slate-300 hover:text-white'
            }`}
          >
            <Palette className="h-3.5 w-3.5" />
            {colorLock?.enabled ? 'Relock Color' : 'Tap Color Boost'}
          </button>

          {colorLock?.enabled && (
            <button
              type="button"
              onClick={() => onColorLockChange(null)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-300"
            >
              <span
                className="h-3 w-3 rounded-full border border-white/50"
                style={{ backgroundColor: `rgb(${colorLock.r},${colorLock.g},${colorLock.b})` }}
              />
              Clear
            </button>
          )}

          {mode === 'batsman' && (
            <button
              type="button"
              onClick={() => onSetImpactFrame(frameIdx)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/50 bg-rose-500/15 px-2.5 py-1.5 text-xs font-bold text-rose-200 hover:bg-rose-500/25 ml-auto"
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              Set Impact Frame
            </button>
          )}
        </div>

        {/* Batsman LBW Controls */}
        {mode === 'batsman' && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-sky-500/25 bg-sky-950/20 px-3 py-2 text-xs">
            <span className="font-bold text-sky-300">DRS Inputs:</span>
            <button
              type="button"
              onClick={() => onShotOfferedChange(!shotOffered)}
              className={`rounded-lg border px-2.5 py-1 font-semibold transition ${
                shotOffered
                  ? 'border-emerald-400/60 bg-emerald-500/20 text-emerald-200'
                  : 'border-amber-400/60 bg-amber-500/20 text-amber-200'
              }`}
            >
              Shot Offered: {shotOffered ? 'YES' : 'NO'}
            </button>
            <button
              type="button"
              onClick={() => onBatInvolvedChange(!batInvolved)}
              className={`rounded-lg border px-2.5 py-1 font-semibold transition ${
                batInvolved
                  ? 'border-rose-400/60 bg-rose-500/20 text-rose-200'
                  : 'border-slate-700 bg-slate-900 text-slate-300'
              }`}
            >
              Bat Involved: {batInvolved ? 'YES' : 'NO'}
            </button>
          </div>
        )}
      </section>

      {/* Telemetry Cards */}
      {telemetry ? (
        <section className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <TelemetryCard
            label="Release Speed"
            value={formatSpeed(telemetry.releaseSpeedKmh, speedUnit)}
            sub={`Avg ${formatSpeed(telemetry.avgSpeedKmh, speedUnit)}`}
            accent="emerald"
          />
          <TelemetryCard
            label="Off the Pitch"
            value={formatSpeed(telemetry.postBounceSpeedKmh, speedUnit)}
            sub={`Flight ${(telemetry.flightDurationSec * 1000).toFixed(0)} ms`}
            accent="sky"
          />
          <TelemetryCard
            label="Swing / Seam"
            value={`${telemetry.swingLabel} (${Math.abs(telemetry.swingCm).toFixed(1)} cm)`}
            sub={`${telemetry.turnLabel} ${Math.abs(telemetry.turnDeg).toFixed(1)}°`}
            accent="amber"
          />
          <TelemetryCard
            label="Length / Line"
            value={telemetry.lengthZone}
            sub={`${telemetry.lineZone} • ${formatDistance(telemetry.bounceFromStrikerM, pitchConfig.unit, 1)}`}
            accent="rose"
          />
        </section>
      ) : (
        <div className="broadcast-card rounded-2xl p-5 text-center text-sm text-slate-300 border-amber-500/30 space-y-2">
          <div className="font-bold text-amber-300">Auto-tracker did not lock onto the ball on this clip.</div>
          <p className="text-xs text-slate-400">
            Scrub to any clear frame showing the ball (like the orange/red/white ball mid-flight), tap{' '}
            <strong className="text-emerald-300">Set Actual Ball &amp; Re-Track</strong> above, and tap directly on the ball to lock its color &amp; track forward/backward.
          </p>
        </div>
      )}
    </div>
  );
}

function TelemetryCard({
  label,
  value,
  sub,
  accent,
}: {
  label: string;
  value: string;
  sub: string;
  accent: 'emerald' | 'sky' | 'amber' | 'rose';
}) {
  const accentMap = {
    emerald: 'text-emerald-300 border-emerald-500/25',
    sky: 'text-sky-300 border-sky-500/25',
    amber: 'text-amber-300 border-amber-500/25',
    rose: 'text-rose-300 border-rose-500/25',
  };
  return (
    <div className={`broadcast-card rounded-xl p-3.5 border ${accentMap[accent]}`}>
      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">{label}</div>
      <div className={`mt-1 text-base sm:text-lg font-extrabold tabular-nums truncate ${accentMap[accent].split(' ')[0]}`}>
        {value}
      </div>
      <div className="mt-0.5 text-[11px] text-slate-400 truncate tabular-nums">{sub}</div>
    </div>
  );
}
