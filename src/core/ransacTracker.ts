import type { FrameCandidatePacket, SeedPoint } from './kalman';
import { clamp } from './units';

export interface RansacTrackedPoint {
  frameIndex: number;
  timestampSec: number;
  x2d: number;
  y2d: number;
  radiusPx: number;
  confidence: number;
  isManual: boolean;
  isInterpolated: boolean;
}

interface FlatCandidate {
  frameIndex: number;
  timestampSec: number;
  x: number;
  y: number;
  radiusPx: number;
  score: number;
}

interface Line2DT {
  /** x(t) = x0 + vx * (t - t0) */
  t0: number;
  x0: number;
  vx: number;
  /** y(t) = y0 + vy * (t - t0) */
  y0: number;
  vy: number;
}

function evalLine(line: Line2DT, t: number): { x: number; y: number } {
  const dt = t - line.t0;
  return {
    x: line.x0 + line.vx * dt,
    y: line.y0 + line.vy * dt,
  };
}

/**
 * Least-squares linear fit for x(t) and y(t) across a set of points.
 */
function fitLineLS(pts: FlatCandidate[]): Line2DT {
  if (pts.length === 1) {
    return { t0: pts[0].timestampSec, x0: pts[0].x, vx: 0, y0: pts[0].y, vy: 0 };
  }
  let meanT = 0;
  let meanX = 0;
  let meanY = 0;
  for (const p of pts) {
    meanT += p.timestampSec;
    meanX += p.x;
    meanY += p.y;
  }
  const n = pts.length;
  meanT /= n;
  meanX /= n;
  meanY /= n;

  let varT = 0;
  let covTX = 0;
  let covTY = 0;
  for (const p of pts) {
    const dt = p.timestampSec - meanT;
    varT += dt * dt;
    covTX += dt * (p.x - meanX);
    covTY += dt * (p.y - meanY);
  }
  if (varT < 1e-7) {
    return { t0: meanT, x0: meanX, vx: 0, y0: meanY, vy: 0 };
  }
  return {
    t0: meanT,
    x0: meanX,
    vx: covTX / varT,
    y0: meanY,
    vy: covTY / varT,
  };
}

/**
 * Compute continuous V-shape (two piecewise straight lines meeting at bounce time tBounce)
 * distance and total score for all frame packets.
 */
function collectBestPerFrame(
  packets: FrameCandidatePacket[],
  evalAt: (t: number) => { x: number; y: number },
  inlierThresh: number,
  seed?: SeedPoint | null
): {
  inliers: FlatCandidate[];
  weightedScore: number;
  maxTimeSpan: number;
  uniqueFrames: number;
} {
  const inliers: FlatCandidate[] = [];
  let weightedScore = 0;
  let minT = Infinity;
  let maxT = -Infinity;

  for (const pkt of packets) {
    const pred = evalAt(pkt.timestampSec);
    // Reject predictions that leave the frame
    if (pred.x < -0.05 || pred.x > 1.05 || pred.y < -0.05 || pred.y > 1.05) continue;

    let best: FlatCandidate | null = null;
    let bestErr = inlierThresh;

    for (const cand of pkt.candidates) {
      const dist = Math.hypot(cand.x - pred.x, cand.y - pred.y);
      if (dist <= bestErr) {
        // Favor both tight geometric fit and visual ball quality (color/contrast/circularity)
        const effErr = dist - cand.score * 0.008;
        if (!best || effErr < bestErr - best.score * 0.008) {
          bestErr = dist;
          best = {
            frameIndex: pkt.frameIndex,
            timestampSec: pkt.timestampSec,
            x: cand.x,
            y: cand.y,
            radiusPx: Math.max(3, Math.sqrt(cand.areaPx / Math.PI)),
            score: cand.score,
          };
        }
      }
    }

    if (best) {
      inliers.push(best);
      const distToPred = Math.hypot(best.x - pred.x, best.y - pred.y);
      const tightness = Math.max(0, 1 - distToPred / inlierThresh);
      // Strongly reward consecutive-frame hits (real cricket balls appear frame after frame;
      // random clutter almost never hits two consecutive frames on the same straight line!)
      const prevInlier = inliers.length >= 2 ? inliers[inliers.length - 2] : null;
      const isConsecutive = prevInlier && best.frameIndex - prevInlier.frameIndex <= 2;
      weightedScore += 1.0 + tightness * 1.1 + best.score * 0.9 + (isConsecutive ? 0.9 : 0);
      if (best.timestampSec < minT) minT = best.timestampSec;
      if (best.timestampSec > maxT) maxT = best.timestampSec;
    }
  }

  // If user gave a seed point, heavily reward hypotheses that pass right through it
  if (seed) {
    const seedPkt = packets.find((p) => p.frameIndex === seed.frameIndex);
    if (seedPkt) {
      const predSeed = evalAt(seedPkt.timestampSec);
      const seedDist = Math.hypot(predSeed.x - seed.x2d, predSeed.y - seed.y2d);
      if (seedDist > inlierThresh * 1.5) {
        weightedScore *= 0.1;
      } else {
        weightedScore += 6.0 * (1 - seedDist / (inlierThresh * 1.5));
      }
    }
  }

  const maxTimeSpan = inliers.length >= 2 ? maxT - minT : 0;
  return {
    inliers,
    weightedScore,
    maxTimeSpan,
    uniqueFrames: inliers.length,
  };
}

/**
 * Deterministic-feeling fast PRNG (Mulberry32) so tracking results are repeatable
 * across runs instead of flickering randomly.
 */
function makeRng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Global RANSAC Straight-Line + V-Shape (Piecewise Linear Bounce) Cricket Ball Tracker.
 *
 * Step 1: Finds the strongest straight-line segment (either pre-bounce OR post-bounce flight,
 *         or full-toss) using RANSAC consensus across all frame candidates.
 *         Completely immune to random shirt/glove/net outlier blobs!
 * Step 2: Searches for a second straight-line segment joined continuously to the first line
 *         at any plausible bounce vertex (anywhere in the pitch — center, edge, wide, yorker, short!).
 * Step 3: Jointly refines both lines via least-squares, rejects all outliers, and smoothly
 *         interpolates missing/occluded frames between Release → Bounce → End.
 */
export function runRansacVShapeTracking(
  packets: FrameCandidatePacket[],
  fps: number,
  seed?: SeedPoint | null
): RansacTrackedPoint[] {
  const validPackets = packets.filter((p) => p.candidates.length > 0);
  if (validPackets.length < 3) return [];

  const dtDefault = 1 / Math.max(15, fps);
  const inlierThresh = 0.022; // tight enough to reject random clutter while keeping real balls
  const rng = makeRng(20261213);

  // Flatten top candidates per frame (sorted by score) for fast RANSAC sampling
  const flatPool: FlatCandidate[] = [];
  for (const pkt of validPackets) {
    const sortedCands = [...pkt.candidates].sort((a, b) => b.score - a.score);
    const topK = Math.min(12, sortedCands.length);
    for (let c = 0; c < topK; c++) {
      const cand = sortedCands[c];
      flatPool.push({
        frameIndex: pkt.frameIndex,
        timestampSec: pkt.timestampSec,
        x: cand.x,
        y: cand.y,
        radiusPx: Math.max(3, Math.sqrt(cand.areaPx / Math.PI)),
        score: cand.score,
      });
    }
  }
  if (flatPool.length < 3) return [];

  // Optional exact seed candidate anchor
  const seedFlat: FlatCandidate | null = seed
    ? {
        frameIndex: seed.frameIndex,
        timestampSec:
          packets.find((p) => p.frameIndex === seed.frameIndex)?.timestampSec ??
          seed.frameIndex * dtDefault,
        x: seed.x2d,
        y: seed.y2d,
        radiusPx: 6,
        score: 1.0,
      }
    : null;

  // ---------- STAGE 1: Find best primary straight-line flight segment ----------
  let bestLine1: Line2DT | null = null;
  let bestLine1Inliers: FlatCandidate[] = [];
  let bestLine1Score = -Infinity;

  const numIterations = Math.min(2200, Math.max(800, flatPool.length * 10));
  for (let iter = 0; iter < numIterations; iter++) {
    const a = seedFlat ?? flatPool[Math.floor(rng() * flatPool.length)];
    const b = flatPool[Math.floor(rng() * flatPool.length)];
    if (a.frameIndex === b.frameIndex) continue;

    const dt = b.timestampSec - a.timestampSec;
    if (Math.abs(dt) < dtDefault * 2.0) continue;

    const vx = (b.x - a.x) / dt;
    const vy = (b.y - a.y) / dt;
    const speed2d = Math.hypot(vx, vy);

    // Reject stationary background specks and impossible teleporting noise
    if (speed2d < 0.08 || speed2d > 3.2) continue;

    const line: Line2DT = { t0: a.timestampSec, x0: a.x, vx, y0: a.y, vy };
    const evalRes = collectBestPerFrame(validPackets, (t) => evalLine(line, t), inlierThresh, seed);
    if (evalRes.uniqueFrames < 4) continue;

    // Reward longer continuous coverage and higher visual ball quality
    const finalScore = evalRes.weightedScore + evalRes.maxTimeSpan * 6.0;
    if (finalScore > bestLine1Score) {
      bestLine1Score = finalScore;
      bestLine1 = line;
      bestLine1Inliers = evalRes.inliers;
    }
  }

  // Fallback: if user provided a seed and RANSAC found almost nothing, return seed alone
  if (!bestLine1 || bestLine1Inliers.length < 3) {
    if (seedFlat) {
      return [
        {
          frameIndex: seedFlat.frameIndex,
          timestampSec: seedFlat.timestampSec,
          x2d: clamp(seedFlat.x, 0, 1),
          y2d: clamp(seedFlat.y, 0, 1),
          radiusPx: seedFlat.radiusPx,
          confidence: 1,
          isManual: true,
          isInterpolated: false,
        },
      ];
    }
    return [];
  }

  // Refine primary straight line via least-squares
  bestLine1 = fitLineLS(bestLine1Inliers);
  const refined1 = collectBestPerFrame(validPackets, (t) => evalLine(bestLine1!, t), inlierThresh, seed);
  bestLine1Inliers = refined1.inliers;
  bestLine1 = fitLineLS(bestLine1Inliers);

  // ---------- STAGE 2: Search for connected Bounce + second straight-line segment (V-shape) ----------
  // Try joining a second line L2 at either end of L1 (works whether L1 caught pre-bounce OR post-bounce!)
  // Handles bounces ANYWHERE: edge of pitch, outside off/leg, yorker, short, or straight full-toss.
  const firstInlierT = bestLine1Inliers[0].timestampSec;
  const lastInlierT = bestLine1Inliers[bestLine1Inliers.length - 1].timestampSec;
  const minPacketT = validPackets[0].timestampSec;
  const maxPacketT = validPackets[validPackets.length - 1].timestampSec;

  let bestCombinedScore = refined1.weightedScore + refined1.maxTimeSpan * 5.0;
  let bestCombinedInliers: FlatCandidate[] = bestLine1Inliers;
  let bestVModel: { tBounce: number; linePre: Line2DT; linePost: Line2DT } | null = null;

  const trySecondLeg = (anchorSide: 'after' | 'before') => {
    const anchorPool =
      anchorSide === 'after'
        ? validPackets.filter((p) => p.timestampSec > lastInlierT - dtDefault * 2 && p.timestampSec <= maxPacketT)
        : validPackets.filter((p) => p.timestampSec < firstInlierT + dtDefault * 2 && p.timestampSec >= minPacketT);

    if (anchorPool.length < 3) return;

    // Sample candidate bounce times near the joining end of L1
    const tAnchorCandidates =
      anchorSide === 'after'
        ? [
            lastInlierT - dtDefault * 2,
            lastInlierT,
            lastInlierT + dtDefault * 2,
            lastInlierT + dtDefault * 4,
          ]
        : [
            firstInlierT - dtDefault * 4,
            firstInlierT - dtDefault * 2,
            firstInlierT,
            firstInlierT + dtDefault * 2,
          ];

    for (const tBounce of tAnchorCandidates) {
      if (tBounce < minPacketT || tBounce > maxPacketT) continue;
      const vertex = evalLine(bestLine1!, tBounce);
      if (vertex.x < 0 || vertex.x > 1 || vertex.y < 0 || vertex.y > 1) continue;

      for (const pkt of anchorPool) {
        const dt = pkt.timestampSec - tBounce;
        if (anchorSide === 'after' && dt < dtDefault * 2) continue;
        if (anchorSide === 'before' && dt > -dtDefault * 2) continue;

        const sortedC = [...pkt.candidates].sort((a, b) => b.score - a.score);
        const topC = Math.min(12, sortedC.length);
        for (let c = 0; c < topC; c++) {
          const endCand = sortedC[c];
          const vx2 = (endCand.x - vertex.x) / dt;
          const vy2 = (endCand.y - vertex.y) / dt;
          const spd2 = Math.hypot(vx2, vy2);
          if (spd2 < 0.08 || spd2 > 3.2) continue;

          // Allow wide/edge bounces and strong spin/seam lateral angle changes
          if (Math.abs(vx2 - bestLine1!.vx) > 1.8) continue;

          const line2: Line2DT = { t0: tBounce, x0: vertex.x, vx: vx2, y0: vertex.y, vy: vy2 };
          const linePre = anchorSide === 'after' ? bestLine1! : line2;
          const linePost = anchorSide === 'after' ? line2 : bestLine1!;

          const evalV = collectBestPerFrame(
            validPackets,
            (t) => (t <= tBounce ? evalLine(linePre, t) : evalLine(linePost, t)),
            inlierThresh,
            seed
          );

          // Only accept V-shape if it adds meaningfully MORE real tracked frames than straight line alone
          if (evalV.uniqueFrames < bestLine1Inliers.length + 3) continue;

          const vScore = evalV.weightedScore + evalV.maxTimeSpan * 5.5;
          if (vScore > bestCombinedScore) {
            bestCombinedScore = vScore;
            bestCombinedInliers = evalV.inliers;
            bestVModel = { tBounce, linePre, linePost };
          }
        }
      }
    }
  };

  trySecondLeg('after');
  trySecondLeg('before');

  // ---------- STAGE 3: Build clean continuous trajectory with smooth occlusion interpolation ----------
  const sorted = [...bestCombinedInliers].sort((a, b) => a.frameIndex - b.frameIndex);
  if (sorted.length < 2) return [];

  // Re-fit final curves to winning inliers for ultra-smooth zero-jitter path
  let evalFinal: (t: number) => { x: number; y: number };
  const finalVModel = bestVModel as { tBounce: number; linePre: Line2DT; linePost: Line2DT } | null;
  if (finalVModel) {
    const prePts = sorted.filter((p) => p.timestampSec <= finalVModel.tBounce);
    const postPts = sorted.filter((p) => p.timestampSec >= finalVModel.tBounce);
    const fitPre = prePts.length >= 2 ? fitLineLS(prePts) : finalVModel.linePre;
    const fitPost = postPts.length >= 2 ? fitLineLS(postPts) : finalVModel.linePost;
    const tb = finalVModel.tBounce;
    evalFinal = (t) => (t <= tb ? evalLine(fitPre, t) : evalLine(fitPost, t));
  } else {
    const fit = fitLineLS(sorted);
    evalFinal = (t) => evalLine(fit, t);
  }

  const byFrame = new Map<number, FlatCandidate>();
  for (const p of sorted) byFrame.set(p.frameIndex, p);

  const startFrame = sorted[0].frameIndex;
  const endFrame = sorted[sorted.length - 1].frameIndex;
  const avgRadius = sorted.reduce((acc, p) => acc + p.radiusPx, 0) / sorted.length;
  const output: RansacTrackedPoint[] = [];

  for (let fi = startFrame; fi <= endFrame; fi++) {
    const t = packets.find((p) => p.frameIndex === fi)?.timestampSec ?? fi * dtDefault;
    const isSeedFrame = seed ? fi === seed.frameIndex : false;
    const detected = byFrame.get(fi);
    const smoothPos = evalFinal(t);

    if (isSeedFrame && seed) {
      output.push({
        frameIndex: fi,
        timestampSec: t,
        x2d: clamp(seed.x2d, 0, 1),
        y2d: clamp(seed.y2d, 0, 1),
        radiusPx: detected?.radiusPx ?? avgRadius,
        confidence: 1.0,
        isManual: true,
        isInterpolated: false,
      });
    } else if (detected) {
      // Blend measured point gently with fitted straight/V-line for crisp, jitter-free path
      output.push({
        frameIndex: fi,
        timestampSec: t,
        x2d: clamp(detected.x * 0.55 + smoothPos.x * 0.45, 0, 1),
        y2d: clamp(detected.y * 0.55 + smoothPos.y * 0.45, 0, 1),
        radiusPx: detected.radiusPx,
        confidence: detected.score,
        isManual: false,
        isInterpolated: false,
      });
    } else {
      // Bridge occluded/missed frame smoothly along the fitted line/V-curve
      output.push({
        frameIndex: fi,
        timestampSec: t,
        x2d: clamp(smoothPos.x, 0, 1),
        y2d: clamp(smoothPos.y, 0, 1),
        radiusPx: avgRadius,
        confidence: 0.55,
        isManual: false,
        isInterpolated: true,
      });
    }
  }

  return output;
}
