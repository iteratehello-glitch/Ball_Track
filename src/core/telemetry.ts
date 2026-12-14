import type {
  DeliveryTelemetry,
  LengthZone,
  LineZone,
  PitchConfig,
  Point2D,
  Point3D,
  SwingLabel,
  TrackingPoint,
  TurnLabel,
} from '../types/cricket';
import { project3DToImage, type PitchHomographyModel } from './homography';
import { GRAVITY_MPS2 } from './kalman';

/**
 * Adaptive Length Zone classification proportionally scaled to the user's
 * manually entered pitch length (e.g., 20.12m, 16.46m, 14.63m, 10.97m).
 */
export function classifyLengthZone(bounceY: number, pitchLengthM: number): LengthZone {
  const fromStrikerM = pitchLengthM - bounceY;
  // Proportional to regulation 20.12m zones:
  // Full toss: <= 0.1m from crease
  // Yorker:    0.1 - 2.0m (ratio ~0.10)
  // Full:      2.0 - 4.8m (ratio ~0.24)
  // Good:      4.8 - 8.2m (ratio ~0.41)
  // Short:     > 8.2m
  const ratio = fromStrikerM / Math.max(1, pitchLengthM);
  if (ratio <= 0.015) return 'Full Toss';
  if (ratio <= 0.10) return 'Yorker';
  if (ratio <= 0.24) return 'Full';
  if (ratio <= 0.41) return 'Good Length';
  return 'Short';
}

/**
 * Adaptive Line Zone classification relative to calibrated stump width.
 */
export function classifyLineZone(xMeters: number, stumpWidthM: number): LineZone {
  const halfStump = stumpWidthM * 0.5;
  if (xMeters > halfStump + 0.25) return 'Wide Outside Off';
  if (xMeters > halfStump + 0.025) return 'Outside Off';
  if (xMeters >= halfStump * 0.35) return 'Off Stump';
  if (xMeters > -halfStump * 0.35) return 'Middle';
  if (xMeters >= -halfStump - 0.025) return 'Leg Stump';
  return 'Down Leg';
}

/**
 * Project a ball path forward from a starting point/velocity to past the stump plane
 * using measured lateral velocity (spin/swing preserved) and gravity in Z.
 */
export function projectTrajectoryToStumps(
  startPos: Point3D,
  startVel: Point3D,
  pitchConfig: PitchConfig,
  homography: PitchHomographyModel | null,
  steps = 20
): { path3d: Point3D[]; path2d: Point2D[]; stumpPlanePos: Point3D } {
  const targetY = pitchConfig.lengthMeters + 0.55; // slightly past the stumps
  const vy = Math.max(4.0, startVel.y);
  const totalDistY = Math.max(0.1, targetY - startPos.y);
  const totalDt = totalDistY / vy;
  const ballRadius = pitchConfig.ballDiameterMeters * 0.5;

  const path3d: Point3D[] = [];
  const path2d: Point2D[] = [];

  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * totalDt;
    const x = startPos.x + startVel.x * t;
    const y = startPos.y + vy * t;
    const zRaw = startPos.z + startVel.z * t - 0.5 * GRAVITY_MPS2 * t * t;
    const z = Math.max(ballRadius, zRaw);
    const p3: Point3D = { x, y, z };
    path3d.push(p3);
    if (homography) {
      path2d.push(project3DToImage(homography, p3));
    }
  }

  // Exact intersection with stump plane y = pitchConfig.lengthMeters
  const dtToStumps = Math.max(0, (pitchConfig.lengthMeters - startPos.y) / vy);
  const stumpPlanePos: Point3D = {
    x: startPos.x + startVel.x * dtToStumps,
    y: pitchConfig.lengthMeters,
    z: Math.max(ballRadius, startPos.z + startVel.z * dtToStumps - 0.5 * GRAVITY_MPS2 * dtToStumps * dtToStumps),
  };

  return { path3d, path2d, stumpPlanePos };
}

/**
 * Evaluate ball intersection with the calibrated 3D stump box.
 */
export function evaluateStumpIntersection(
  stumpPos: Point3D,
  pitchConfig: PitchConfig
): { status: 'Hitting' | "Umpire's Call" | 'Missing'; overlapRatio: number } {
  const halfStump = pitchConfig.stumpWidthMeters * 0.5;
  const stumpH = pitchConfig.stumpHeightMeters;
  const r = pitchConfig.ballDiameterMeters * 0.5;

  const absX = Math.abs(stumpPos.x);
  const z = stumpPos.z;

  // Distance outside stump outer edge
  const dxOver = Math.max(0, absX - halfStump);
  const dzOver = Math.max(0, z - stumpH);

  // Completely missing if ball center is more than 1 ball radius past stump width or height
  if (dxOver >= r || dzOver >= r || z < 0) {
    return { status: 'Missing', overlapRatio: 0 };
  }

  // Compute approximate overlap ratio (1.0 = fully inside stumps, 0.5 = half ball hitting outer edge)
  const xOverlap = absX <= halfStump ? 1 : Math.max(0, 1 - dxOver / r);
  const zOverlap = z <= stumpH ? 1 : Math.max(0, 1 - dzOver / r);
  const overlapRatio = Math.min(xOverlap, zOverlap);

  // Official DRS rule: Hitting when >50% of ball radius is inside stump box
  if (absX <= halfStump && z <= stumpH) {
    return { status: 'Hitting', overlapRatio: Math.max(0.75, overlapRatio) };
  }
  return { status: "Umpire's Call", overlapRatio };
}

/**
 * Compute full moment-by-moment telemetry from a reconstructed 3D trajectory.
 */
export function computeDeliveryTelemetry(
  points: TrackingPoint[],
  pitchConfig: PitchConfig,
  homography: PitchHomographyModel | null
): DeliveryTelemetry {
  const releasePt = points[0];
  const bouncePt = points.find((p) => p.phase === 'bounce') ?? null;
  const impactPt = points.find((p) => p.phase === 'impact') ?? null;
  const lastPt = points[points.length - 1];

  const dtTotal = Math.max(0.08, lastPt.timestampSec - releasePt.timestampSec);
  const totalDist3d = Math.hypot(
    lastPt.pos3d.x - releasePt.pos3d.x,
    lastPt.pos3d.y - releasePt.pos3d.y,
    lastPt.pos3d.z - releasePt.pos3d.z
  );

  // Release speed (first 25% of track)
  const preEndIdx = Math.max(1, Math.min(points.length - 1, Math.floor(points.length * 0.25)));
  const dtRel = Math.max(0.02, points[preEndIdx].timestampSec - releasePt.timestampSec);
  const distRel = Math.hypot(
    points[preEndIdx].pos3d.x - releasePt.pos3d.x,
    points[preEndIdx].pos3d.y - releasePt.pos3d.y,
    points[preEndIdx].pos3d.z - releasePt.pos3d.z
  );
  const releaseSpeedMps = distRel / dtRel;
  const avgSpeedMps = totalDist3d / dtTotal;

  // Post-bounce speed (speed off the pitch)
  let postBounceSpeedMps = avgSpeedMps * 0.86;
  if (bouncePt) {
    const bounceIdx = points.findIndex((p) => p.frameIndex === bouncePt.frameIndex);
    const postEndIdx = impactPt
      ? points.findIndex((p) => p.frameIndex === impactPt.frameIndex)
      : points.length - 1;
    if (bounceIdx >= 0 && postEndIdx > bounceIdx) {
      const dtPost = Math.max(0.02, points[postEndIdx].timestampSec - points[bounceIdx].timestampSec);
      const distPost = Math.hypot(
        points[postEndIdx].pos3d.x - points[bounceIdx].pos3d.x,
        points[postEndIdx].pos3d.y - points[bounceIdx].pos3d.y,
        points[postEndIdx].pos3d.z - points[bounceIdx].pos3d.z
      );
      postBounceSpeedMps = distPost / dtPost;
    }
  }

  // Convert m/s -> km/h (with sane bounds when calibrating short tracks)
  const toKmh = (mps: number) => Math.max(0, Math.min(180, mps * 3.6));
  const releaseSpeedKmh = toKmh(releaseSpeedMps);
  const avgSpeedKmh = toKmh(avgSpeedMps);
  const postBounceSpeedKmh = toKmh(postBounceSpeedMps);

  // Pre-bounce swing: lateral deviation from straight line between release and initial vector
  let swingCm = 0;
  let swingDeg = 0;
  let swingLabel: SwingLabel = 'Straight';

  if (bouncePt) {
    const bounceIdx = points.findIndex((p) => p.frameIndex === bouncePt.frameIndex);
    if (bounceIdx >= 3) {
      const midPt = points[Math.floor(bounceIdx * 0.35)];
      const dtEarly = Math.max(0.02, midPt.timestampSec - releasePt.timestampSec);
      const vx0 = (midPt.pos3d.x - releasePt.pos3d.x) / dtEarly;
      const dtToBounce = Math.max(0.05, bouncePt.timestampSec - releasePt.timestampSec);
      const expectedStraightX = releasePt.pos3d.x + vx0 * dtToBounce;
      const lateralDevM = bouncePt.pos3d.x - expectedStraightX;
      swingCm = lateralDevM * 100;
      const dy = Math.max(1, bouncePt.pos3d.y - releasePt.pos3d.y);
      swingDeg = (Math.atan2(lateralDevM, dy) * 180) / Math.PI;
      if (swingCm < -3.5) swingLabel = 'Inswing';
      else if (swingCm > 3.5) swingLabel = 'Outswing';
    }
  }

  // Post-bounce spin / seam deviation: angular change between pre-bounce and post-bounce ground vectors
  let turnCm = 0;
  let turnDeg = 0;
  let turnLabel: TurnLabel = 'Straight';

  if (bouncePt) {
    const bounceIdx = points.findIndex((p) => p.frameIndex === bouncePt.frameIndex);
    const postIdx = impactPt
      ? Math.max(bounceIdx + 1, points.findIndex((p) => p.frameIndex === impactPt.frameIndex))
      : points.length - 1;
    if (bounceIdx >= 1 && postIdx > bounceIdx) {
      const preAngle = Math.atan2(
        bouncePt.pos3d.x - releasePt.pos3d.x,
        Math.max(0.5, bouncePt.pos3d.y - releasePt.pos3d.y)
      );
      const postEnd = points[postIdx];
      const postDistY = Math.max(0.4, postEnd.pos3d.y - bouncePt.pos3d.y);
      const postAngle = Math.atan2(postEnd.pos3d.x - bouncePt.pos3d.x, postDistY);
      const deltaRad = postAngle - preAngle;
      turnDeg = (deltaRad * 180) / Math.PI;
      const expectedXAtEnd = bouncePt.pos3d.x + Math.tan(preAngle) * postDistY;
      turnCm = (postEnd.pos3d.x - expectedXAtEnd) * 100;

      if (Math.abs(turnDeg) < 0.7) {
        turnLabel = 'Straight';
      } else if (releaseSpeedKmh >= 115) {
        turnLabel = turnDeg < 0 ? 'Seam In' : 'Seam Out';
      } else {
        turnLabel = turnDeg < 0 ? 'Off-Break' : 'Leg-Break';
      }
    }
  }

  // Peak post-bounce height & height at batting crease
  let peakPostBounceHeightM = 0;
  let heightAtCreaseM = lastPt.pos3d.z;
  if (bouncePt) {
    const bounceIdx = points.findIndex((p) => p.frameIndex === bouncePt.frameIndex);
    for (let i = bounceIdx; i < points.length; i++) {
      if (points[i].pos3d.z > peakPostBounceHeightM) {
        peakPostBounceHeightM = points[i].pos3d.z;
      }
    }
  } else {
    peakPostBounceHeightM = Math.max(...points.map((p) => p.pos3d.z));
  }

  // Projection from impact (or last post-bounce point) to stump plane
  const projOrigin = impactPt ?? lastPt;
  const proj = projectTrajectoryToStumps(
    projOrigin.pos3d,
    projOrigin.vel3d,
    pitchConfig,
    homography,
    18
  );
  heightAtCreaseM = proj.stumpPlanePos.z;

  const bounceY = bouncePt ? bouncePt.pos3d.y : lastPt.pos3d.y;
  const bounceX = bouncePt ? bouncePt.pos3d.x : lastPt.pos3d.x;
  const bounceFromStrikerM = Math.max(0, pitchConfig.lengthMeters - bounceY);

  const lengthZone = bouncePt
    ? classifyLengthZone(bounceY, pitchConfig.lengthMeters)
    : 'Full Toss';
  const lineZone = classifyLineZone(bounceX, pitchConfig.stumpWidthMeters);
  const stumpEval = evaluateStumpIntersection(proj.stumpPlanePos, pitchConfig);

  return {
    releaseFrameIndex: releasePt.frameIndex,
    bounceFrameIndex: bouncePt?.frameIndex ?? null,
    impactFrameIndex: impactPt?.frameIndex ?? null,
    releasePos: releasePt.pos3d,
    bouncePos: bouncePt?.pos3d ?? null,
    impactPos: impactPt?.pos3d ?? null,
    stumpPlanePos: proj.stumpPlanePos,
    releaseSpeedKmh,
    avgSpeedKmh,
    postBounceSpeedKmh,
    swingCm,
    swingDeg,
    swingLabel,
    turnCm,
    turnDeg,
    turnLabel,
    peakPostBounceHeightM,
    heightAtCreaseM,
    lengthZone,
    lineZone,
    bounceFromStrikerM,
    projectedPath3d: proj.path3d,
    projectedPath2d: proj.path2d,
    hitsStumpsNoBat: stumpEval.status,
    flightDurationSec: dtTotal,
  };
}
