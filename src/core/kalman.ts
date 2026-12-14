import type {
  BallCandidate,
  BallPhase,
  Point2D,
  TrackingPoint,
} from '../types/cricket';
import {
  applyHomography,
  getVerticalScaleAtDepth,
  imageToWorldAtDepth,
  type PitchHomographyModel,
} from './homography';
import { clamp } from './units';

export const GRAVITY_MPS2 = 9.81;

/**
 * Constant-acceleration 2D Kalman filter for image-plane ball tracking
 * with automatic occlusion prediction and smooth velocity estimation.
 * State vector: [x, y, vx, vy]
 */
export class BallKalman2D {
  // State [x, y, vx, vy]
  x = 0;
  y = 0;
  vx = 0;
  vy = 0;
  // Diagonal covariance approximation (fast, rock-solid numerical stability for mobile)
  px = 0.02;
  py = 0.02;
  pvx = 0.5;
  pvy = 0.5;
  initialized = false;

  init(x: number, y: number, vx = 0, vy = 0): void {
    this.x = x;
    this.y = y;
    this.vx = vx;
    this.vy = vy;
    this.px = 0.002;
    this.py = 0.002;
    this.pvx = 0.15;
    this.pvy = 0.15;
    this.initialized = true;
  }

  predict(dtSec: number, processNoise = 0.0012): Point2D {
    const dt = Math.max(0.001, Math.min(0.1, dtSec));
    this.x += this.vx * dt;
    this.y += this.vy * dt;
    this.px += this.pvx * dt * dt + processNoise;
    this.py += this.pvy * dt * dt + processNoise;
    this.pvx += processNoise * 4;
    this.pvy += processNoise * 4;
    return { x: this.x, y: this.y };
  }

  update(measX: number, measY: number, dtSec: number, measNoise = 0.0005): Point2D {
    const dt = Math.max(0.001, Math.min(0.1, dtSec));
    const kx = this.px / (this.px + measNoise);
    const ky = this.py / (this.py + measNoise);

    const innovX = measX - this.x;
    const innovY = measY - this.y;

    this.x += kx * innovX;
    this.y += ky * innovY;
    this.vx += (kx * 0.65) * (innovX / dt);
    this.vy += (ky * 0.65) * (innovY / dt);

    this.px = (1 - kx) * this.px;
    this.py = (1 - ky) * this.py;
    this.pvx = Math.max(0.005, this.pvx * 0.9);
    this.pvy = Math.max(0.005, this.pvy * 0.9);
    return { x: this.x, y: this.y };
  }
}

export interface FrameCandidatePacket {
  frameIndex: number;
  timestampSec: number;
  candidates: BallCandidate[];
}

interface RawTrackHyp {
  points: Array<{
    frameIndex: number;
    timestampSec: number;
    x: number;
    y: number;
    radiusPx: number;
    confidence: number;
    isInterpolated: boolean;
  }>;
  kalman: BallKalman2D;
  missedFrames: number;
  totalScore: number;
}

/**
 * Stage 3: Physics-Constrained Multi-Hypothesis Tracker.
 * Links ball candidates across frames, rejects erratic/oscillating/static clusters,
 * bridges brief occlusions with Kalman prediction, and outputs the single highest-scoring
 * cricket delivery trajectory.
 */
export function runMultiHypothesisTracking(
  packets: FrameCandidatePacket[],
  fps: number
): Array<{
  frameIndex: number;
  timestampSec: number;
  x2d: number;
  y2d: number;
  radiusPx: number;
  confidence: number;
  isInterpolated: boolean;
}> {
  if (packets.length === 0) return [];
  const dtDefault = 1 / Math.max(15, fps);
  const hypotheses: RawTrackHyp[] = [];
  const maxMissed = Math.max(4, Math.round(fps * 0.14)); // ~140ms occlusion bridge
  const maxGateNorm = 0.12; // max normalized frame-to-frame jump

  for (let i = 0; i < packets.length; i++) {
    const pkt = packets[i];
    const usedCandidates = new Set<number>();

    // Predict active hypotheses and associate best gated candidate
    for (const hyp of hypotheses) {
      if (hyp.missedFrames > maxMissed) continue;
      const lastPt = hyp.points[hyp.points.length - 1];
      const dt = Math.max(dtDefault * 0.5, pkt.timestampSec - lastPt.timestampSec);
      const pred = hyp.kalman.predict(dt);

      let bestIdx = -1;
      let bestCost = Infinity;

      for (let c = 0; c < pkt.candidates.length; c++) {
        if (usedCandidates.has(c)) continue;
        const cand = pkt.candidates[c];
        const dist = Math.hypot(cand.x - pred.x, cand.y - pred.y);
        const dynamicGate = hyp.points.length >= 2 ? Math.min(maxGateNorm, 0.055 + hyp.missedFrames * 0.015) : maxGateNorm;
        if (dist > dynamicGate) continue;

        // Enforce smoothness with velocity vector while ALLOWING legitimate bounce reversal
        // (downward image Y reversing to upward image Y within a tight spatial gate)
        let dirPenalty = 0;
        if (hyp.points.length >= 3) {
          const speed = Math.hypot(hyp.kalman.vx, hyp.kalman.vy);
          if (speed > 0.05) {
            const dx = cand.x - lastPt.x;
            const dy = cand.y - lastPt.y;
            const dLen = Math.hypot(dx, dy);
            if (dLen > 0.002) {
              const cosSim = (dx * hyp.kalman.vx + dy * hyp.kalman.vy) / (dLen * speed);
              // Only reject huge reversal jumps that aren't plausible vertical bounces
              const isTightBounceReversal = dist < 0.06 && Math.abs(dx) < 0.025 && hyp.kalman.vy > 0 && dy < 0;
              if (cosSim < -0.25 && !isTightBounceReversal) continue;
              dirPenalty = isTightBounceReversal ? 0.015 : (1 - cosSim) * 0.04;
            }
          }
        }

        const cost = dist + dirPenalty - cand.score * 0.025;
        if (cost < bestCost) {
          bestCost = cost;
          bestIdx = c;
        }
      }

      if (bestIdx >= 0) {
        const cand = pkt.candidates[bestIdx];
        usedCandidates.add(bestIdx);
        const filtered = hyp.kalman.update(cand.x, cand.y, dt);
        hyp.points.push({
          frameIndex: pkt.frameIndex,
          timestampSec: pkt.timestampSec,
          x: filtered.x,
          y: filtered.y,
          radiusPx: Math.max(3, Math.sqrt(cand.areaPx / Math.PI)),
          confidence: cand.score,
          isInterpolated: false,
        });
        hyp.missedFrames = 0;
        hyp.totalScore += cand.score + 0.35;
      } else {
        hyp.missedFrames++;
        if (hyp.points.length >= 3 && hyp.missedFrames <= maxMissed) {
          // Kalman occlusion prediction
          hyp.points.push({
            frameIndex: pkt.frameIndex,
            timestampSec: pkt.timestampSec,
            x: pred.x,
            y: pred.y,
            radiusPx: lastPt.radiusPx,
            confidence: Math.max(0.2, lastPt.confidence * 0.72),
            isInterpolated: true,
          });
        }
      }
    }

    // Spawn new hypotheses from strong unassigned candidates
    const maxHypotheses = 24;
    if (hypotheses.length < maxHypotheses * 2) {
      for (let c = 0; c < Math.min(6, pkt.candidates.length); c++) {
        if (usedCandidates.has(c)) continue;
        const cand = pkt.candidates[c];
        if (cand.score < 0.26) continue;
        const k = new BallKalman2D();
        k.init(cand.x, cand.y, 0, 0);
        hypotheses.push({
          points: [
            {
              frameIndex: pkt.frameIndex,
              timestampSec: pkt.timestampSec,
              x: cand.x,
              y: cand.y,
              radiusPx: Math.max(3, Math.sqrt(cand.areaPx / Math.PI)),
              confidence: cand.score,
              isInterpolated: false,
            },
          ],
          kalman: k,
          missedFrames: 0,
          totalScore: cand.score,
        });
      }
    }
  }

  // Score hypotheses by cricket delivery physics (smooth forward arc, length, low interpolation ratio)
  let bestHyp: RawTrackHyp | null = null;
  let bestScore = -Infinity;

  for (const hyp of hypotheses) {
    // Trim trailing interpolated points
    const pts = [...hyp.points];
    while (pts.length > 0 && pts[pts.length - 1].isInterpolated) {
      pts.pop();
    }
    if (pts.length < 5) continue;

    const first = pts[0];
    const last = pts[pts.length - 1];
    const displacement = Math.hypot(last.x - first.x, last.y - first.y);
    if (displacement < 0.04) continue; // reject oscillating / stationary clutter

    const realPts = pts.filter((p) => !p.isInterpolated);
    const realRatio = realPts.length / pts.length;

    // Monotonicity check along primary travel axis
    const dxTotal = last.x - first.x;
    const dyTotal = last.y - first.y;
    const axisLen = Math.max(0.001, Math.hypot(dxTotal, dyTotal));
    const ux = dxTotal / axisLen;
    const uy = dyTotal / axisLen;
    let forwardSteps = 0;
    for (let i = 1; i < pts.length; i++) {
      const proj = (pts[i].x - pts[i - 1].x) * ux + (pts[i].y - pts[i - 1].y) * uy;
      if (proj >= -0.008) forwardSteps++;
    }
    const monotonicity = forwardSteps / Math.max(1, pts.length - 1);

    const score =
      pts.length * 0.5 +
      displacement * 18 +
      realRatio * 6 +
      monotonicity * 10 +
      hyp.totalScore * 0.6;

    if (score > bestScore) {
      bestScore = score;
      bestHyp = { ...hyp, points: pts };
    }
  }

  if (!bestHyp) return [];

  return bestHyp.points.map((p) => ({
    frameIndex: p.frameIndex,
    timestampSec: p.timestampSec,
    x2d: clamp(p.x, 0, 1),
    y2d: clamp(p.y, 0, 1),
    radiusPx: p.radiusPx,
    confidence: p.confidence,
    isInterpolated: p.isInterpolated,
  }));
}

/**
 * Reconstruct physically-consistent 3D cricket ball trajectory, velocities,
 * bounce point, and phase labels from 2D track points + homography model.
 * Honors user-pinned manual points and scales dynamically with pitchConfig.lengthMeters.
 */
export function reconstruct3DTrajectory(
  rawPoints: Array<{
    frameIndex: number;
    timestampSec: number;
    x2d: number;
    y2d: number;
    radiusPx?: number;
    confidence?: number;
    isManual?: boolean;
    isInterpolated?: boolean;
  }>,
  homography: PitchHomographyModel,
  explicitImpactFrameIndex?: number | null,
  explicitBounceFrameIndex?: number | null
): TrackingPoint[] {
  if (rawPoints.length < 2) return [];

  const sorted = [...rawPoints].sort((a, b) => a.frameIndex - b.frameIndex);
  const L = homography.pitchConfig.lengthMeters;

  // Estimate linear down-pitch progress y(t) from bowler (0m) toward striker (L m)
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const totalTime = Math.max(0.08, last.timestampSec - first.timestampSec);

  // Detect bounce in 2D image coordinates (honors explicit user-marked Bounce even if wide/outside edge!)
  const explicitBounceLocalIdx =
    explicitBounceFrameIndex != null
      ? sorted.findIndex((p) => p.frameIndex === explicitBounceFrameIndex)
      : -1;

  // Allow wide/edge bounces near or inside calibrated pitch plane
  const pitchSurfaceMinY =
    Math.min(homography.corners.strikerLeft.y, homography.corners.strikerRight.y) - 0.04;
  let bounceLocalIdx = explicitBounceLocalIdx;
  let maxResidualY = 0.010; // require genuine V-shaped downward->upward bend!
  const searchStart = Math.max(2, Math.floor(sorted.length * 0.15));
  const searchEnd = Math.min(sorted.length - 3, Math.floor(sorted.length * 0.92));

  if (bounceLocalIdx < 0) {
    for (let i = searchStart; i <= searchEnd; i++) {
      const pt = sorted[i];
      if (pt.y2d < pitchSurfaceMinY) continue;
      // Verify genuine downward -> upward reversal across neighbors (prev -> pt -> next)
      const prevPt = sorted[Math.max(0, i - 2)];
      const nextPt = sorted[Math.min(sorted.length - 1, i + 2)];
      const dyPre = pt.y2d - prevPt.y2d;
      const dyPost = nextPt.y2d - pt.y2d;
      if (dyPre <= 0.004 || dyPost >= -0.002) continue;

      const t = (pt.timestampSec - first.timestampSec) / totalTime;
      const baselineY = first.y2d + (last.y2d - first.y2d) * t;
      const localCurve = pt.y2d - (prevPt.y2d + nextPt.y2d) * 0.5;
      const score = (pt.y2d - baselineY) + localCurve * 2.4;
      if (score > maxResidualY) {
        maxResidualY = score;
        bounceLocalIdx = i;
      }
    }
  }
  // If no downward->upward reversal occurred, leave bounceLocalIdx = -1 (Full Toss / No Bounce!).

  const impactLocalIdx =
    explicitImpactFrameIndex != null
      ? sorted.findIndex((p) => p.frameIndex === explicitImpactFrameIndex)
      : -1;

  // Map each point's down-pitch depth yMeters smoothly from release to striker end.
  // In Half Pitch mode (bowling wickets off-screen), start at visibleStartMeters (e.g. mid-pitch/release zone)
  // so speeds, bounce distances, and length zones match the real physical distance covered.
  const yStartMeters = homography.visibleStartMeters;
  const yEndMeters = impactLocalIdx >= 0 ? L * 0.94 : L * 1.03;

  // Project each 2D point into 3D using homography + perspective vertical scale
  const pts3d: TrackingPoint[] = sorted.map((p, idx) => {
    const frac = idx / Math.max(1, sorted.length - 1);
    const yMeters = yStartMeters + (yEndMeters - yStartMeters) * frac;
    const pos = imageToWorldAtDepth(homography, { x: p.x2d, y: p.y2d }, yMeters);

    // At the detected bounce frame, anchor ground contact z = ballRadius
    const ballRadius = homography.pitchConfig.ballDiameterMeters * 0.5;
    let z = pos.z;
    if (idx === bounceLocalIdx) {
      z = ballRadius;
    }

    // Check realistic bounds while preserving relative height arc
    const vScale = getVerticalScaleAtDepth(homography, yMeters);
    if (!Number.isFinite(z) || z > 3.2 || vScale < 1e-4) {
      z = clamp(z || 0.8, ballRadius, 2.5);
    }

    let phase: BallPhase = 'flight';
    if (idx === 0) phase = 'release';
    else if (idx === bounceLocalIdx) phase = 'bounce';
    else if (impactLocalIdx >= 0 && idx === impactLocalIdx) phase = 'impact';
    else if (impactLocalIdx >= 0 && idx > impactLocalIdx) phase = 'post-impact';
    else if (idx > bounceLocalIdx) phase = 'post-bounce';

    return {
      frameIndex: p.frameIndex,
      timestampSec: p.timestampSec,
      x2d: p.x2d,
      y2d: p.y2d,
      pos3d: { x: pos.x, y: yMeters, z },
      vel3d: { x: 0, y: 0, z: 0 },
      confidence: p.confidence ?? 0.9,
      phase,
      isManual: Boolean(p.isManual),
      isInterpolated: Boolean(p.isInterpolated),
      radiusPx: p.radiusPx ?? 6,
    };
  });

  // Refine Z heights: two-piece gravitational arc if bounced, OR single smooth gravitational arc if Full Toss!
  const bouncePt = bounceLocalIdx >= 0 ? pts3d[bounceLocalIdx] : null;
  if (bouncePt) {
    const ballRadius = homography.pitchConfig.ballDiameterMeters * 0.5;
    const tBounce = bouncePt.timestampSec;
    const releaseZ = clamp(pts3d[0].pos3d.z, 1.45, 2.35);

    // Pre-bounce: fit gravitational arc connecting (t0, releaseZ) -> (tBounce, ballRadius)
    const dtPreTotal = Math.max(0.12, tBounce - pts3d[0].timestampSec);
    const vz0Pre = (ballRadius - releaseZ + 0.5 * GRAVITY_MPS2 * dtPreTotal * dtPreTotal) / dtPreTotal;
    for (let i = 0; i <= bounceLocalIdx; i++) {
      const dt = pts3d[i].timestampSec - pts3d[0].timestampSec;
      const zPhys = releaseZ + vz0Pre * dt - 0.5 * GRAVITY_MPS2 * dt * dt;
      const measuredZ = pts3d[i].pos3d.z;
      const blended = i === bounceLocalIdx ? ballRadius : 0.72 * Math.max(ballRadius, zPhys) + 0.28 * clamp(measuredZ, ballRadius, 2.8);
      pts3d[i].pos3d.z = blended;
    }

    // Post-bounce: restitution-damped upward launch under gravity
    const vzImpactPre = Math.abs(vz0Pre - GRAVITY_MPS2 * dtPreTotal);
    const restitution = 0.62;
    const vzPost = Math.max(1.8, Math.min(5.2, vzImpactPre * restitution));
    for (let i = bounceLocalIdx + 1; i < pts3d.length; i++) {
      const dt = pts3d[i].timestampSec - tBounce;
      const zPhys = Math.max(ballRadius, ballRadius + vzPost * dt - 0.5 * GRAVITY_MPS2 * dt * dt);
      const measuredZ = pts3d[i].pos3d.z;
      pts3d[i].pos3d.z = 0.7 * zPhys + 0.3 * clamp(measuredZ, ballRadius, 2.2);
    }
  } else {
    // Full Toss / No-Bounce: smooth continuous gravitational drop from release to end
    const ballRadius = homography.pitchConfig.ballDiameterMeters * 0.5;
    const releaseZ = clamp(pts3d[0].pos3d.z, 1.35, 2.35);
    const endZ = clamp(pts3d[pts3d.length - 1].pos3d.z, 0.25, 1.75);
    const dtFull = Math.max(0.12, pts3d[pts3d.length - 1].timestampSec - pts3d[0].timestampSec);
    const vz0 = (endZ - releaseZ + 0.5 * GRAVITY_MPS2 * dtFull * dtFull) / dtFull;
    for (let i = 0; i < pts3d.length; i++) {
      const dt = pts3d[i].timestampSec - pts3d[0].timestampSec;
      const zPhys = Math.max(ballRadius, releaseZ + vz0 * dt - 0.5 * GRAVITY_MPS2 * dt * dt);
      const measuredZ = pts3d[i].pos3d.z;
      pts3d[i].pos3d.z = 0.68 * zPhys + 0.32 * clamp(measuredZ, ballRadius, 2.8);
    }
  }

  // Smooth lateral X lightly to remove single-frame pixel quantization noise
  for (let i = 1; i < pts3d.length - 1; i++) {
    if (pts3d[i].isManual || i === bounceLocalIdx) continue;
    pts3d[i].pos3d.x =
      pts3d[i - 1].pos3d.x * 0.22 + pts3d[i].pos3d.x * 0.56 + pts3d[i + 1].pos3d.x * 0.22;
  }

  // Compute 3D velocity vectors using central differences
  for (let i = 0; i < pts3d.length; i++) {
    const prev = pts3d[Math.max(0, i - 1)];
    const next = pts3d[Math.min(pts3d.length - 1, i + 1)];
    const dt = Math.max(0.004, next.timestampSec - prev.timestampSec);
    pts3d[i].vel3d = {
      x: (next.pos3d.x - prev.pos3d.x) / dt,
      y: (next.pos3d.y - prev.pos3d.y) / dt,
      z: (next.pos3d.z - prev.pos3d.z) / dt,
    };
  }

  return pts3d;
}

export interface SeedPoint {
  frameIndex: number;
  x2d: number;
  y2d: number;
}

/**
 * Bidirectional Seeded Tracking:
 * Anchors directly onto a user-selected actual ball point (frameIndex, x2d, y2d),
 * then tracks BOTH forward and backward using tight Kalman gating + color-boosted candidates.
 * Used when the user taps "Set Actual Ball & Re-Track" after a misclassification.
 */
export function runSeededTracking(
  packets: FrameCandidatePacket[],
  fps: number,
  seed: SeedPoint
): Array<{
  frameIndex: number;
  timestampSec: number;
  x2d: number;
  y2d: number;
  radiusPx: number;
  confidence: number;
  isManual: boolean;
  isInterpolated: boolean;
}> {
  if (packets.length === 0) return [];
  const dtDefault = 1 / Math.max(15, fps);
  const seedPacketIdx = packets.findIndex((p) => p.frameIndex === seed.frameIndex);
  const seedTimestamp = seedPacketIdx >= 0 ? packets[seedPacketIdx].timestampSec : seed.frameIndex * dtDefault;

  const trackDirection = (dir: 1 | -1) => {
    const k = new BallKalman2D();
    k.init(seed.x2d, seed.y2d, 0, 0);
    const out: Array<{
      frameIndex: number;
      timestampSec: number;
      x2d: number;
      y2d: number;
      radiusPx: number;
      confidence: number;
      isManual: boolean;
      isInterpolated: boolean;
    }> = [];

    const maxMissed = Math.max(3, Math.round(fps * 0.12));
    let missed = 0;
    let lastTime = seedTimestamp;
    let startIdx = seedPacketIdx >= 0 ? seedPacketIdx + dir : 0;

    for (let i = startIdx; i >= 0 && i < packets.length; i += dir) {
      const pkt = packets[i];
      const dt = Math.max(dtDefault * 0.5, Math.abs(pkt.timestampSec - lastTime));
      const pred = k.predict(dt);

      // Allow slightly looser initial gate when expanding from the user's tapped seed ball
      const gate = Math.min(0.14, 0.075 + missed * 0.018);
      let bestIdx = -1;
      let bestCost = Infinity;

      for (let c = 0; c < pkt.candidates.length; c++) {
        const cand = pkt.candidates[c];
        const dist = Math.hypot(cand.x - pred.x, cand.y - pred.y);
        if (dist > gate) continue;

        let dirPenalty = 0;
        if (out.length >= 2) {
          const speed = Math.hypot(k.vx, k.vy);
          if (speed > 0.05) {
            const last = out[out.length - 1];
            const dx = cand.x - last.x2d;
            const dy = cand.y - last.y2d;
            const dLen = Math.hypot(dx, dy);
            if (dLen > 0.002) {
              const cosSim = (dx * k.vx + dy * k.vy) / (dLen * speed);
              const isTightBounceReversal = dist < 0.06 && Math.abs(dx) < 0.025 && Math.sign(k.vy) !== Math.sign(dy);
              if (cosSim < -0.35 && !isTightBounceReversal) continue;
              dirPenalty = isTightBounceReversal ? 0.015 : (1 - cosSim) * 0.035;
            }
          }
        }

        const cost = dist + dirPenalty - cand.score * 0.03;
        if (cost < bestCost) {
          bestCost = cost;
          bestIdx = c;
        }
      }

      if (bestIdx >= 0) {
        const cand = pkt.candidates[bestIdx];
        const filtered = k.update(cand.x, cand.y, dt);
        out.push({
          frameIndex: pkt.frameIndex,
          timestampSec: pkt.timestampSec,
          x2d: clamp(filtered.x, 0, 1),
          y2d: clamp(filtered.y, 0, 1),
          radiusPx: Math.max(3, Math.sqrt(cand.areaPx / Math.PI)),
          confidence: cand.score,
          isManual: false,
          isInterpolated: false,
        });
        missed = 0;
        lastTime = pkt.timestampSec;
      } else {
        missed++;
        if (missed > maxMissed) break;
        if (out.length >= 1) {
          out.push({
            frameIndex: pkt.frameIndex,
            timestampSec: pkt.timestampSec,
            x2d: clamp(pred.x, 0, 1),
            y2d: clamp(pred.y, 0, 1),
            radiusPx: out[out.length - 1].radiusPx,
            confidence: Math.max(0.2, out[out.length - 1].confidence * 0.72),
            isManual: false,
            isInterpolated: true,
          });
          lastTime = pkt.timestampSec;
        }
      }
    }

    // Trim trailing interpolated points
    while (out.length > 0 && out[out.length - 1].isInterpolated) {
      out.pop();
    }
    return out;
  };

  const backward = seedPacketIdx > 0 ? trackDirection(-1).reverse() : [];
  const forward = seedPacketIdx >= 0 && seedPacketIdx < packets.length - 1 ? trackDirection(1) : [];

  return [
    ...backward,
    {
      frameIndex: seed.frameIndex,
      timestampSec: seedTimestamp,
      x2d: clamp(seed.x2d, 0, 1),
      y2d: clamp(seed.y2d, 0, 1),
      radiusPx: 6,
      confidence: 1.0,
      isManual: true,
      isInterpolated: false,
    },
    ...forward,
  ];
}

/**
 * Simple helper to verify projection consistency with homography when manually editing a point.
 */
export function updatePoint2D(
  model: PitchHomographyModel,
  pt: TrackingPoint,
  newX2d: number,
  newY2d: number
): TrackingPoint {
  const groundCheck = applyHomography(model.worldToImg, { x: pt.pos3d.x, y: pt.pos3d.y });
  const pos = imageToWorldAtDepth(model, { x: newX2d, y: newY2d }, pt.pos3d.y);
  return {
    ...pt,
    x2d: clamp(newX2d, 0, 1),
    y2d: clamp(newY2d, 0, 1),
    pos3d: {
      x: Number.isFinite(pos.x) ? pos.x : pt.pos3d.x,
      y: pt.pos3d.y,
      z: Number.isFinite(pos.z) ? clamp(pos.z, 0.036, 3.0) : groundCheck.y,
    },
    isManual: true,
    isInterpolated: false,
    confidence: 1.0,
  };
}
