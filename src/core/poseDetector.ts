import type { BatsmanCorridor, CalibrationCorners } from '../types/cricket';
import { clamp } from './units';

/**
 * Compute default calibrated striker leg/pad corridor from the pitch stump alignment markers.
 * Used immediately offline and as a ROI crop prior for MediaPipe Pose.
 */
export function buildCalibratedCorridor(corners: CalibrationCorners): BatsmanCorridor {
  const stumpH = Math.max(0.08, Math.abs(corners.stumpBase.y - corners.stumpTop.y));
  const cx = corners.stumpBase.x;
  const halfW = stumpH * 0.42;
  return {
    xMin: clamp(cx - halfW * 1.15, 0, 1),
    xMax: clamp(cx + halfW * 1.35, 0, 1),
    yMin: clamp(corners.stumpTop.y - stumpH * 0.08, 0, 1),
    yMax: clamp(corners.stumpBase.y + stumpH * 0.08, 0, 1),
    confidence: 0.65,
    source: 'calibrated',
  };
}

/**
 * Fast client-side silhouette/vertical-edge detector inside the striker's crease ROI
 * to detect batsman pad/leg presence without requiring network access.
 */
export function detectBatsmanSilhouetteCorridor(
  canvas: HTMLCanvasElement,
  corners: CalibrationCorners
): BatsmanCorridor {
  const fallback = buildCalibratedCorridor(corners);
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return fallback;

    const w = canvas.width;
    const h = canvas.height;
    const stumpH = Math.max(0.08, Math.abs(corners.stumpBase.y - corners.stumpTop.y));
    const roiX = Math.max(0, Math.floor((corners.stumpBase.x - stumpH * 0.9) * w));
    const roiY = Math.max(0, Math.floor((corners.stumpTop.y - stumpH * 0.4) * h));
    const roiW = Math.min(w - roiX, Math.max(12, Math.floor(stumpH * 1.8 * w)));
    const roiH = Math.min(h - roiY, Math.max(16, Math.floor(stumpH * 1.5 * h)));

    const img = ctx.getImageData(roiX, roiY, roiW, roiH);
    const data = img.data;

    // Detect high-contrast vertical/pad edges inside striker ROI
    const colEnergy = new Float32Array(roiW);
    for (let y = 1; y < roiH - 1; y++) {
      const row = y * roiW * 4;
      for (let x = 1; x < roiW - 1; x++) {
        const i = row + x * 4;
        const lumL = data[i - 4] * 0.299 + data[i - 3] * 0.587 + data[i - 2] * 0.114;
        const lumR = data[i + 4] * 0.299 + data[i + 5] * 0.587 + data[i + 6] * 0.114;
        colEnergy[x] += Math.abs(lumR - lumL);
      }
    }

    let maxE = 0;
    for (let x = 0; x < roiW; x++) if (colEnergy[x] > maxE) maxE = colEnergy[x];
    if (maxE < roiH * 8) return fallback;

    let leftCol = roiW;
    let rightCol = 0;
    const thresh = maxE * 0.45;
    for (let x = 0; x < roiW; x++) {
      if (colEnergy[x] >= thresh) {
        if (x < leftCol) leftCol = x;
        if (x > rightCol) rightCol = x;
      }
    }

    if (rightCol - leftCol < 4) return fallback;

    return {
      xMin: clamp((roiX + leftCol) / w, 0, 1),
      xMax: clamp((roiX + rightCol) / w, 0, 1),
      yMin: clamp(corners.stumpTop.y - stumpH * 0.05, 0, 1),
      yMax: clamp(corners.stumpBase.y + stumpH * 0.05, 0, 1),
      confidence: 0.82,
      source: 'silhouette',
    };
  } catch {
    return fallback;
  }
}

// Lazy singleton for optional MediaPipe PoseLandmarker loaded strictly in Batsman Mode
let mpLandmarkerPromise: Promise<unknown | null> | null = null;

async function getMediaPipePoseLandmarker(): Promise<{
  detect: (source: HTMLCanvasElement | HTMLVideoElement) => {
    landmarks?: Array<Array<{ x: number; y: number; z: number; visibility?: number }>>;
  };
} | null> {
  if (mpLandmarkerPromise) {
    return (await mpLandmarkerPromise) as {
      detect: (source: HTMLCanvasElement | HTMLVideoElement) => {
        landmarks?: Array<Array<{ x: number; y: number; z: number; visibility?: number }>>;
      };
    } | null;
  }

  mpLandmarkerPromise = (async () => {
    try {
      const vision = await import('@mediapipe/tasks-vision');
      const fileset = await vision.FilesetResolver.forVisionTasks(
        'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/wasm'
      );
      const landmarker = await vision.PoseLandmarker.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath:
            'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
          delegate: 'CPU',
        },
        runningMode: 'IMAGE',
        numPoses: 1,
      });
      return landmarker;
    } catch {
      // Gracefully fall back offline when CDN WASM/model is unreachable
      return null;
    }
  })();

  return (await mpLandmarkerPromise) as {
    detect: (source: HTMLCanvasElement | HTMLVideoElement) => {
      landmarks?: Array<Array<{ x: number; y: number; z: number; visibility?: number }>>;
    };
  } | null;
}

/**
 * Detect batsman's legs/pads corridor using MediaPipe Pose Lite when available,
 * with automatic fast silhouette/calibrated fallback for offline mobile usage.
 */
export async function detectBatsmanPads(
  sourceCanvas: HTMLCanvasElement,
  corners: CalibrationCorners,
  useMediaPipe = true
): Promise<BatsmanCorridor> {
  if (useMediaPipe && typeof navigator !== 'undefined' && navigator.onLine) {
    try {
      const landmarker = await getMediaPipePoseLandmarker();
      if (landmarker) {
        const res = landmarker.detect(sourceCanvas);
        const lm = res?.landmarks?.[0];
        if (lm && lm.length >= 29) {
          // MediaPipe indices: 23/24 hips, 25/26 knees, 27/28 ankles
          const legIndices = [25, 26, 27, 28];
          const names: Record<number, string> = {
            25: 'left_knee',
            26: 'right_knee',
            27: 'left_ankle',
            28: 'right_ankle',
          };
          const keypoints = legIndices.map((idx) => ({
            name: names[idx],
            x: lm[idx].x,
            y: lm[idx].y,
            score: lm[idx].visibility ?? 0.7,
          }));
          const xs = keypoints.map((k) => k.x);
          const ys = keypoints.map((k) => k.y);
          const padX = 0.03;
          const padY = 0.025;
          return {
            xMin: clamp(Math.min(...xs) - padX, 0, 1),
            xMax: clamp(Math.max(...xs) + padX, 0, 1),
            yMin: clamp(Math.min(...ys) - padY, 0, 1),
            yMax: clamp(Math.max(...ys) + padY, 0, 1),
            confidence: Math.min(1, keypoints.reduce((a, b) => a + b.score, 0) / keypoints.length),
            source: 'mediapipe',
            keypoints,
          };
        }
      }
    } catch {
      // Fall through to local silhouette detector
    }
  }

  return detectBatsmanSilhouetteCorridor(sourceCanvas, corners);
}
