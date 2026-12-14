export type WorkflowStep = 1 | 2 | 3 | 4;

export type AppMode = 'no-batsman' | 'batsman';

export type InputSource = 'camera' | 'upload' | 'demo-lbw' | 'demo-nobat';

export type DistanceUnit = 'm' | 'yd' | 'ft';

export type SpeedUnit = 'kmh' | 'mph';

export interface Point2D {
  x: number; // normalized [0, 1] relative to video/canvas frame width
  y: number; // normalized [0, 1] relative to video/canvas frame height
}

export interface Point3D {
  x: number; // lateral meters: 0 = center of stumps, + = off side (right-hander), - = leg side
  y: number; // down-pitch meters: 0 = bowler popping crease, pitchLength = striker popping crease
  z: number; // vertical meters above pitch surface: 0 = ground, + = up
}

export type PitchViewMode = 'full' | 'half';

export interface PitchConfig {
  /** Exact full distance between bowler's popping crease and striker's popping crease in meters */
  lengthMeters: number;
  /** Standard cricket pitch width between return creases (~3.05m / 10ft) */
  widthMeters: number;
  /** Stump height in meters (standard 0.711m / 28 in) */
  stumpHeightMeters: number;
  /** Total width across all 3 stumps in meters (standard 0.2286m / 9 in) */
  stumpWidthMeters: number;
  /** Ball diameter in meters (standard leather 0.072m / tennis ~0.067m) */
  ballDiameterMeters: number;
  /** Display unit for pitch distance */
  unit: DistanceUnit;
  /** Optional preset label */
  presetName: string;
  /** 'full' = both creases visible, 'half' = bowling wickets off-screen (release + striker visible) */
  viewMode?: PitchViewMode;
  /** When viewMode === 'half', fraction of full pitch visible from near frame edge to striker crease (0.25..0.90) */
  visibleFraction?: number;
}

export interface CalibrationCorners {
  /** Bowler's popping crease left corner (normalized [0..1]) */
  bowlerLeft: Point2D;
  /** Bowler's popping crease right corner (normalized [0..1]) */
  bowlerRight: Point2D;
  /** Striker's popping crease right corner (normalized [0..1]) */
  strikerRight: Point2D;
  /** Striker's popping crease left corner (normalized [0..1]) */
  strikerLeft: Point2D;
  /** Striker's middle stump base (normalized [0..1]) */
  stumpBase: Point2D;
  /** Striker's middle stump top (normalized [0..1]) */
  stumpTop: Point2D;
}

export interface CalibrationProfile {
  id: string;
  name: string;
  createdAt: number;
  pitchConfig: PitchConfig;
  corners: CalibrationCorners;
}

export interface ColorLockProfile {
  enabled: boolean;
  h: number; // 0-360
  s: number; // 0-1
  v: number; // 0-1
  r: number; // 0-255
  g: number; // 0-255
  b: number; // 0-255
}

export interface BallCandidate {
  x: number; // normalized [0..1]
  y: number; // normalized [0..1]
  areaPx: number;
  widthPx: number;
  heightPx: number;
  circularity: number;
  aspectRatio: number;
  orientationRad: number;
  motionEnergy: number;
  colorScore: number; // 0..1 soft confidence
  expectedDiameterPx: number;
  score: number;
  meanR?: number;
  meanG?: number;
  meanB?: number;
}

export type BallPhase =
  | 'pre-release'
  | 'release'
  | 'flight'
  | 'bounce'
  | 'post-bounce'
  | 'impact'
  | 'post-impact';

export interface TrackingPoint {
  frameIndex: number;
  timestampSec: number;
  /** Normalized 2D image coordinates */
  x2d: number;
  y2d: number;
  /** Estimated 3D real-world pitch coordinates in meters */
  pos3d: Point3D;
  /** Estimated 3D velocity in m/s */
  vel3d: Point3D;
  confidence: number;
  phase: BallPhase;
  /** True if user manually pinned or adjusted this point */
  isManual: boolean;
  /** True if occluded and interpolated by Kalman/spline */
  isInterpolated: boolean;
  /** Optional detected diameter in pixels at detection resolution */
  radiusPx: number;
}

export interface BatsmanCorridor {
  /** Normalized 2D bounding box around striker's legs/pads */
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  /** Confidence of pose detection [0..1] */
  confidence: number;
  /** Whether this came from MediaPipe Pose or kinematic fallback */
  source: 'mediapipe' | 'silhouette' | 'calibrated';
  /** Optional keypoint coordinates (normalized [0..1]) */
  keypoints?: Array<{ name: string; x: number; y: number; score: number }>;
}

export type LengthZone = 'Full Toss' | 'Yorker' | 'Full' | 'Good Length' | 'Short';
export type LineZone =
  | 'Wide Outside Off'
  | 'Outside Off'
  | 'Off Stump'
  | 'Middle'
  | 'Leg Stump'
  | 'Down Leg';

export type SwingLabel = 'Inswing' | 'Outswing' | 'Straight';
export type TurnLabel = 'Off-Break' | 'Leg-Break' | 'Seam In' | 'Seam Out' | 'Straight';

export interface DeliveryTelemetry {
  releaseFrameIndex: number;
  bounceFrameIndex: number | null;
  impactFrameIndex: number | null;
  releasePos: Point3D;
  bouncePos: Point3D | null;
  impactPos: Point3D | null;
  stumpPlanePos: Point3D | null;

  /** Release speed in km/h */
  releaseSpeedKmh: number;
  /** Average speed across the configured pitch length in km/h */
  avgSpeedKmh: number;
  /** Post-bounce speed off the pitch in km/h */
  postBounceSpeedKmh: number;

  /** Pre-bounce lateral swing in cm and degrees */
  swingCm: number;
  swingDeg: number;
  swingLabel: SwingLabel;

  /** Post-bounce spin/seam deviation in cm and degrees */
  turnCm: number;
  turnDeg: number;
  turnLabel: TurnLabel;

  /** Bounce peak height and height at batting crease in meters */
  peakPostBounceHeightM: number;
  heightAtCreaseM: number;

  /** Adaptive pitch map zone classifications */
  lengthZone: LengthZone;
  lineZone: LineZone;
  /** Distance of bounce from striker's popping crease in meters */
  bounceFromStrikerM: number;
  /** Projected points from impact/post-bounce to past the stumps */
  projectedPath3d: Point3D[];
  /** Projected 2D normalized coordinates corresponding to projectedPath3d */
  projectedPath2d: Point2D[];
  /** Whether ball hits calibrated stump box (for No Batsman Mode summary) */
  hitsStumpsNoBat: 'Hitting' | "Umpire's Call" | 'Missing';
  /** Total flight duration from release to stumps in seconds */
  flightDurationSec: number;
}

export type DRSPitchingVerdict = 'Outside Off' | 'In Line' | 'Outside Leg';
export type DRSImpactVerdict = 'In Line' | "Umpire's Call" | 'Outside Off' | 'Outside Leg';
export type DRSWicketsVerdict = 'Hitting' | "Umpire's Call" | 'Missing';
export type DRSFinalVerdict = 'OUT' | 'NOT OUT' | "UMPIRE'S CALL";

export interface LBWVerdict {
  pitching: DRSPitchingVerdict;
  impact: DRSImpactVerdict;
  wickets: DRSWicketsVerdict;
  finalVerdict: DRSFinalVerdict;
  reason: string;
  shotOffered: boolean;
  batInvolved: boolean;
  impactPos: Point3D | null;
  stumpHitPos: Point3D | null;
  /** Fractional overlap with stumps (0..1) */
  stumpOverlapRatio: number;
  /** Distance outside/inside stump center in cm */
  pitchingOffsetCm: number;
  impactOffsetCm: number;
  /** Height at stump plane in cm */
  stumpHeightCm: number;
}

export interface VideoFrameSource {
  id: string;
  label: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  frameCount: number;
  /** Optional object URL for uploaded video playback */
  objectUrl?: string;
  /** True when synthetic demo frames are pre-rendered */
  isDemo: boolean;
  /** Optional frame bitmaps / canvases (used for Demo Mode and extracted clips) */
  frames?: HTMLCanvasElement[];
}

export interface DeliveryRecord {
  id: string;
  createdAt: number;
  label: string;
  mode: AppMode;
  pitchConfig: PitchConfig;
  telemetry: DeliveryTelemetry;
  lbwVerdict: LBWVerdict | null;
  trackPoints: TrackingPoint[];
}

export interface CameraShakeMetrics {
  magnitudePx: number;
  dxPx: number;
  dyPx: number;
  isShaky: boolean;
}
