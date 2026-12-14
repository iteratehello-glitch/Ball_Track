import { useEffect, useRef, useState } from 'react';
import { BookmarkPlus, Compass, RotateCcw, Trash2 } from 'lucide-react';
import type {
  CalibrationCorners,
  CalibrationProfile,
  DistanceUnit,
  PitchConfig,
} from '../types/cricket';
import {
  PITCH_PRESETS,
  STUMP_PRESETS,
  metersToUnit,
  unitToMeters,
  clamp,
} from '../core/units';
import { createDefaultCalibrationCorners } from '../core/homography';
import { Loupe } from './Loupe';

interface Step2CalibrateProps {
  pitchConfig: PitchConfig;
  onPitchConfigChange: (config: PitchConfig) => void;
  corners: CalibrationCorners;
  onCornersChange: (corners: CalibrationCorners) => void;
  previewCanvas: HTMLCanvasElement | null;
  profiles: CalibrationProfile[];
  onSaveProfile: (name: string) => void;
  onLoadProfile: (profile: CalibrationProfile) => void;
  onDeleteProfile: (id: string) => void;
  onRunTracking: () => void;
  isTracking: boolean;
  trackingProgress: number;
}

type HandleKey = keyof CalibrationCorners;

export function Step2Calibrate({
  pitchConfig,
  onPitchConfigChange,
  corners,
  onCornersChange,
  previewCanvas,
  profiles,
  onSaveProfile,
  onLoadProfile,
  onDeleteProfile,
  onRunTracking,
  isTracking,
  trackingProgress,
}: Step2CalibrateProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const bgCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [activeHandle, setActiveHandle] = useState<HandleKey | null>(null);
  const [overlaySize, setOverlaySize] = useState({ width: 640, height: 360 });
  const [profileName, setProfileName] = useState('');
  const [showCustomStumps, setShowCustomStumps] = useState(false);

  // Sync background preview frame to canvas
  useEffect(() => {
    const target = bgCanvasRef.current;
    if (!target) return;
    const ctx = target.getContext('2d');
    if (!ctx) return;

    if (previewCanvas) {
      target.width = previewCanvas.width;
      target.height = previewCanvas.height;
      ctx.drawImage(previewCanvas, 0, 0);
    } else {
      target.width = 640;
      target.height = 360;
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, 640, 360);
      ctx.fillStyle = '#475569';
      ctx.font = 'bold 14px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Pitch Calibration Preview', 320, 180);
    }
  }, [previewCanvas]);

  // Measure overlay container for responsive Loupe positioning
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      setOverlaySize({ width: rect.width, height: rect.height });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const updateHandleFromClient = (clientX: number, clientY: number, key: HandleKey) => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const x = clamp((clientX - rect.left) / Math.max(1, rect.width), 0.01, 0.99);
    const y = clamp((clientY - rect.top) / Math.max(1, rect.height), 0.01, 0.99);
    onCornersChange({
      ...corners,
      [key]: { x, y },
    });
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!activeHandle) return;
    e.preventDefault();
    updateHandleFromClient(e.clientX, e.clientY, activeHandle);
  };

  const handlePointerUp = () => {
    setActiveHandle(null);
  };

  const displayDistance = Number(metersToUnit(pitchConfig.lengthMeters, pitchConfig.unit).toFixed(2));

  const setUnit = (unit: DistanceUnit) => {
    onPitchConfigChange({ ...pitchConfig, unit });
  };

  const handleDistanceInput = (valStr: string) => {
    const val = parseFloat(valStr);
    if (!Number.isFinite(val) || val <= 0) return;
    const meters = clamp(unitToMeters(val, pitchConfig.unit), 4, 30);
    onPitchConfigChange({ ...pitchConfig, lengthMeters: meters, presetName: 'Custom' });
  };

  const polyPoints = [
    corners.bowlerLeft,
    corners.bowlerRight,
    corners.strikerRight,
    corners.strikerLeft,
  ]
    .map((p) => `${p.x * 100},${p.y * 100}`)
    .join(' ');

  const isHalfPitch = pitchConfig.viewMode === 'half';
  const visibleFraction = pitchConfig.visibleFraction ?? 0.55;
  const visibleMeters = pitchConfig.lengthMeters * (isHalfPitch ? visibleFraction : 1);

  const handleMeta: Record<HandleKey, { label: string; color: string; short: string }> = {
    bowlerLeft: {
      label: isHalfPitch ? 'Near Frame Left (Mid-Pitch)' : 'Bowler Left',
      color: isHalfPitch ? '#38bdf8' : '#10b981',
      short: isHalfPitch ? 'ML' : 'BL',
    },
    bowlerRight: {
      label: isHalfPitch ? 'Near Frame Right (Mid-Pitch)' : 'Bowler Right',
      color: isHalfPitch ? '#38bdf8' : '#10b981',
      short: isHalfPitch ? 'MR' : 'BR',
    },
    strikerRight: { label: 'Striker Right', color: '#38bdf8', short: 'SR' },
    strikerLeft: { label: 'Striker Left', color: '#38bdf8', short: 'SL' },
    stumpBase: { label: 'Stump Base', color: '#f59e0b', short: 'SB' },
    stumpTop: { label: 'Stump Top', color: '#f43f5e', short: 'ST' },
  };

  return (
    <div className="space-y-4">
      {/* Pitch Distance & Stump Configuration */}
      <section className="broadcast-card rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-base sm:text-lg font-bold text-white flex items-center gap-2">
              <Compass className="h-5 w-5 text-emerald-400" />
              2. Pitch Mapping &amp; Distance Calibration
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Enter exact bowling-to-batting crease distance and drag the 4 pitch corners + stump markers.
            </p>
          </div>
          <div className="flex rounded-lg bg-slate-900 p-0.5 border border-slate-700 self-start">
            {(['m', 'yd', 'ft'] as DistanceUnit[]).map((u) => (
              <button
                key={u}
                type="button"
                onClick={() => setUnit(u)}
                className={`rounded-md px-2.5 py-1 text-xs font-bold uppercase transition ${
                  pitchConfig.unit === u
                    ? 'bg-emerald-500 text-slate-950'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                {u}
              </button>
            ))}
          </div>
        </div>

        {/* Manual Input + Quick Presets */}
        <div className="grid gap-3 md:grid-cols-12 items-end">
          <div className="md:col-span-4">
            <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">
              Stump-to-Stump / Pitch Length ({pitchConfig.unit})
            </label>
            <div className="relative">
              <input
                type="number"
                step="0.1"
                min="4"
                max="99"
                value={displayDistance}
                onChange={(e) => handleDistanceInput(e.target.value)}
                className="w-full rounded-xl border border-emerald-500/40 bg-slate-950 px-3.5 py-2.5 pr-12 text-lg font-extrabold text-emerald-300 tabular-nums focus:outline-none focus:ring-2 focus:ring-emerald-400/60"
              />
              <span className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 text-xs font-bold uppercase text-slate-400">
                {pitchConfig.unit}
              </span>
            </div>
          </div>

          <div className="md:col-span-8">
            <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">
              Quick Pitch Presets
            </label>
            <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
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
                    className={`rounded-xl border px-2.5 py-2 text-left transition ${
                      selected
                        ? 'border-emerald-400 bg-emerald-500/15 text-emerald-200'
                        : 'border-slate-700/80 bg-slate-900/70 text-slate-300 hover:border-slate-500'
                    }`}
                  >
                    <div className="text-xs font-bold">{preset.shortLabel}</div>
                    <div className="text-[10px] text-slate-400 truncate">
                      {preset.lengthMeters.toFixed(2)} m
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Full Pitch vs Half Pitch Framing Mode */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 rounded-xl border border-slate-800 bg-slate-950/70 px-3 py-2.5">
          <div className="text-xs">
            <span className="font-bold text-white">Pitch Visibility:</span>{' '}
            <span className="text-slate-400">
              {isHalfPitch
                ? `Half Pitch — Bowling wickets hidden, mapping visible ${metersToUnit(visibleMeters, pitchConfig.unit).toFixed(1)} ${pitchConfig.unit} (${Math.round(visibleFraction * 100)}%)`
                : 'Full Pitch — Both bowling and batting creases visible'}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <div className="flex rounded-lg bg-slate-900 p-0.5 border border-slate-700">
              <button
                type="button"
                onClick={() => {
                  onPitchConfigChange({ ...pitchConfig, viewMode: 'full' });
                }}
                className={`rounded-md px-2.5 py-1 text-[11px] font-bold transition ${
                  !isHalfPitch ? 'bg-emerald-500 text-slate-950' : 'text-slate-300 hover:text-white'
                }`}
              >
                Full
              </button>
              <button
                type="button"
                onClick={() => {
                  onPitchConfigChange({ ...pitchConfig, viewMode: 'half', visibleFraction });
                }}
                className={`rounded-md px-2.5 py-1 text-[11px] font-bold transition ${
                  isHalfPitch ? 'bg-sky-400 text-slate-950' : 'text-slate-300 hover:text-white'
                }`}
              >
                Half (No Bowler Wkts)
              </button>
            </div>
          </div>
        </div>

        {isHalfPitch && (
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-sky-500/30 bg-sky-950/20 px-3 py-2 text-xs">
            <span className="font-bold text-sky-300 shrink-0">Visible Pitch Portion:</span>
            <input
              type="range"
              min={0.25}
              max={0.9}
              step={0.05}
              value={visibleFraction}
              onChange={(e) =>
                onPitchConfigChange({ ...pitchConfig, visibleFraction: Number(e.target.value) })
              }
              className="flex-1 min-w-[140px]"
            />
            <span className="font-bold text-white tabular-nums shrink-0">
              {Math.round(visibleFraction * 100)}% ({metersToUnit(visibleMeters, pitchConfig.unit).toFixed(1)} {pitchConfig.unit})
            </span>
          </div>
        )}

        {/* Stump Presets */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mr-1">
              Stumps:
            </span>
            {STUMP_PRESETS.map((sp) => {
              const active =
                Math.abs(pitchConfig.stumpHeightMeters - sp.heightMeters) < 0.005 &&
                Math.abs(pitchConfig.stumpWidthMeters - sp.widthMeters) < 0.005;
              return (
                <button
                  key={sp.name}
                  type="button"
                  onClick={() =>
                    onPitchConfigChange({
                      ...pitchConfig,
                      stumpHeightMeters: sp.heightMeters,
                      stumpWidthMeters: sp.widthMeters,
                    })
                  }
                  className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                    active
                      ? 'border-amber-400/70 bg-amber-500/15 text-amber-200'
                      : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-white'
                  }`}
                >
                  {sp.name}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => setShowCustomStumps((v) => !v)}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-slate-300 hover:text-white"
            >
              Custom
            </button>
          </div>
          <button
            type="button"
            onClick={() => onCornersChange(createDefaultCalibrationCorners(isHalfPitch ? 'half' : 'full'))}
            className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-400 hover:text-white"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reset Corners
          </button>
        </div>

        {showCustomStumps && (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 rounded-xl border border-slate-800 bg-slate-950/70 p-3">
            <label className="text-[11px] text-slate-400">
              Stump Height (cm)
              <input
                type="number"
                value={Number((pitchConfig.stumpHeightMeters * 100).toFixed(1))}
                onChange={(e) =>
                  onPitchConfigChange({
                    ...pitchConfig,
                    stumpHeightMeters: clamp((Number(e.target.value) || 71.1) / 100, 0.3, 1.2),
                  })
                }
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-bold text-white tabular-nums"
              />
            </label>
            <label className="text-[11px] text-slate-400">
              Stump Width (cm)
              <input
                type="number"
                value={Number((pitchConfig.stumpWidthMeters * 100).toFixed(2))}
                onChange={(e) =>
                  onPitchConfigChange({
                    ...pitchConfig,
                    stumpWidthMeters: clamp((Number(e.target.value) || 22.86) / 100, 0.1, 0.6),
                  })
                }
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-bold text-white tabular-nums"
              />
            </label>
            <label className="text-[11px] text-slate-400">
              Ball Diameter (cm)
              <input
                type="number"
                step="0.1"
                value={Number((pitchConfig.ballDiameterMeters * 100).toFixed(1))}
                onChange={(e) =>
                  onPitchConfigChange({
                    ...pitchConfig,
                    ballDiameterMeters: clamp((Number(e.target.value) || 7.2) / 100, 0.04, 0.12),
                  })
                }
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-bold text-white tabular-nums"
              />
            </label>
          </div>
        )}
      </section>

      {/* Interactive 4-Point Calibration Canvas with Touch Zoom Loupe */}
      <section className="broadcast-card rounded-2xl p-3 sm:p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-3 text-slate-300">
            <span className="inline-flex items-center gap-1.5">
              <span className={`h-2.5 w-2.5 rounded-full ${isHalfPitch ? 'bg-sky-400' : 'bg-emerald-400'}`} />{' '}
              {isHalfPitch ? 'Near Frame Edge (Mid-Pitch)' : 'Bowler Crease'}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-sky-400" /> Striker Crease
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-amber-400" /> Stump Base / Top
            </span>
          </div>
          <span className="text-[11px] text-slate-400">
            Drag handles to align (zoom loupe activates on drag)
          </span>
        </div>

        <div
          ref={containerRef}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          className="relative w-full overflow-hidden rounded-xl border border-slate-700/80 bg-black select-none touch-none"
        >
          <canvas ref={bgCanvasRef} className="block w-full h-auto" />

          {/* Perspective Trapezoid + Stump Plane SVG */}
          <svg
            className="pointer-events-none absolute inset-0 h-full w-full"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
          >
            <polygon
              points={polyPoints}
              fill="rgba(16, 185, 129, 0.14)"
              stroke="#10b981"
              strokeWidth="0.6"
            />
            {/* Mid-pitch visual guide line */}
            <line
              x1={((corners.bowlerLeft.x + corners.strikerLeft.x) / 2) * 100}
              y1={((corners.bowlerLeft.y + corners.strikerLeft.y) / 2) * 100}
              x2={((corners.bowlerRight.x + corners.strikerRight.x) / 2) * 100}
              y2={((corners.bowlerRight.y + corners.strikerRight.y) / 2) * 100}
              stroke="rgba(255,255,255,0.28)"
              strokeWidth="0.35"
              strokeDasharray="1.5 1.5"
            />
            {/* Stump vertical line */}
            <line
              x1={corners.stumpBase.x * 100}
              y1={corners.stumpBase.y * 100}
              x2={corners.stumpTop.x * 100}
              y2={corners.stumpTop.y * 100}
              stroke="#f59e0b"
              strokeWidth="0.85"
            />
          </svg>

          {/* Draggable Touch-Friendly Calibration Handles */}
          {(Object.keys(handleMeta) as HandleKey[]).map((key) => {
            const pt = corners[key];
            const meta = handleMeta[key];
            const isActive = activeHandle === key;
            return (
              <button
                key={key}
                type="button"
                aria-label={meta.label}
                onPointerDown={(e) => {
                  e.preventDefault();
                  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                  setActiveHandle(key);
                }}
                style={{
                  left: `${pt.x * 100}%`,
                  top: `${pt.y * 100}%`,
                  borderColor: meta.color,
                }}
                className={`absolute -translate-x-1/2 -translate-y-1/2 z-20 flex h-8 w-8 sm:h-7 sm:w-7 items-center justify-center rounded-full border-2 bg-slate-950/85 text-[9px] font-extrabold text-white shadow-lg transition-transform ${
                  isActive ? 'scale-125 ring-4 ring-white/25' : 'hover:scale-110'
                }`}
              >
                {meta.short}
              </button>
            );
          })}

          {/* Mobile Offset Magnified Zoom Loupe */}
          <Loupe
            sourceCanvas={bgCanvasRef.current}
            normX={activeHandle ? corners[activeHandle].x : 0.5}
            normY={activeHandle ? corners[activeHandle].y : 0.5}
            overlayWidth={overlaySize.width}
            overlayHeight={overlaySize.height}
            label={activeHandle ? handleMeta[activeHandle].label : ''}
            visible={activeHandle !== null}
          />
        </div>

        {/* Save / Load Calibration Profiles */}
        <div className="flex flex-col sm:flex-row sm:items-center gap-2 pt-1 border-t border-slate-800/80">
          <div className="flex flex-1 gap-2">
            <input
              type="text"
              placeholder="Profile name (e.g., Turf Net 16yd)"
              value={profileName}
              onChange={(e) => setProfileName(e.target.value)}
              className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white placeholder:text-slate-500"
            />
            <button
              type="button"
              onClick={() => {
                onSaveProfile(profileName.trim() || `${pitchConfig.presetName} Profile`);
                setProfileName('');
              }}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-200 hover:border-emerald-500/50 transition shrink-0"
            >
              <BookmarkPlus className="h-3.5 w-3.5 text-emerald-400" />
              Save
            </button>
          </div>
          {profiles.length > 0 && (
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
              {profiles.slice(0, 3).map((prof) => (
                <div
                  key={prof.id}
                  className="inline-flex items-center rounded-lg border border-slate-700 bg-slate-900/90 overflow-hidden shrink-0"
                >
                  <button
                    type="button"
                    onClick={() => onLoadProfile(prof)}
                    className="px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 hover:text-emerald-300"
                  >
                    {prof.name}
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteProfile(prof.id)}
                    className="px-1.5 py-1.5 text-slate-500 hover:text-rose-400 border-l border-slate-800"
                    title="Delete profile"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Run Ball Tracking Action */}
        <button
          type="button"
          disabled={isTracking}
          onClick={onRunTracking}
          className="relative w-full overflow-hidden rounded-xl bg-emerald-500 py-3.5 text-sm font-bold text-slate-950 shadow-lg shadow-emerald-900/40 hover:bg-emerald-400 transition disabled:opacity-80"
        >
          {isTracking && (
            <span
              className="absolute inset-y-0 left-0 bg-emerald-300/40 transition-all duration-150"
              style={{ width: `${Math.round(trackingProgress * 100)}%` }}
            />
          )}
          <span className="relative z-10">
            {isTracking
              ? `Running Client-Side CV Tracker (${Math.round(trackingProgress * 100)}%)...`
              : 'Run Ball Tracking & Physics Engine →'}
          </span>
        </button>
      </section>
    </div>
  );
}
