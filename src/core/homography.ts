import type { CalibrationCorners, PitchConfig, Point2D, Point3D } from '../types/cricket';

/**
 * 3x3 row-major matrix type.
 */
export type Matrix3x3 = [
  number, number, number,
  number, number, number,
  number, number, number,
];

/**
 * Solve an n x n linear system Ax = b via Gaussian elimination with partial pivoting.
 * Throws if singular.
 */
function solveLinearSystem(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const val = Math.abs(M[r][col]);
      if (val > maxVal) {
        maxVal = val;
        pivotRow = r;
      }
    }
    if (maxVal < 1e-12) {
      throw new Error('Degenerate homography configuration: collinear points.');
    }
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }

    const pivot = M[col][col];
    for (let j = col; j <= n; j++) {
      M[col][j] /= pivot;
    }
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let j = col; j <= n; j++) {
        M[r][j] -= factor * M[col][j];
      }
    }
  }

  return M.map((row) => row[n]);
}

/**
 * Compute projective homography H mapping source 2D points to destination 2D points
 * using Direct Linear Transform (DLT) normalized to h33 = 1.
 */
export function computeHomography(src: Point2D[], dst: Point2D[]): Matrix3x3 {
  if (src.length !== 4 || dst.length !== 4) {
    throw new Error('Exactly 4 point correspondences are required for homography.');
  }

  const A: number[][] = [];
  const b: number[] = [];

  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i];
    const { x: u, y: v } = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }

  const h = solveLinearSystem(A, b);
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

/**
 * Apply 3x3 homography matrix to a 2D point.
 */
export function applyHomography(H: Matrix3x3, p: Point2D): Point2D {
  const w = H[6] * p.x + H[7] * p.y + H[8];
  const safeW = Math.abs(w) < 1e-9 ? (w < 0 ? -1e-9 : 1e-9) : w;
  return {
    x: (H[0] * p.x + H[1] * p.y + H[2]) / safeW,
    y: (H[3] * p.x + H[4] * p.y + H[5]) / safeW,
  };
}

/**
 * Invert a 3x3 matrix analytically.
 */
export function invertMatrix3x3(m: Matrix3x3): Matrix3x3 {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const D = -(b * i - c * h);
  const E = a * i - c * g;
  const F = -(a * h - b * g);
  const G = b * f - c * e;
  const H = -(a * f - c * d);
  const I = a * e - b * d;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) {
    throw new Error('Singular matrix cannot be inverted.');
  }
  const invDet = 1 / det;
  return [
    A * invDet, D * invDet, G * invDet,
    B * invDet, E * invDet, H * invDet,
    C * invDet, F * invDet, I * invDet,
  ];
}

export interface PitchHomographyModel {
  /** Maps normalized image (x,y) on pitch plane -> real-world ground (x=lateral m, y=down-pitch m) */
  imgToWorld: Matrix3x3;
  /** Maps real-world ground (x=lateral m, y=down-pitch m) -> normalized image (x,y) */
  worldToImg: Matrix3x3;
  /** Pitch configuration used to build this model */
  pitchConfig: PitchConfig;
  /** Down-pitch world Y coordinate (meters) corresponding to the near calibrated edge (0 in full mode, >0 in half-pitch mode) */
  visibleStartMeters: number;
  /** Calibration corners used to build this model */
  corners: CalibrationCorners;
  /** Apparent stump height in normalized image Y coordinates at striker's end */
  stumpImgHeightNorm: number;
  /** Vertical pixel scale (normalized img units per meter) at striker's crease */
  verticalScaleAtStriker: number;
  /** Approximate vertical scale ratio from bowler end to striker end */
  bowlerToStrikerScaleRatio: number;
  /** Camera viewing direction heuristic: +1 if striker is closer (bottom), -1 if striker is farther (top) */
  depthSign: 1 | -1;
}

/**
 * Construct a complete 2D-to-3D perspective pitch projection model from
 * the user's 4 pitch corners, striker stump markers, and real-world pitch distance.
 */
export function buildPitchHomography(
  corners: CalibrationCorners,
  pitchConfig: PitchConfig
): PitchHomographyModel {
  const halfW = pitchConfig.widthMeters / 2;
  const L = pitchConfig.lengthMeters;
  const isHalfPitch = pitchConfig.viewMode === 'half';
  const visibleFraction = Math.max(0.25, Math.min(0.95, pitchConfig.visibleFraction ?? 0.55));
  const visibleStartMeters = isHalfPitch ? L * (1 - visibleFraction) : 0;

  // Source image points (normalized 0..1)
  const src: Point2D[] = [
    corners.bowlerLeft,
    corners.bowlerRight,
    corners.strikerRight,
    corners.strikerLeft,
  ];

  // Destination world ground plane coordinates (meters)
  // x: lateral (-halfW = leg side for right-hander, +halfW = off side)
  // y: down-pitch (visibleStartMeters = near frame edge, L = striker popping crease)
  const dst: Point2D[] = [
    { x: -halfW, y: visibleStartMeters },
    { x: halfW, y: visibleStartMeters },
    { x: halfW, y: L },
    { x: -halfW, y: L },
  ];

  const imgToWorld = computeHomography(src, dst);
  const worldToImg = invertMatrix3x3(imgToWorld);

  const stumpImgHeightNorm = Math.max(
    0.02,
    Math.hypot(corners.stumpBase.x - corners.stumpTop.x, corners.stumpBase.y - corners.stumpTop.y)
  );
  const verticalScaleAtStriker = stumpImgHeightNorm / Math.max(0.2, pitchConfig.stumpHeightMeters);

  // Measure apparent pitch width at bowler's crease vs striker's crease to estimate perspective foreshortening
  const bowlerWidthImg = Math.hypot(
    corners.bowlerRight.x - corners.bowlerLeft.x,
    corners.bowlerRight.y - corners.bowlerLeft.y
  );
  const strikerWidthImg = Math.hypot(
    corners.strikerRight.x - corners.strikerLeft.x,
    corners.strikerRight.y - corners.strikerLeft.y
  );
  const bowlerToStrikerScaleRatio = Math.max(
    0.18,
    Math.min(5.0, bowlerWidthImg / Math.max(0.02, strikerWidthImg))
  );

  const bowlerMidY = (corners.bowlerLeft.y + corners.bowlerRight.y) * 0.5;
  const strikerMidY = (corners.strikerLeft.y + corners.strikerRight.y) * 0.5;
  const depthSign: 1 | -1 = strikerMidY >= bowlerMidY ? 1 : -1;

  return {
    imgToWorld,
    worldToImg,
    pitchConfig,
    visibleStartMeters,
    corners,
    stumpImgHeightNorm,
    verticalScaleAtStriker,
    bowlerToStrikerScaleRatio,
    depthSign,
  };
}

/**
 * Compute apparent vertical image scale (normalized img units per meter of height Z)
 * at a given down-pitch coordinate yMeters.
 */
export function getVerticalScaleAtDepth(model: PitchHomographyModel, yMeters: number): number {
  const span = Math.max(0.5, model.pitchConfig.lengthMeters - model.visibleStartMeters);
  const t = Math.max(0, Math.min(1.3, (yMeters - model.visibleStartMeters) / span));
  // Linear perspective interpolation between near calibrated edge and striker end
  const scaleFactor = model.bowlerToStrikerScaleRatio + (1 - model.bowlerToStrikerScaleRatio) * t;
  return model.verticalScaleAtStriker * Math.max(0.15, scaleFactor);
}

/**
 * Project a 3D world coordinate (x=lateral, y=down-pitch, z=height)
 * into normalized 2D image coordinates [0..1].
 */
export function project3DToImage(model: PitchHomographyModel, p: Point3D): Point2D {
  const groundPt = applyHomography(model.worldToImg, { x: p.x, y: p.y });
  const vScale = getVerticalScaleAtDepth(model, p.y);
  // Up in 3D (positive z) moves UP in image space (negative y)
  return {
    x: groundPt.x,
    y: groundPt.y - p.z * vScale,
  };
}

/**
 * Project a normalized 2D image point to the pitch ground plane (z = 0).
 */
export function imageToGroundWorld(model: PitchHomographyModel, p: Point2D): Point2D {
  return applyHomography(model.imgToWorld, p);
}

/**
 * Estimate 3D position from a normalized 2D image point given an estimated down-pitch depth yMeters.
 * Used during flight/height reconstruction after finding the ground-plane trajectory envelope.
 */
export function imageToWorldAtDepth(
  model: PitchHomographyModel,
  p: Point2D,
  yMeters: number
): Point3D {
  const groundCenter = applyHomography(model.worldToImg, { x: 0, y: yMeters });
  const vScale = getVerticalScaleAtDepth(model, yMeters);
  // Estimate height above ground plane at this depth yMeters
  const z = Math.max(0, (groundCenter.y - p.y) / Math.max(1e-5, vScale));

  // Estimate lateral x by projecting horizontal offset at same ground depth
  const leftPt = applyHomography(model.worldToImg, { x: -1, y: yMeters });
  const rightPt = applyHomography(model.worldToImg, { x: 1, y: yMeters });
  const pxPerMeterX = Math.max(1e-4, Math.abs(rightPt.x - leftPt.x) * 0.5);
  const x = (p.x - groundCenter.x) / pxPerMeterX * Math.sign(rightPt.x - leftPt.x || 1);

  return { x, y: yMeters, z };
}

/**
 * Estimate the expected pixel diameter of a cricket ball at a given normalized image Y coordinate.
 * Crucial for Stage 2 depth-aware geometric filtering to reject bats, limbs, insects, and noise.
 */
export function getExpectedBallDiameterPx(
  model: PitchHomographyModel,
  imgYNorm: number,
  frameWidthPx: number,
  frameHeightPx: number
): number {
  const ground = applyHomography(model.imgToWorld, { x: 0.5, y: imgYNorm });
  const clampedY = Math.max(
    -2,
    Math.min(model.pitchConfig.lengthMeters + 4, ground.y)
  );
  const vScale = getVerticalScaleAtDepth(model, clampedY);
  const diameterNorm = model.pitchConfig.ballDiameterMeters * vScale;
  const avgDim = (frameWidthPx + frameHeightPx) * 0.5;
  // Use frameHeight for vertical scale correspondence
  const px = diameterNorm * frameHeightPx;
  return Math.max(3, Math.min(avgDim * 0.14, px));
}

/**
 * Default realistic 4-point calibration trapezoid for a bowler's-end or behind-the-stumps view.
 * In Half Pitch mode, places the near edge at the bottom of frame (mid-pitch) and far edge at striker's crease.
 */
export function createDefaultCalibrationCorners(viewMode: 'full' | 'half' = 'full'): CalibrationCorners {
  if (viewMode === 'half') {
    return {
      bowlerLeft: { x: 0.14, y: 0.96 },
      bowlerRight: { x: 0.86, y: 0.96 },
      strikerRight: { x: 0.62, y: 0.48 },
      strikerLeft: { x: 0.38, y: 0.48 },
      stumpBase: { x: 0.50, y: 0.49 },
      stumpTop: { x: 0.50, y: 0.35 },
    };
  }
  return {
    bowlerLeft: { x: 0.24, y: 0.90 },
    bowlerRight: { x: 0.76, y: 0.90 },
    strikerRight: { x: 0.61, y: 0.44 },
    strikerLeft: { x: 0.39, y: 0.44 },
    stumpBase: { x: 0.50, y: 0.45 },
    stumpTop: { x: 0.50, y: 0.32 },
  };
}
