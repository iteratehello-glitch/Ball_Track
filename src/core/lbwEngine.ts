import type {
  CalibrationCorners,
  DRSFinalVerdict,
  DRSImpactVerdict,
  DRSPitchingVerdict,
  DeliveryTelemetry,
  LBWVerdict,
  PitchConfig,
  TrackingPoint,
} from '../types/cricket';
import { evaluateStumpIntersection } from './telemetry';

export interface LBWOptions {
  shotOffered: boolean;
  batInvolved: boolean;
}

export interface ImpactDetectionContext {
  corners?: CalibrationCorners | null;
  batsmanCorridor?: { xMin: number; xMax: number; yMin: number; yMax: number } | null;
}

/**
 * Smartly detect the exact pad/bat impact frame in Batsman Mode using:
 *   1. Post-bounce 2D trajectory deflection angle + deceleration anomaly
 *   2. 2D striker popping-crease crossing & MediaPipe pad/bat corridor overlap
 *   3. 3D crease depth sanity bounds (never firing prematurely well in front of the crease)
 */
export function detectImpactFrameIndex(
  points: TrackingPoint[],
  pitchConfig: PitchConfig,
  context?: ImpactDetectionContext
): number | null {
  if (points.length < 4) return points[points.length - 1]?.frameIndex ?? null;

  const bounceIdx = points.findIndex((p) => p.phase === 'bounce');
  const startIdx =
    bounceIdx >= 0
      ? Math.min(points.length - 1, bounceIdx + 2)
      : Math.floor(points.length * 0.55);

  const corners = context?.corners;
  const corridor = context?.batsmanCorridor;
  const strikerCreaseY = corners
    ? (corners.strikerLeft.y + corners.strikerRight.y) * 0.5
    : null;

  let bestIdx = -1;
  let bestScore = -Infinity;

  for (let i = startIdx; i < points.length; i++) {
    const p = points[i];

    // 1. 2D Deflection & Speed-Drop Anomaly (catches exact kink like pad/bat contact!)
    let deflectionScore = 0;
    let decelScore = 0;
    if (i >= startIdx + 1 && i < points.length - 1) {
      const pPrev = points[Math.max(0, i - 2)];
      const pNext = points[Math.min(points.length - 1, i + 2)];
      const dx1 = p.x2d - pPrev.x2d;
      const dy1 = p.y2d - pPrev.y2d;
      const dx2 = pNext.x2d - p.x2d;
      const dy2 = pNext.y2d - p.y2d;
      const len1 = Math.hypot(dx1, dy1);
      const len2 = Math.hypot(dx2, dy2);
      if (len1 > 0.004 && len2 > 0.004) {
        const cos = Math.max(-1, Math.min(1, (dx1 * dx2 + dy1 * dy2) / (len1 * len2)));
        const angleDeg = (Math.acos(cos) * 180) / Math.PI;
        if (angleDeg > 8) {
          deflectionScore = Math.min(5.0, (angleDeg - 8) * 0.16);
        }
        const dt1 = Math.max(0.01, p.timestampSec - pPrev.timestampSec);
        const dt2 = Math.max(0.01, pNext.timestampSec - p.timestampSec);
        const spd1 = len1 / dt1;
        const spd2 = len2 / dt2;
        if (spd1 > 0.05) {
          decelScore = Math.max(0, ((spd1 - spd2) / spd1) * 2.5);
        }
      }
    }

    // 2. 2D Striker Crease & MediaPipe Pad/Bat Corridor Alignment
    let spatialScore = 0;
    if (strikerCreaseY !== null) {
      // If ball hasn't even crossed near the striker's crease yet, penalize strongly!
      if (p.y2d > strikerCreaseY + 0.05) {
        spatialScore -= (p.y2d - strikerCreaseY) * 14.0;
      } else {
        spatialScore += 1.2;
      }
    } else {
      const inCreaseZone =
        p.pos3d.y >= pitchConfig.lengthMeters * 0.72 &&
        p.pos3d.y <= pitchConfig.lengthMeters * 1.04;
      if (!inCreaseZone) spatialScore -= 2.5;
    }

    if (corridor) {
      const inX = p.x2d >= corridor.xMin - 0.04 && p.x2d <= corridor.xMax + 0.04;
      // Include knee/hip/bat-handle zone just above pads up to bottom of pads
      const inY = p.y2d >= corridor.yMin - 0.14 && p.y2d <= corridor.yMax + 0.02;
      if (inX && inY) {
        spatialScore += 2.2;
      }
    }

    // 3. Mild preference for later post-bounce arrival (~94% of track if no sharp kink)
    const progressFrac = i / Math.max(1, points.length - 1);
    const arrivalScore = 1.1 * (1 - Math.abs(progressFrac - 0.94) * 2.2);

    const total = deflectionScore + decelScore + spatialScore + arrivalScore;
    if (total > bestScore) {
      bestScore = total;
      bestIdx = i;
    }
  }

  if (bestIdx < 0) {
    bestIdx = Math.max(0, points.length - 1);
  }
  return points[bestIdx].frameIndex;
}

/**
 * Official DRS LBW Engine evaluating the 3 criteria:
 * 1. Pitching: Outside Off / In Line / Outside Leg (Outside Leg = automatic NOT OUT)
 * 2. Impact: In Line / Umpire's Call / Outside Off (respects Shot Offered) / Outside Leg
 * 3. Wickets: Hitting (>50% ball radius inside stumps) / Umpire's Call / Missing
 */
export function evaluateLBWVerdict(
  telemetry: DeliveryTelemetry,
  pitchConfig: PitchConfig,
  options: LBWOptions
): LBWVerdict {
  const halfStump = pitchConfig.stumpWidthMeters * 0.5;
  const r = pitchConfig.ballDiameterMeters * 0.5;

  const bounceX = telemetry.bouncePos?.x ?? telemetry.releasePos.x;
  const impactPos = telemetry.impactPos ?? telemetry.stumpPlanePos;
  const impactX = impactPos?.x ?? 0;
  const stumpHitPos = telemetry.stumpPlanePos;

  // 1. PITCHING (ball's outer edge checked against leg stump line)
  let pitching: DRSPitchingVerdict = 'In Line';
  if (bounceX < -(halfStump + r * 0.4)) {
    pitching = 'Outside Leg';
  } else if (bounceX > halfStump + r * 0.4) {
    pitching = 'Outside Off';
  } else {
    pitching = 'In Line';
  }

  // 2. IMPACT
  let impact: DRSImpactVerdict = 'In Line';
  const absImpactX = Math.abs(impactX);
  if (impactX < -(halfStump + r * 0.4)) {
    impact = 'Outside Leg';
  } else if (impactX > halfStump + r * 0.4) {
    impact = 'Outside Off';
  } else if (absImpactX > halfStump) {
    impact = "Umpire's Call";
  } else {
    impact = 'In Line';
  }

  // 3. WICKETS
  const stumpEval = stumpHitPos
    ? evaluateStumpIntersection(stumpHitPos, pitchConfig)
    : { status: 'Missing' as const, overlapRatio: 0 };
  const wickets = stumpEval.status;

  // Combine into official DRS final verdict
  let finalVerdict: DRSFinalVerdict = 'OUT';
  let reason = 'Pitching in line, impact in line, and hitting the stumps.';

  if (options.batInvolved) {
    finalVerdict = 'NOT OUT';
    reason = 'Bat involved prior to pad impact.';
  } else if (pitching === 'Outside Leg') {
    finalVerdict = 'NOT OUT';
    reason = 'Ball pitched outside leg stump.';
  } else if (impact === 'Outside Off' && options.shotOffered) {
    finalVerdict = 'NOT OUT';
    reason = 'Impact outside off stump while offering a shot.';
  } else if (impact === 'Outside Leg') {
    finalVerdict = 'NOT OUT';
    reason = 'Impact outside leg stump.';
  } else if (wickets === 'Missing') {
    finalVerdict = 'NOT OUT';
    reason = 'Ball projected to miss the stumps.';
  } else if (wickets === "Umpire's Call" || (impact === "Umpire's Call" && options.shotOffered)) {
    finalVerdict = "UMPIRE'S CALL";
    reason =
      wickets === "Umpire's Call"
        ? 'Ball is clipping the outer edge of the stumps/bails.'
        : 'Impact marginally outside the stump line with a shot offered.';
  } else {
    finalVerdict = 'OUT';
    reason = options.shotOffered
      ? 'Pitched in line/off, impact in line, and hitting the stumps.'
      : 'No shot offered; ball projected to hit the stumps.';
  }

  return {
    pitching,
    impact,
    wickets,
    finalVerdict,
    reason,
    shotOffered: options.shotOffered,
    batInvolved: options.batInvolved,
    impactPos,
    stumpHitPos,
    stumpOverlapRatio: stumpEval.overlapRatio,
    pitchingOffsetCm: bounceX * 100,
    impactOffsetCm: impactX * 100,
    stumpHeightCm: (stumpHitPos?.z ?? 0) * 100,
  };
}
