import { rgbaToGray } from './ballDetector';

export interface StabilizationResult {
  /** Stabilized output canvases (same dimensions as input) */
  frames: HTMLCanvasElement[];
  /** Per-frame applied translation offsets in pixels */
  offsets: Array<{ dx: number; dy: number }>;
  /** Maximum raw jitter magnitude detected in pixels */
  maxJitterPx: number;
  /** Average raw jitter magnitude detected in pixels */
  avgJitterPx: number;
  /** True if meaningful handheld shake was detected and corrected */
  appliedStabilization: boolean;
}

/**
 * Downsample a grayscale image by integer factor using simple box sampling.
 */
function downsampleGray(
  gray: Uint8Array,
  w: number,
  h: number,
  targetW: number,
  targetH: number
): Uint8Array {
  const out = new Uint8Array(targetW * targetH);
  const scaleX = w / targetW;
  const scaleY = h / targetH;
  for (let y = 0; y < targetH; y++) {
    const sy = Math.min(h - 1, Math.floor(y * scaleY));
    const srcRow = sy * w;
    const dstRow = y * targetW;
    for (let x = 0; x < targetW; x++) {
      const sx = Math.min(w - 1, Math.floor(x * scaleX));
      out[dstRow + x] = gray[srcRow + sx];
    }
  }
  return out;
}

/**
 * Robust Multi-Tile Median Translation Estimator.
 * Divides the frame into a 4x3 grid of tiles and computes the median shift across
 * stationary background tiles — completely immune to a giant bowler walking across
 * the foreground or a batsman swinging!
 */
function estimateGlobalTranslation(
  prevSmall: Uint8Array,
  currSmall: Uint8Array,
  sw: number,
  sh: number,
  maxRange = 8
): { dx: number; dy: number; confidence: number } {
  const cols = 4;
  const rows = 3;
  const pad = maxRange + 2;
  const usableW = sw - pad * 2;
  const usableH = sh - pad * 2;
  const tileW = Math.floor(usableW / cols);
  const tileH = Math.floor(usableH / rows);

  const dxs: number[] = [];
  const dys: number[] = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const tx0 = pad + c * tileW;
      const ty0 = pad + r * tileH;
      const tx1 = tx0 + tileW;
      const ty1 = ty0 + tileH;

      let bestDx = 0;
      let bestDy = 0;
      let bestSad = Infinity;
      let zeroSad = 0;

      for (let dy = -maxRange; dy <= maxRange; dy += 2) {
        for (let dx = -maxRange; dx <= maxRange; dx += 2) {
          let sad = 0;
          let cnt = 0;
          for (let y = ty0; y < ty1; y += 2) {
            const rowA = y * sw;
            const rowB = (y + dy) * sw;
            for (let x = tx0; x < tx1; x += 2) {
              sad += Math.abs(currSmall[rowB + x + dx] - prevSmall[rowA + x]);
              cnt++;
            }
          }
          const mean = cnt > 0 ? sad / cnt : Infinity;
          if (dx === 0 && dy === 0) zeroSad = mean;
          if (mean < bestSad) {
            bestSad = mean;
            bestDx = dx;
            bestDy = dy;
          }
        }
      }

      // Fine 1px refinement around coarse tile optimum
      let fDx = bestDx;
      let fDy = bestDy;
      let fSad = bestSad;
      for (let dy = bestDy - 1; dy <= bestDy + 1; dy++) {
        for (let dx = bestDx - 1; dx <= bestDx + 1; dx++) {
          if (Math.abs(dx) > maxRange || Math.abs(dy) > maxRange) continue;
          let sad = 0;
          let cnt = 0;
          for (let y = ty0; y < ty1; y += 2) {
            const rowA = y * sw;
            const rowB = (y + dy) * sw;
            for (let x = tx0; x < tx1; x += 2) {
              sad += Math.abs(currSmall[rowB + x + dx] - prevSmall[rowA + x]);
              cnt++;
            }
          }
          const mean = cnt > 0 ? sad / cnt : Infinity;
          if (mean < fSad) {
            fSad = mean;
            fDx = dx;
            fDy = dy;
          }
        }
      }

      if (zeroSad - fSad > 0.6) {
        dxs.push(fDx);
        dys.push(fDy);
      } else {
        dxs.push(0);
        dys.push(0);
      }
    }
  }

  const sortedX = [...dxs].sort((a, b) => a - b);
  const sortedY = [...dys].sort((a, b) => a - b);
  const medX = sortedX[Math.floor(sortedX.length / 2)];
  const medY = sortedY[Math.floor(sortedY.length / 2)];

  // Require consensus among at least half of background tiles
  let agree = 0;
  for (let i = 0; i < dxs.length; i++) {
    if (Math.abs(dxs[i] - medX) <= 1 && Math.abs(dys[i] - medY) <= 1) agree++;
  }
  const confidence = agree >= 7 ? agree / dxs.length : 0;
  return { dx: medX, dy: medY, confidence };
}

/**
 * Stabilize a sequence of extracted video frames shot by a handheld human camera.
 *
 * Pipeline:
 * 1. Compute frame-to-frame global translation using coarse-to-fine block matching.
 * 2. Accumulate raw camera trajectory (cx, cy).
 * 3. Smooth the camera trajectory with a weighted moving average (cancels high-frequency
 *    hand tremor while preserving intentional slow panning).
 * 4. Apply the compensation warp (smooth - raw) to each frame with subtle zoom-crop
 *    (1.04x–1.08x max) so zero black edges flicker during playback.
 */
export function stabilizeFrames(
  inputFrames: HTMLCanvasElement[],
  onProgress?: (fraction: number) => void
): StabilizationResult {
  if (inputFrames.length < 3) {
    return {
      frames: inputFrames,
      offsets: inputFrames.map(() => ({ dx: 0, dy: 0 })),
      maxJitterPx: 0,
      avgJitterPx: 0,
      appliedStabilization: false,
    };
  }

  const width = inputFrames[0].width;
  const height = inputFrames[0].height;

  // Use a compact 160x90 proxy resolution for blazing-fast matching on mobile
  const sw = 160;
  const sh = Math.max(90, Math.round((height / Math.max(1, width)) * sw));
  const scaleToFullX = width / sw;
  const scaleToFullY = height / sh;

  const proxy = document.createElement('canvas');
  proxy.width = sw;
  proxy.height = sh;
  const pCtx = proxy.getContext('2d', { willReadFrequently: true });
  if (!pCtx) {
    return {
      frames: inputFrames,
      offsets: inputFrames.map(() => ({ dx: 0, dy: 0 })),
      maxJitterPx: 0,
      avgJitterPx: 0,
      appliedStabilization: false,
    };
  }

  // Pass 1: Extract small grayscale frames & compute cumulative camera motion
  const cumX = new Float32Array(inputFrames.length);
  const cumY = new Float32Array(inputFrames.length);
  let prevSmall: Uint8Array | null = null;
  let maxJitterPx = 0;
  let sumJitterPx = 0;

  for (let i = 0; i < inputFrames.length; i++) {
    pCtx.drawImage(inputFrames[i], 0, 0, sw, sh);
    const img = pCtx.getImageData(0, 0, sw, sh);
    const gray = rgbaToGray(img.data);
    const small = gray.length === sw * sh ? gray : downsampleGray(gray, sw, sh, sw, sh);

    if (i > 0 && prevSmall) {
      const est = estimateGlobalTranslation(prevSmall, small, sw, sh, 12);
      // Gate noisy low-confidence jumps (e.g., sudden player crossing frame)
      const dxFull = est.confidence > 0.08 ? est.dx * scaleToFullX : 0;
      const dyFull = est.confidence > 0.08 ? est.dy * scaleToFullY : 0;
      const mag = Math.hypot(dxFull, dyFull);
      if (mag > maxJitterPx) maxJitterPx = mag;
      sumJitterPx += mag;
      cumX[i] = cumX[i - 1] + dxFull;
      cumY[i] = cumY[i - 1] + dyFull;
    }
    prevSmall = small;
    onProgress?.((i + 1) / (inputFrames.length * 2));
  }

  const avgJitterPx = sumJitterPx / Math.max(1, inputFrames.length - 1);

  // If video is already rock-steady (tripod or synthetic demo), skip warping to keep pixels crisp
  if (maxJitterPx < 1.8) {
    return {
      frames: inputFrames,
      offsets: inputFrames.map(() => ({ dx: 0, dy: 0 })),
      maxJitterPx,
      avgJitterPx,
      appliedStabilization: false,
    };
  }

  // Pass 2: Gaussian-weighted trajectory smoothing (cancels hand tremor)
  const radius = Math.min(6, Math.floor(inputFrames.length / 4));
  const offsets: Array<{ dx: number; dy: number }> = [];
  let maxCorrection = 0;

  for (let i = 0; i < inputFrames.length; i++) {
    let sumW = 0;
    let smoothX = 0;
    let smoothY = 0;
    for (let k = -radius; k <= radius; k++) {
      const j = Math.max(0, Math.min(inputFrames.length - 1, i + k));
      const w = Math.exp(-(k * k) / (2 * 2.6 * 2.6));
      smoothX += cumX[j] * w;
      smoothY += cumY[j] * w;
      sumW += w;
    }
    smoothX /= sumW;
    smoothY /= sumW;

    // Clamp correction so extreme pans never clip heavily
    const maxShiftX = width * 0.06;
    const maxShiftY = height * 0.06;
    const corrX = Math.max(-maxShiftX, Math.min(maxShiftX, smoothX - cumX[i]));
    const corrY = Math.max(-maxShiftY, Math.min(maxShiftY, smoothY - cumY[i]));
    const mag = Math.hypot(corrX, corrY);
    if (mag > maxCorrection) maxCorrection = mag;
    offsets.push({ dx: corrX, dy: corrY });
  }

  // Subtle zoom factor so edge borders never reveal black pixels
  const zoom = 1 + Math.min(0.11, (maxCorrection * 2.2) / Math.max(1, Math.min(width, height)));

  // Pass 3: Render stabilized frames
  const stabilized: HTMLCanvasElement[] = [];
  for (let i = 0; i < inputFrames.length; i++) {
    const out = document.createElement('canvas');
    out.width = width;
    out.height = height;
    const ctx = out.getContext('2d');
    if (ctx) {
      const { dx, dy } = offsets[i];
      ctx.fillStyle = '#070b12';
      ctx.fillRect(0, 0, width, height);
      ctx.save();
      ctx.translate(width * 0.5 + dx, height * 0.5 + dy);
      ctx.scale(zoom, zoom);
      ctx.drawImage(inputFrames[i], -width * 0.5, -height * 0.5, width, height);
      ctx.restore();
    }
    stabilized.push(out);
    onProgress?.(0.5 + (i + 1) / (inputFrames.length * 2));
  }

  return {
    frames: stabilized,
    offsets,
    maxJitterPx,
    avgJitterPx,
    appliedStabilization: true,
  };
}
