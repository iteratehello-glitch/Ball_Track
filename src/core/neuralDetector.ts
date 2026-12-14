import type { CalibrationCorners, ColorLockProfile } from '../types/cricket';
import { computeColorSimilarity } from './ballDetector';
import { clamp } from './units';

export interface NeuralBox {
  xMin: number; // normalized [0..1]
  yMin: number;
  xMax: number;
  yMax: number;
  xCenter: number;
  yCenter: number;
  score: number;
  label: string;
}

export interface FrameNeuralResult {
  frameIndex: number;
  balls: NeuralBox[];
  persons: NeuralBox[];
}

interface CocoPrediction {
  bbox: [number, number, number, number]; // [x, y, width, height]
  class: string;
  score: number;
}

interface CocoModelLike {
  detect: (
    img: HTMLCanvasElement,
    maxNumBoxes?: number,
    minScore?: number
  ) => Promise<CocoPrediction[]>;
}

let modelPromise: Promise<CocoModelLike | null> | null = null;

/**
 * Lazy-load TensorFlow.js + COCO-SSD (mobilenet_v2) strictly client-side on WebGL/CPU.
 * Cached across deliveries so subsequent runs start instantaneously.
 */
export async function loadNeuralVisionModel(): Promise<CocoModelLike | null> {
  if (modelPromise) return modelPromise;

  modelPromise = (async () => {
    try {
      const tf = await import('@tensorflow/tfjs');
      try {
        await tf.setBackend('webgl');
      } catch {
        await tf.setBackend('cpu');
      }
      await tf.ready();

      const cocoSsd = await import('@tensorflow-models/coco-ssd');
      const model = await cocoSsd.load({ base: 'mobilenet_v2' });
      return model as unknown as CocoModelLike;
    } catch {
      return null;
    }
  })();

  return modelPromise;
}

/**
 * Sample average color inside a small central box of a neural candidate to verify
 * consistency with user-locked ball color when available.
 */
function sampleBoxColorScore(
  ctx: CanvasRenderingContext2D,
  xPx: number,
  yPx: number,
  colorLock: ColorLockProfile | null
): number {
  if (!colorLock || !colorLock.enabled) return 0.9;
  try {
    const img = ctx.getImageData(Math.max(0, Math.round(xPx - 1)), Math.max(0, Math.round(yPx - 1)), 3, 3);
    let r = 0, g = 0, b = 0, cnt = 0;
    for (let i = 0; i < img.data.length; i += 4) {
      r += img.data[i];
      g += img.data[i + 1];
      b += img.data[i + 2];
      cnt++;
    }
    if (cnt === 0) return 0.8;
    return computeColorSimilarity(r / cnt, g / cnt, b / cnt, colorLock);
  } catch {
    return 0.85;
  }
}

/**
 * Run SAHI-style (Sliced Aided Hyper Inference) Neural Detection on extracted frames:
 *   1. Full-frame pass detects ALL `person` instances (bowler + batsman + fielders)
 *      plus obvious `sports ball` detections.
 *   2. Zoomed pitch-corridor tile crops (~2.4x magnification) detect tiny 10-18px
 *      cricket balls that standard single-shot CNNs otherwise miss!
 */
export async function runNeuralDetectionOverFrames(
  frames: HTMLCanvasElement[],
  corners: CalibrationCorners,
  colorLock: ColorLockProfile | null,
  onProgress?: (fraction: number) => void
): Promise<{
  available: boolean;
  perFrame: FrameNeuralResult[];
  totalBallsFound: number;
  totalPersonsFound: number;
}> {
  const model = await loadNeuralVisionModel();
  if (!model || frames.length === 0) {
    return {
      available: false,
      perFrame: [],
      totalBallsFound: 0,
      totalPersonsFound: 0,
    };
  }

  const w = frames[0].width;
  const h = frames[0].height;

  // Compute pitch-corridor zoom tiles for SAHI small-ball detection
  const minLeft = Math.min(corners.strikerLeft.x, corners.bowlerLeft.x);
  const maxRight = Math.max(corners.strikerRight.x, corners.bowlerRight.x);
  const farY = Math.min(corners.strikerLeft.y, corners.strikerRight.y);
  const nearY = Math.max(corners.bowlerLeft.y, corners.bowlerRight.y);
  const spanX = Math.max(0.24, maxRight - minLeft);
  const spanY = Math.max(0.2, nearY - farY);

  // Define 2 overlapping zoomed tiles covering flight + pitch surface
  const tileRects = [
    // Upper/mid flight + batsman zone
    {
      sx: clamp(minLeft - spanX * 0.15, 0, 0.55) * w,
      sy: clamp(corners.stumpTop.y - spanY * 0.75, 0, 0.55) * h,
      sw: clamp(spanX * 1.3, 0.35, 0.85) * w,
      sh: clamp(spanY * 1.1, 0.35, 0.75) * h,
    },
    // Pitch bounce + lower flight zone
    {
      sx: clamp(minLeft - spanX * 0.15, 0, 0.55) * w,
      sy: clamp(farY - 0.12, 0, 0.6) * h,
      sw: clamp(spanX * 1.3, 0.35, 0.85) * w,
      sh: clamp(nearY - farY + 0.18, 0.35, 0.8) * h,
    },
  ];

  const tileCanvas = document.createElement('canvas');
  tileCanvas.width = 320;
  tileCanvas.height = 320;
  const tileCtx = tileCanvas.getContext('2d', { willReadFrequently: true });

  const fullCopy = document.createElement('canvas');
  fullCopy.width = w;
  fullCopy.height = h;
  const fullCtx = fullCopy.getContext('2d', { willReadFrequently: true });

  const perFrame: FrameNeuralResult[] = [];
  let totalBallsFound = 0;
  let totalPersonsFound = 0;

  // Adaptive stride so long 120-frame clips stay crisp and fast (~2-3s on mobile WebGL)
  const personStride = frames.length > 60 ? 3 : 2;
  const ballStride = frames.length > 75 ? 2 : 1;
  let lastPersons: NeuralBox[] = [];

  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    const balls: NeuralBox[] = [];
    let persons = lastPersons;

    if (fullCtx) {
      fullCtx.drawImage(frame, 0, 0, w, h);
    }

    // 1. Full-frame pass for People + large/close balls
    if (i % personStride === 0 || i === 0 || i === frames.length - 1) {
      const preds = await model.detect(frame, 14, 0.26);
      const nextPersons: NeuralBox[] = [];
      for (const p of preds) {
        const [bx, by, bw, bh] = p.bbox;
        if (p.class === 'person') {
          nextPersons.push({
            xMin: clamp(bx / w, 0, 1),
            yMin: clamp(by / h, 0, 1),
            xMax: clamp((bx + bw) / w, 0, 1),
            yMax: clamp((by + bh) / h, 0, 1),
            xCenter: clamp((bx + bw * 0.5) / w, 0, 1),
            yCenter: clamp((by + bh * 0.5) / h, 0, 1),
            score: p.score,
            label: 'person',
          });
        } else if (p.class === 'sports ball' && bw < w * 0.14 && bh < h * 0.18) {
          const cx = bx + bw * 0.5;
          const cy = by + bh * 0.5;
          const cBoost = fullCtx ? sampleBoxColorScore(fullCtx, cx, cy, colorLock) : 0.9;
          balls.push({
            xMin: clamp(bx / w, 0, 1),
            yMin: clamp(by / h, 0, 1),
            xMax: clamp((bx + bw) / w, 0, 1),
            yMax: clamp((by + bh) / h, 0, 1),
            xCenter: clamp(cx / w, 0, 1),
            yCenter: clamp(cy / h, 0, 1),
            score: Math.min(1, p.score * 0.85 + cBoost * 0.25),
            label: 'sports ball',
          });
        }
      }
      persons = nextPersons;
      lastPersons = nextPersons;
      totalPersonsFound += persons.length;
    }

    // 2. Zoomed SAHI pitch-corridor tile pass for small/distant balls
    if (tileCtx && (i % ballStride === 0 || i === frames.length - 1)) {
      for (const rect of tileRects) {
        const sx = Math.max(0, Math.min(w - 40, rect.sx));
        const sy = Math.max(0, Math.min(h - 40, rect.sy));
        const sw = Math.max(40, Math.min(w - sx, rect.sw));
        const sh = Math.max(40, Math.min(h - sy, rect.sh));

        tileCtx.clearRect(0, 0, 320, 320);
        tileCtx.drawImage(frame, sx, sy, sw, sh, 0, 0, 320, 320);

        const tilePreds = await model.detect(tileCanvas, 6, 0.18);
        for (const p of tilePreds) {
          if (p.class !== 'sports ball') continue;
          const [tx, ty, tw, th] = p.bbox;
          // Reject giant false positives (helmets/pads zoomed in)
          if (tw > 95 || th > 95) continue;

          const origX = sx + (tx / 320) * sw;
          const origY = sy + (ty / 320) * sh;
          const origW = (tw / 320) * sw;
          const origH = (th / 320) * sh;
          const cx = origX + origW * 0.5;
          const cy = origY + origH * 0.5;

          const normX = clamp(cx / w, 0, 1);
          const normY = clamp(cy / h, 0, 1);

          // Deduplicate against full-frame or overlapping tile detections
          const alreadyExists = balls.some(
            (b) => Math.hypot(b.xCenter - normX, b.yCenter - normY) < 0.03
          );
          if (alreadyExists) continue;

          const cBoost = fullCtx ? sampleBoxColorScore(fullCtx, cx, cy, colorLock) : 0.9;
          balls.push({
            xMin: clamp(origX / w, 0, 1),
            yMin: clamp(origY / h, 0, 1),
            xMax: clamp((origX + origW) / w, 0, 1),
            yMax: clamp((origY + origH) / h, 0, 1),
            xCenter: normX,
            yCenter: normY,
            score: Math.min(1, p.score * 0.9 + cBoost * 0.25),
            label: 'sports ball (SAHI)',
          });
        }
      }
    }

    totalBallsFound += balls.length;
    perFrame.push({ frameIndex: i, balls, persons });
    onProgress?.((i + 1) / frames.length);

    // Yield periodically to keep mobile UI responsive at 60fps
    if (i % 3 === 0) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  return {
    available: true,
    perFrame,
    totalBallsFound,
    totalPersonsFound,
  };
}
