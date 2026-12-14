import type {
  CalibrationCorners,
  PitchConfig,
  Point3D,
  VideoFrameSource,
} from '../types/cricket';
import {
  buildPitchHomography,
  getVerticalScaleAtDepth,
  project3DToImage,
} from './homography';
import { GRAVITY_MPS2 } from './kalman';

export interface DemoScenarioOptions {
  type: 'lbw' | 'no-batsman';
  pitchConfig: PitchConfig;
  corners: CalibrationCorners;
  width?: number;
  height?: number;
  fps?: number;
}

/**
 * Compute exact 3D ground-truth physics ball position at time t for demo rendering.
 */
function sampleDemoBall3D(
  tSec: number,
  scenario: 'lbw' | 'no-batsman',
  pitchLength: number
): { pos: Point3D; phase: 'flight' | 'bounce' | 'post-bounce' | 'impact' } {
  const releaseZ = 1.98;
  const ballR = 0.036;
  const isLbw = scenario === 'lbw';

  // Typical pace delivery duration ~0.58s (scaled gently with pitch length)
  const scaleT = Math.max(0.55, pitchLength / 20.12);
  const tBounce = 0.36 * scaleT;
  const tEnd = (isLbw ? 0.56 : 0.62) * scaleT;

  const yBounce = pitchLength * (isLbw ? 0.68 : 0.64);
  const yEnd = pitchLength * (isLbw ? 0.92 : 1.03);

  // Release lateral x, bounce lateral x, end lateral x
  const xRelease = isLbw ? 0.28 : -0.18;
  const xBounce = isLbw ? 0.09 : 0.02;
  const xEnd = isLbw ? 0.01 : 0.06;

  // Vertical initial velocity so ball hits ground at tBounce
  const vz0 = (ballR - releaseZ + 0.5 * GRAVITY_MPS2 * tBounce * tBounce) / tBounce;
  const vzImpact = Math.abs(vz0 - GRAVITY_MPS2 * tBounce);
  const vzPost = Math.min(4.2, vzImpact * 0.58);

  if (tSec <= tBounce) {
    const f = Math.max(0, tSec / tBounce);
    // Subtle aerodynamic swing curve before bounce
    const swing = isLbw ? Math.sin(f * Math.PI) * 0.05 : -Math.sin(f * Math.PI) * 0.04;
    const x = xRelease + (xBounce - xRelease) * f + swing;
    const y = yBounce * f;
    const z = Math.max(ballR, releaseZ + vz0 * tSec - 0.5 * GRAVITY_MPS2 * tSec * tSec);
    return { pos: { x, y, z }, phase: tSec >= tBounce - 0.015 ? 'bounce' : 'flight' };
  }

  const dtPost = Math.max(0, tSec - tBounce);
  const postDur = Math.max(0.05, tEnd - tBounce);
  const f = Math.min(1, dtPost / postDur);
  const x = xBounce + (xEnd - xBounce) * f;
  const y = yBounce + (yEnd - yBounce) * f;
  const z = Math.max(ballR, ballR + vzPost * dtPost - 0.5 * GRAVITY_MPS2 * dtPost * dtPost);
  return { pos: { x, y, z }, phase: isLbw && f >= 0.94 ? 'impact' : 'post-bounce' };
}

/**
 * Generates a realistic sequence of synthetic cricket video frames (HTMLCanvasElement[])
 * that can be played frame-by-frame AND fed directly through the real CV ball detection
 * Web Worker pipeline.
 */
export function generateDemoDeliverySource(options: DemoScenarioOptions): {
  source: VideoFrameSource;
  groundTruthPoints: Array<{ frameIndex: number; timestampSec: number; x2d: number; y2d: number; pos3d: Point3D }>;
  suggestedImpactFrame: number | null;
} {
  const { type, pitchConfig, corners } = options;
  const width = options.width ?? 640;
  const height = options.height ?? 360;
  const fps = options.fps ?? 60;
  const isLbw = type === 'lbw';
  const model = buildPitchHomography(corners, pitchConfig);

  const scaleT = Math.max(0.55, pitchConfig.lengthMeters / 20.12);
  const deliveryDurSec = (isLbw ? 0.56 : 0.62) * scaleT;
  const preFrames = 4;
  const postFrames = 6;
  const activeFrames = Math.round(deliveryDurSec * fps);
  const frameCount = preFrames + activeFrames + postFrames;

  // Render static background stadium/pitch scene once for blazing-fast generation
  const bgCanvas = document.createElement('canvas');
  bgCanvas.width = width;
  bgCanvas.height = height;
  const bg = bgCanvas.getContext('2d')!;

  // Sky / stadium top
  const skyGrad = bg.createLinearGradient(0, 0, 0, height * 0.48);
  skyGrad.addColorStop(0, '#0f2338');
  skyGrad.addColorStop(1, '#1d3c52');
  bg.fillStyle = skyGrad;
  bg.fillRect(0, 0, width, height * 0.48);

  // Sightscreen in center background
  bg.fillStyle = 'rgba(226, 232, 240, 0.22)';
  bg.fillRect(width * 0.34, height * 0.14, width * 0.32, height * 0.20);
  bg.strokeStyle = 'rgba(148, 163, 184, 0.3)';
  bg.lineWidth = 1;
  bg.strokeRect(width * 0.34, height * 0.14, width * 0.32, height * 0.20);

  // Subtle stadium crowd tier silhouette
  bg.fillStyle = '#0c1c29';
  bg.fillRect(0, height * 0.26, width * 0.34, height * 0.11);
  bg.fillRect(width * 0.66, height * 0.26, width * 0.34, height * 0.11);

  // Outfield turf
  const turfGrad = bg.createLinearGradient(0, height * 0.34, 0, height);
  turfGrad.addColorStop(0, '#144429');
  turfGrad.addColorStop(0.5, '#195432');
  turfGrad.addColorStop(1, '#0e331e');
  bg.fillStyle = turfGrad;
  bg.fillRect(0, height * 0.34, width, height * 0.66);

  // Subtle mowed grass stripes
  for (let i = 0; i < 8; i++) {
    if (i % 2 === 0) continue;
    bg.fillStyle = 'rgba(255,255,255,0.03)';
    bg.fillRect(0, height * (0.35 + i * 0.08), width, height * 0.045);
  }

  // Draw calibrated cricket pitch strip
  const bl = { x: corners.bowlerLeft.x * width, y: corners.bowlerLeft.y * height };
  const br = { x: corners.bowlerRight.x * width, y: corners.bowlerRight.y * height };
  const sr = { x: corners.strikerRight.x * width, y: corners.strikerRight.y * height };
  const sl = { x: corners.strikerLeft.x * width, y: corners.strikerLeft.y * height };

  const pitchGrad = bg.createLinearGradient(0, sl.y, 0, bl.y);
  pitchGrad.addColorStop(0, '#c8b28e');
  pitchGrad.addColorStop(1, '#9c835c');
  bg.fillStyle = pitchGrad;
  bg.beginPath();
  bg.moveTo(bl.x, bl.y);
  bg.lineTo(br.x, br.y);
  bg.lineTo(sr.x, sr.y);
  bg.lineTo(sl.x, sl.y);
  bg.closePath();
  bg.fill();

  // Subtle pitch grain/wear lines
  bg.strokeStyle = 'rgba(248, 250, 252, 0.78)';
  bg.lineWidth = 2;
  // Bowler crease
  bg.beginPath();
  bg.moveTo(bl.x, bl.y);
  bg.lineTo(br.x, br.y);
  bg.stroke();
  // Striker popping crease
  bg.beginPath();
  bg.moveTo(sl.x - 14, sl.y);
  bg.lineTo(sr.x + 14, sr.y);
  bg.stroke();

  // Draw striker's 3 wooden stumps using calibrated stump markers
  const stumpBasePx = { x: corners.stumpBase.x * width, y: corners.stumpBase.y * height };
  const stumpTopPx = { x: corners.stumpTop.x * width, y: corners.stumpTop.y * height };
  const stumpSpreadPx = Math.max(8, Math.abs(stumpBasePx.y - stumpTopPx.y) * 0.30);

  bg.strokeStyle = '#f5deb3';
  bg.lineWidth = 3;
  bg.lineCap = 'round';
  [-1, 0, 1].forEach((offset) => {
    bg.beginPath();
    bg.moveTo(stumpBasePx.x + offset * stumpSpreadPx * 0.5, stumpBasePx.y);
    bg.lineTo(stumpTopPx.x + offset * stumpSpreadPx * 0.5, stumpTopPx.y);
    bg.stroke();
  });
  // Bails
  bg.strokeStyle = '#fde68a';
  bg.lineWidth = 2.5;
  bg.beginPath();
  bg.moveTo(stumpTopPx.x - stumpSpreadPx * 0.55, stumpTopPx.y);
  bg.lineTo(stumpTopPx.x + stumpSpreadPx * 0.55, stumpTopPx.y);
  bg.stroke();

  // If LBW scenario, draw a crisp stylized right-handed batsman standing in front of stumps
  if (isLbw) {
    const padH = Math.abs(stumpBasePx.y - stumpTopPx.y) * 0.85;
    const bx = stumpBasePx.x + stumpSpreadPx * 0.28;
    const by = stumpBasePx.y + 4;

    // Legs / batting pads
    bg.fillStyle = '#e2e8f0';
    bg.strokeStyle = '#475569';
    bg.lineWidth = 1.5;
    // Front pad
    bg.beginPath();
    bg.roundRect(bx - 11, by - padH, 10, padH, 3);
    bg.fill();
    bg.stroke();
    // Back pad
    bg.beginPath();
    bg.roundRect(bx + 1, by - padH * 0.96, 10, padH * 0.96, 3);
    bg.fill();
    bg.stroke();

    // Jersey torso
    bg.fillStyle = '#1e3a8a';
    bg.beginPath();
    bg.roundRect(bx - 14, by - padH * 1.9, 28, padH * 0.95, 5);
    bg.fill();

    // Helmet
    bg.fillStyle = '#172554';
    bg.beginPath();
    bg.arc(bx - 1, by - padH * 2.15, Math.max(7, padH * 0.26), 0, Math.PI * 2);
    bg.fill();
    // Grill visor
    bg.strokeStyle = '#cbd5e1';
    bg.lineWidth = 1;
    bg.beginPath();
    bg.arc(bx - 1, by - padH * 2.12, Math.max(4, padH * 0.16), 0.1, Math.PI - 0.1);
    bg.stroke();

    // Bat raised outside off
    bg.fillStyle = '#d4a373';
    bg.save();
    bg.translate(bx + 17, by - padH * 1.05);
    bg.rotate(-0.32);
    bg.fillRect(-3.5, -padH * 0.35, 7, padH * 0.85);
    bg.restore();
  }

  const frames: HTMLCanvasElement[] = [];
  const groundTruthPoints: Array<{
    frameIndex: number;
    timestampSec: number;
    x2d: number;
    y2d: number;
    pos3d: Point3D;
  }> = [];

  let suggestedImpactFrame: number | null = null;

  for (let i = 0; i < frameCount; i++) {
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    const ctx = c.getContext('2d')!;
    ctx.drawImage(bgCanvas, 0, 0);

    const activeIdx = i - preFrames;
    const tSec = Math.max(0, Math.min(deliveryDurSec, activeIdx / fps));
    const sample = sampleDemoBall3D(tSec, type, pitchConfig.lengthMeters);

    if (activeIdx >= 0 && activeIdx <= activeFrames) {
      const p2d = project3DToImage(model, sample.pos);
      const vScale = getVerticalScaleAtDepth(model, sample.pos.y);
      const rPx = Math.max(4.5, Math.min(18, pitchConfig.ballDiameterMeters * 0.55 * vScale * height));

      // Draw soft pitch shadow directly under the ball
      const shadowPt = project3DToImage(model, { x: sample.pos.x, y: sample.pos.y, z: 0 });
      ctx.fillStyle = 'rgba(0,0,0,0.32)';
      ctx.beginPath();
      ctx.ellipse(shadowPt.x * width, shadowPt.y * height, rPx * 1.15, rPx * 0.45, 0, 0, Math.PI * 2);
      ctx.fill();

      // Draw crisp cricket ball (bright red leather with white seam)
      const cx = p2d.x * width;
      const cy = p2d.y * height;
      const ballGrad = ctx.createRadialGradient(
        cx - rPx * 0.3,
        cy - rPx * 0.3,
        rPx * 0.15,
        cx,
        cy,
        rPx
      );
      ballGrad.addColorStop(0, '#ff6b6b');
      ballGrad.addColorStop(0.55, '#dc2626');
      ballGrad.addColorStop(1, '#7f1d1d');
      ctx.fillStyle = ballGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, rPx, 0, Math.PI * 2);
      ctx.fill();

      // Seam highlight
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = Math.max(1, rPx * 0.16);
      ctx.beginPath();
      ctx.arc(cx, cy, rPx * 0.85, -0.5, 1.2);
      ctx.stroke();

      groundTruthPoints.push({
        frameIndex: i,
        timestampSec: i / fps,
        x2d: p2d.x,
        y2d: p2d.y,
        pos3d: sample.pos,
      });

      if (isLbw && sample.phase === 'impact') {
        suggestedImpactFrame = i;
      }
    }

    // Subtle broadcast timestamp watermark
    ctx.fillStyle = 'rgba(15,23,42,0.6)';
    ctx.fillRect(10, 10, 148, 22);
    ctx.fillStyle = '#e2e8f0';
    ctx.font = 'bold 11px monospace';
    ctx.fillText(
      `DEMO ${isLbw ? 'LBW' : 'BOWL'} F:${String(i + 1).padStart(2, '0')} ${fps}FPS`,
      18,
      25
    );

    frames.push(c);
  }

  return {
    source: {
      id: `demo-${type}-${Date.now()}`,
      label: isLbw ? 'Demo: LBW Review (Batsman Mode)' : 'Demo: Solo Pace Delivery (No Batsman)',
      width,
      height,
      fps,
      durationSec: frameCount / fps,
      frameCount,
      isDemo: true,
      frames,
    },
    groundTruthPoints,
    suggestedImpactFrame,
  };
}
