import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { BookmarkCheck, Eye, Pause, Play, RotateCcw } from 'lucide-react';
import type {
  AppMode,
  DeliveryTelemetry,
  LBWVerdict,
  PitchConfig,
  SpeedUnit,
  TrackingPoint,
} from '../types/cricket';
import { formatDistance, formatSpeed } from '../core/units';

interface Step4ReplayProps {
  mode: AppMode;
  pitchConfig: PitchConfig;
  trackPoints: TrackingPoint[];
  telemetry: DeliveryTelemetry;
  lbwVerdict: LBWVerdict | null;
  speedUnit: SpeedUnit;
  onSaveDelivery: () => void;
  deliverySaved: boolean;
}

type CameraPreset = 'bowler' | 'side' | 'top' | 'stump';

const CAMERA_PRESETS: Array<{ id: CameraPreset; label: string }> = [
  { id: 'bowler', label: "Bowler's End" },
  { id: 'side', label: 'Side-On' },
  { id: 'top', label: 'Top-Down' },
  { id: 'stump', label: 'Stump Cam' },
];

export function Step4Replay({
  mode,
  pitchConfig,
  trackPoints,
  telemetry,
  lbwVerdict,
  speedUnit,
  onSaveDelivery,
  deliverySaved,
}: Step4ReplayProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [camPreset, setCamPreset] = useState<CameraPreset>('bowler');
  const [isPlaying, setIsPlaying] = useState(true);
  const isPlayingRef = useRef(true);
  const progressRef = useRef(0);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  const moveCameraToPreset = (preset: CameraPreset) => {
    const cam = cameraRef.current;
    const controls = controlsRef.current;
    if (!cam || !controls) return;
    const L = pitchConfig.lengthMeters;
    const midY = L * 0.55;
    if (preset === 'bowler') {
      cam.position.set(0.5, 2.35, -3.6);
      controls.target.set(0, 0.55, midY * 0.85);
    } else if (preset === 'side') {
      cam.position.set(L * 0.58, 2.4, midY);
      controls.target.set(0, 0.55, midY);
    } else if (preset === 'top') {
      cam.position.set(0, L * 0.95, midY);
      controls.target.set(0, 0, midY);
    } else if (preset === 'stump') {
      cam.position.set(0, 0.9, L + 2.4);
      controls.target.set(0, 0.5, L * 0.6);
    }
    controls.update();
  };

  useEffect(() => {
    moveCameraToPreset(camPreset);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camPreset, pitchConfig.lengthMeters]);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const L = pitchConfig.lengthMeters;
    const W = pitchConfig.widthMeters;
    const stumpH = pitchConfig.stumpHeightMeters;
    const stumpW = pitchConfig.stumpWidthMeters;
    const ballR = pitchConfig.ballDiameterMeters * 0.5;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#071019');
    scene.fog = new THREE.Fog('#071019', L * 1.1, L * 3.0);

    const width = Math.max(300, container.clientWidth);
    const height = Math.max(280, Math.round(width * 0.56));

    const camera = new THREE.PerspectiveCamera(44, width / height, 0.1, 150);
    camera.position.set(0.5, 2.35, -3.6);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxPolarAngle = Math.PI / 2 - 0.04;
    controls.minDistance = 1.5;
    controls.maxDistance = L * 2.2;
    controls.target.set(0, 0.55, L * 0.48);
    controls.update();
    controlsRef.current = controls;

    // Bright stadium lighting so the pitch surface, creases, and stumps pop unmistakably
    scene.add(new THREE.HemisphereLight(0xe0f2fe, 0x1e3a28, 1.15));
    scene.add(new THREE.AmbientLight(0xf1f5f9, 0.7));
    const dirLight = new THREE.DirectionalLight(0xffffff, 1.5);
    dirLight.position.set(10, 20, -8);
    scene.add(dirLight);

    // Outfield ground plane (vibrant broadcast turf green)
    const fieldGeo = new THREE.PlaneGeometry(L * 3.5, L * 4);
    const fieldMat = new THREE.MeshStandardMaterial({ color: '#14532d', roughness: 0.92 });
    const field = new THREE.Mesh(fieldGeo, fieldMat);
    field.rotation.x = -Math.PI / 2;
    field.position.set(0, -0.018, L * 0.5);
    scene.add(field);

    // High-contrast canvas-textured 3D Pitch Strip with creases + zone labels
    const pitchCanvas = document.createElement('canvas');
    pitchCanvas.width = 512;
    pitchCanvas.height = 1024;
    const pCtx = pitchCanvas.getContext('2d')!;
    // Warm clay/turf pitch strip
    const grad = pCtx.createLinearGradient(0, 0, 0, 1024);
    grad.addColorStop(0, '#c8ae82');
    grad.addColorStop(0.5, '#d6be96');
    grad.addColorStop(1, '#c0a477');
    pCtx.fillStyle = grad;
    pCtx.fillRect(0, 0, 512, 1024);

    // Subtle pitch wear texture
    pCtx.fillStyle = 'rgba(120, 90, 50, 0.12)';
    for (let i = 0; i < 60; i++) {
      pCtx.fillRect((i * 41) % 490, (i * 73) % 1000, 18, 8);
    }

    // Painted Pitch Map Length Zones
    // Note: in Three.js PlaneGeometry rotated -PI/2 around X with camera looking from z=-3.6 toward +Z,
    // canvas TOP (y=0) maps to z=min (bowler) and canvas BOTTOM (y=1024) maps to z=max (striker).
    // Mirror horizontally/vertically via canvas transform so zone labels read cleanly right-side-up from Bowler's End!
    const totalLenM = L + 2.4;
    const mapZToPx = (zM: number) => ((zM + 1.2) / totalLenM) * 1024;

    const drawZone = (fromStrikerM: number, toStrikerM: number, color: string, label: string) => {
      const y1 = mapZToPx(L - toStrikerM);
      const y2 = mapZToPx(L - fromStrikerM);
      pCtx.fillStyle = color;
      pCtx.fillRect(28, y1, 456, Math.max(4, y2 - y1));
      // Draw text rotated 180deg so it reads cleanly upright from the Bowler's End camera looking toward +Z
      pCtx.save();
      pCtx.translate(256, (y1 + y2) * 0.5);
      pCtx.rotate(Math.PI);
      pCtx.fillStyle = 'rgba(15, 23, 42, 0.78)';
      pCtx.font = 'bold 28px sans-serif';
      pCtx.textAlign = 'center';
      pCtx.textBaseline = 'middle';
      pCtx.fillText(label, 0, 0);
      pCtx.restore();
    };
    drawZone(0, L * 0.1, 'rgba(239, 68, 68, 0.28)', 'YORKER');
    drawZone(L * 0.1, L * 0.24, 'rgba(245, 158, 11, 0.26)', 'FULL');
    drawZone(L * 0.24, L * 0.41, 'rgba(16, 185, 129, 0.28)', 'GOOD LENGTH');
    drawZone(L * 0.41, L * 0.65, 'rgba(56, 189, 248, 0.22)', 'SHORT');

    // Crisp white border & popping/return creases
    pCtx.strokeStyle = '#ffffff';
    pCtx.lineWidth = 10;
    const yBowler = mapZToPx(0);
    const yStriker = mapZToPx(L);
    const yPopStriker = mapZToPx(L - Math.min(1.22, L * 0.12));
    const yPopBowler = mapZToPx(Math.min(1.22, L * 0.12));
    // Popping creases
    pCtx.beginPath();
    pCtx.moveTo(0, yBowler);
    pCtx.lineTo(512, yBowler);
    pCtx.moveTo(0, yPopBowler);
    pCtx.lineTo(512, yPopBowler);
    pCtx.moveTo(0, yStriker);
    pCtx.lineTo(512, yStriker);
    pCtx.moveTo(0, yPopStriker);
    pCtx.lineTo(512, yPopStriker);
    pCtx.stroke();
    // Return creases (sides)
    pCtx.lineWidth = 6;
    pCtx.strokeRect(20, 12, 472, 1000);

    const pitchTex = new THREE.CanvasTexture(pitchCanvas);
    pitchTex.colorSpace = THREE.SRGBColorSpace;
    const pitchGeo = new THREE.PlaneGeometry(W, L + 2.4);
    const pitchMat = new THREE.MeshStandardMaterial({ map: pitchTex, roughness: 0.85 });
    const pitch = new THREE.Mesh(pitchGeo, pitchMat);
    pitch.rotation.x = -Math.PI / 2;
    pitch.position.set(0, 0.002, L * 0.5);
    scene.add(pitch);

    // Subtle crisp pitch border frame
    const borderEdges = new THREE.EdgesGeometry(pitchGeo);
    const borderLine = new THREE.LineSegments(
      borderEdges,
      new THREE.LineBasicMaterial({ color: 0xf8fafc, transparent: true, opacity: 0.55 })
    );
    borderLine.rotation.x = -Math.PI / 2;
    borderLine.position.set(0, 0.006, L * 0.5);
    scene.add(borderLine);

    // Stump sets (Bowler end + Striker end)
    const addStumps = (zPos: number, highlight = false) => {
      const stumpMat = new THREE.MeshStandardMaterial({
        color: highlight ? '#fde68a' : '#e2e8f0',
        roughness: 0.4,
      });
      const xs = [-stumpW * 0.5, 0, stumpW * 0.5];
      xs.forEach((x) => {
        const cyl = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, stumpH, 12), stumpMat);
        cyl.position.set(x, stumpH * 0.5, zPos);
        scene.add(cyl);
      });
      const bail = new THREE.Mesh(new THREE.BoxGeometry(stumpW + 0.02, 0.024, 0.024), stumpMat);
      bail.position.set(0, stumpH + 0.012, zPos);
      scene.add(bail);
    };
    addStumps(0, false);
    addStumps(L, true);

    // Semi-transparent LBW Stump Corridor Box
    const corridorMat = new THREE.MeshBasicMaterial({
      color:
        (mode === 'batsman' ? lbwVerdict?.wickets : telemetry.hitsStumpsNoBat) === 'Hitting'
          ? '#f43f5e'
          : (mode === 'batsman' ? lbwVerdict?.wickets : telemetry.hitsStumpsNoBat) === "Umpire's Call"
          ? '#f59e0b'
          : '#38bdf8',
      transparent: true,
      opacity: 0.14,
      side: THREE.DoubleSide,
    });
    const corridor = new THREE.Mesh(new THREE.PlaneGeometry(stumpW, L), corridorMat);
    corridor.rotation.x = -Math.PI / 2;
    corridor.position.set(0, 0.01, L * 0.5);
    scene.add(corridor);

    // Helper: Map cricket (x=lateral, y=downPitch, z=height) -> Three.js (x=-lateral, y=height, z=downPitch)
    // IMPORTANT: Camera at z=-3.6 looking toward +Z is right-handed, so +X is SCREEN LEFT and -X is SCREEN RIGHT!
    // Negating lateral X guarantees Off-Side / Left-of-Video ALWAYS matches Left-of-Screen in 3D Replay!
    const toThree = (p: { x: number; y: number; z: number }) =>
      new THREE.Vector3(-p.x, p.z, p.y);

    // Tracked 3D Trajectory Ribbon
    const curvePts = trackPoints.map((p) => toThree(p.pos3d));
    const fullCurvePts = [...curvePts];
    if (curvePts.length >= 2) {
      const curve = new THREE.CatmullRomCurve3(curvePts);
      const tube = new THREE.Mesh(
        new THREE.TubeGeometry(curve, Math.max(24, curvePts.length * 3), Math.max(0.022, ballR * 0.65), 10, false),
        new THREE.MeshStandardMaterial({ color: '#10b981', emissive: '#059669', emissiveIntensity: 0.45 })
      );
      scene.add(tube);
    }

    // Bounce ring marker
    if (telemetry.bouncePos) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.09, 0.16, 28),
        new THREE.MeshBasicMaterial({ color: '#fbbf24', side: THREE.DoubleSide })
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(-telemetry.bouncePos.x, 0.015, telemetry.bouncePos.y);
      scene.add(ring);
    }

    // Impact ring marker (Batsman Mode)
    if (mode === 'batsman' && telemetry.impactPos) {
      const impactSphere = new THREE.Mesh(
        new THREE.SphereGeometry(ballR * 1.45, 16, 16),
        new THREE.MeshBasicMaterial({ color: '#f43f5e', transparent: true, opacity: 0.65 })
      );
      impactSphere.position.copy(toThree(telemetry.impactPos));
      scene.add(impactSphere);
    }

    // Projected LBW Path (dashed)
    const projVecs = telemetry.projectedPath3d.map((p) => toThree(p));
    if (projVecs.length >= 2) {
      const projColor =
        (mode === 'batsman' ? lbwVerdict?.wickets : telemetry.hitsStumpsNoBat) === 'Hitting'
          ? '#f43f5e'
          : (mode === 'batsman' ? lbwVerdict?.wickets : telemetry.hitsStumpsNoBat) === "Umpire's Call"
          ? '#f59e0b'
          : '#38bdf8';
      const projCurve = new THREE.CatmullRomCurve3(projVecs);
      const projTube = new THREE.Mesh(
        new THREE.TubeGeometry(projCurve, 24, Math.max(0.018, ballR * 0.55), 8, false),
        new THREE.MeshStandardMaterial({
          color: projColor,
          emissive: projColor,
          emissiveIntensity: 0.4,
          transparent: true,
          opacity: 0.78,
        })
      );
      scene.add(projTube);
      fullCurvePts.push(...projVecs.slice(1));
    }

    // Animated Cricket Ball + crisp ground shadow directly below ball
    const ballMesh = new THREE.Mesh(
      new THREE.SphereGeometry(Math.max(0.055, ballR * 1.55), 24, 24),
      new THREE.MeshStandardMaterial({ color: '#ef4444', roughness: 0.25, metalness: 0.1 })
    );
    const ballShadow = new THREE.Mesh(
      new THREE.CircleGeometry(Math.max(0.08, ballR * 1.8), 20),
      new THREE.MeshBasicMaterial({ color: '#000000', transparent: true, opacity: 0.35 })
    );
    ballShadow.rotation.x = -Math.PI / 2;
    ballShadow.position.y = 0.014;
    if (fullCurvePts.length > 0) {
      ballMesh.position.copy(fullCurvePts[0]);
      ballShadow.position.x = fullCurvePts[0].x;
      ballShadow.position.z = fullCurvePts[0].z;
    }
    scene.add(ballMesh);
    scene.add(ballShadow);

    const animCurve = fullCurvePts.length >= 2 ? new THREE.CatmullRomCurve3(fullCurvePts) : null;

    let rafId = 0;
    let lastTime = performance.now();

    const animate = (now: number) => {
      rafId = requestAnimationFrame(animate);
      const dt = Math.min(0.05, (now - lastTime) / 1000);
      lastTime = now;

      if (isPlayingRef.current && animCurve) {
        progressRef.current += dt * 0.42;
        if (progressRef.current > 1.15) progressRef.current = 0;
        const t = Math.min(1, progressRef.current);
        const pt = animCurve.getPoint(t);
        ballMesh.position.copy(pt);
        ballShadow.position.x = pt.x;
        ballShadow.position.z = pt.z;
      }

      controls.update();
      renderer.render(scene, camera);
    };
    rafId = requestAnimationFrame(animate);

    const handleResize = () => {
      if (!container) return;
      const nw = Math.max(300, container.clientWidth);
      const nh = Math.max(280, Math.round(nw * 0.56));
      camera.aspect = nw / nh;
      camera.updateProjectionMatrix();
      renderer.setSize(nw, nh);
    };
    window.addEventListener('resize', handleResize);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', handleResize);
      controls.dispose();
      renderer.dispose();
    };
  }, [pitchConfig, trackPoints, telemetry, lbwVerdict, mode]);

  const verdictBadgeColor = (val: string) => {
    if (val === 'OUT' || val === 'Hitting') return 'bg-rose-600 text-white border-rose-400';
    if (val === "UMPIRE'S CALL" || val === "Umpire's Call") return 'bg-amber-500 text-slate-950 border-amber-300';
    return 'bg-emerald-600 text-white border-emerald-400';
  };

  return (
    <div className="space-y-4">
      {/* 3D Interactive Pitch Replay Card */}
      <section className="broadcast-card rounded-2xl overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 p-3 sm:p-4 border-b border-slate-800/80">
          <div>
            <h2 className="text-sm sm:text-base font-bold text-white flex items-center gap-2">
              <Eye className="h-4 w-4 text-emerald-400" />
              4. Interactive 3D Hawk-Eye Replay ({formatDistance(pitchConfig.lengthMeters, pitchConfig.unit)})
            </h2>
            <p className="text-[11px] text-slate-400">
              Drag to orbit • Pinch/scroll to zoom • Proportions scaled to calibrated pitch distance
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setIsPlaying((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-slate-950"
            >
              {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5 fill-current" />}
              {isPlaying ? 'Pause' : 'Play'}
            </button>
            <button
              type="button"
              onClick={() => {
                progressRef.current = 0;
                moveCameraToPreset(camPreset);
              }}
              className="rounded-lg border border-slate-700 bg-slate-900 p-1.5 text-slate-300 hover:text-white"
              title="Reset Replay"
            >
              <RotateCcw className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 3D Canvas Container */}
        <div className="relative bg-[#071019]">
          <div ref={mountRef} className="w-full min-h-[280px] touch-none" />

          {/* Broadcast Overlay Camera Switcher */}
          <div className="absolute bottom-2.5 left-2.5 right-2.5 flex flex-wrap items-center justify-between gap-2 pointer-events-none">
            <div className="flex flex-wrap gap-1.5 pointer-events-auto">
              {CAMERA_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setCamPreset(p.id)}
                  className={`rounded-lg px-2.5 py-1.5 text-[11px] font-bold backdrop-blur-md border transition ${
                    camPreset === p.id
                      ? 'border-emerald-400 bg-emerald-500/25 text-emerald-200'
                      : 'border-slate-700/80 bg-slate-950/75 text-slate-300 hover:text-white'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Broadcast DRS Verdict Banner (Batsman Mode) or Solo Summary (No Batsman Mode) */}
      {mode === 'batsman' && lbwVerdict ? (
        <section className="broadcast-card rounded-2xl p-4 sm:p-5 border-slate-700/90 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div className="text-[11px] font-bold uppercase tracking-widest text-slate-400">
                DRS Ball-Tracking Verdict
              </div>
              <p className="text-xs sm:text-sm text-slate-300 mt-1">{lbwVerdict.reason}</p>
            </div>
            <div
              className={`rounded-xl border-2 px-5 py-2.5 text-center font-black text-xl sm:text-2xl tracking-wider shadow-lg shrink-0 ${verdictBadgeColor(
                lbwVerdict.finalVerdict
              )}`}
            >
              {lbwVerdict.finalVerdict}
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2.5">
            <DRSCriterionCard
              title="Pitching"
              verdict={lbwVerdict.pitching}
              detail={`${lbwVerdict.pitchingOffsetCm >= 0 ? '+' : ''}${lbwVerdict.pitchingOffsetCm.toFixed(1)} cm`}
            />
            <DRSCriterionCard
              title="Impact"
              verdict={lbwVerdict.impact}
              detail={`${lbwVerdict.impactOffsetCm >= 0 ? '+' : ''}${lbwVerdict.impactOffsetCm.toFixed(1)} cm`}
            />
            <DRSCriterionCard
              title="Wickets"
              verdict={lbwVerdict.wickets}
              detail={`Ht ${lbwVerdict.stumpHeightCm.toFixed(1)} cm`}
            />
          </div>
        </section>
      ) : (
        <section className="broadcast-card rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="text-[11px] font-bold uppercase tracking-widest text-emerald-400">
              No Batsman Mode — Stump Projection
            </div>
            <div className="mt-1 text-sm sm:text-base font-bold text-white">
              Length: {telemetry.lengthZone} • Line: {telemetry.lineZone} • Speed: {formatSpeed(telemetry.releaseSpeedKmh, speedUnit)}
            </div>
            <p className="text-xs text-slate-400 mt-0.5">
              Swing: {telemetry.swingLabel} ({Math.abs(telemetry.swingCm).toFixed(1)} cm) • Turn: {telemetry.turnLabel} ({Math.abs(telemetry.turnDeg).toFixed(1)}°)
            </p>
          </div>
          <div className={`rounded-xl border-2 px-4 py-2 text-center font-black text-lg tracking-wide shrink-0 ${verdictBadgeColor(telemetry.hitsStumpsNoBat)}`}>
            STUMPS: {telemetry.hitsStumpsNoBat.toUpperCase()}
          </div>
        </section>
      )}

      {/* Save Delivery to Session History */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-slate-400">
          Peak post-bounce height: <span className="font-bold text-white">{(telemetry.peakPostBounceHeightM * 100).toFixed(0)} cm</span>
          {' • '}Crease height: <span className="font-bold text-white">{(telemetry.heightAtCreaseM * 100).toFixed(0)} cm</span>
        </div>
        <button
          type="button"
          onClick={onSaveDelivery}
          disabled={deliverySaved}
          className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-bold transition ${
            deliverySaved
              ? 'bg-slate-800 text-emerald-300 border border-emerald-500/40'
              : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400 shadow-lg shadow-emerald-900/40'
          }`}
        >
          <BookmarkCheck className="h-4 w-4" />
          {deliverySaved ? 'Saved to Session' : 'Save Delivery to Session'}
        </button>
      </div>
    </div>
  );
}

function DRSCriterionCard({
  title,
  verdict,
  detail,
}: {
  title: string;
  verdict: string;
  detail: string;
}) {
  const isRed = verdict === 'Hitting';
  const isAmber = verdict === "Umpire's Call" || verdict === 'Outside Off';
  const pill = isRed
    ? 'bg-rose-500/20 text-rose-300 border-rose-500/50'
    : isAmber
    ? 'bg-amber-500/20 text-amber-200 border-amber-500/50'
    : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/50';

  return (
    <div className={`rounded-xl border p-2.5 sm:p-3 text-center ${pill}`}>
      <div className="text-[10px] font-bold uppercase tracking-wider opacity-80">{title}</div>
      <div className="mt-1 text-xs sm:text-sm font-black uppercase truncate">{verdict}</div>
      <div className="mt-0.5 text-[10px] opacity-80 tabular-nums">{detail}</div>
    </div>
  );
}
