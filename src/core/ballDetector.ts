import type {
  BallCandidate,
  CameraShakeMetrics,
  ColorLockProfile,
} from '../types/cricket';
import { getExpectedBallDiameterPx, type PitchHomographyModel } from './homography';

/**
 * Convert RGB [0..255] to HSV (h: 0..360, s: 0..1, v: 0..1).
 */
export function rgbToHsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return { h, s, v: max };
}

/**
 * Soft color confidence similarity between a candidate RGB sample and a locked ball color profile.
 * Never returns 0 (hard failure) so shifting shadows/lighting won't break tracking.
 */
export function computeColorSimilarity(
  r: number,
  g: number,
  b: number,
  profile: ColorLockProfile | null
): number {
  if (!profile || !profile.enabled) return 0.7;
  const hsv = rgbToHsv(r, g, b);
  // Circular hue distance [0..180]
  let dh = Math.abs(hsv.h - profile.h);
  if (dh > 180) dh = 360 - dh;
  const hueSim = Math.exp(-(dh * dh) / (2 * 28 * 28));
  const satSim = Math.exp(-Math.pow(hsv.s - profile.s, 2) / (2 * 0.35 * 0.35));
  const valSim = Math.exp(-Math.pow(hsv.v - profile.v, 2) / (2 * 0.42 * 0.42));
  // Weighted soft similarity mapped to [0.15, 1.0]
  const raw = profile.s < 0.2 ? 0.2 * hueSim + 0.3 * satSim + 0.5 * valSim : 0.62 * hueSim + 0.2 * satSim + 0.18 * valSim;
  return 0.15 + 0.85 * Math.max(0, Math.min(1, raw));
}

/**
 * Lightweight frame-to-frame global translation / shake estimator using a
 * coarse luminance grid gradient match (fast enough for mobile 60fps in a Web Worker).
 */
export function estimateCameraShake(
  prevGray: Uint8Array,
  currGray: Uint8Array,
  width: number,
  height: number
): CameraShakeMetrics {
  const maxShift = 4;
  const step = 12;
  let bestDx = 0;
  let bestDy = 0;
  let bestSad = Infinity;
  let zeroSad = 0;

  for (let dy = -maxShift; dy <= maxShift; dy += 2) {
    for (let dx = -maxShift; dx <= maxShift; dx += 2) {
      let sad = 0;
      let count = 0;
      for (let y = 16; y < height - 16; y += step) {
        const py = y + dy;
        const rowA = y * width;
        const rowB = py * width;
        for (let x = 16; x < width - 16; x += step) {
          sad += Math.abs(currGray[rowA + x] - prevGray[rowB + x + dx]);
          count++;
        }
      }
      const meanSad = count > 0 ? sad / count : Infinity;
      if (dx === 0 && dy === 0) zeroSad = meanSad;
      if (meanSad < bestSad) {
        bestSad = meanSad;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  // Only treat shift as real shake if it meaningfully improves alignment
  const improvement = zeroSad - bestSad;
  const dxPx = improvement > 1.2 ? bestDx : 0;
  const dyPx = improvement > 1.2 ? bestDy : 0;
  const magnitudePx = Math.hypot(dxPx, dyPx);

  return {
    magnitudePx,
    dxPx,
    dyPx,
    isShaky: magnitudePx >= 2.0,
  };
}

/**
 * Compute grayscale luminance array from RGBA ImageData buffer.
 */
export function rgbaToGray(rgba: Uint8ClampedArray, out?: Uint8Array): Uint8Array {
  const pixelCount = rgba.length >> 2;
  const gray = out && out.length === pixelCount ? out : new Uint8Array(pixelCount);
  for (let i = 0, p = 0; i < pixelCount; i++, p += 4) {
    // Fast integer approximation of Rec. 601 luminance
    gray[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
  }
  return gray;
}

/**
 * Stateful Stage-2 Color-Agnostic Ball Candidate Extractor.
 * Uses 3-frame temporal differencing + adaptive running background subtraction +
 * connected-component blob analysis + circularity/velocity-elongation checks +
 * homography depth-aware expected diameter filtering.
 */
export class BallCandidateDetector {
  private width = 0;
  private height = 0;
  private bgFloat: Float32Array | null = null;
  private prevRgba: Uint8Array | null = null;
  private prevGray: Uint8Array | null = null;
  private prev2Gray: Uint8Array | null = null;
  private mask: Uint8Array | null = null;
  private visited: Uint8Array | null = null;
  private queue: Int32Array | null = null;

  reset(): void {
    this.bgFloat = null;
    this.prevRgba = null;
    this.prevGray = null;
    this.prev2Gray = null;
    this.mask = null;
    this.visited = null;
    this.queue = null;
    this.width = 0;
    this.height = 0;
  }

  private ensureBuffers(width: number, height: number): void {
    if (this.width === width && this.height === height && this.bgFloat && this.prevRgba && this.mask && this.visited && this.queue) {
      return;
    }
    this.width = width;
    this.height = height;
    const n = width * height;
    this.bgFloat = new Float32Array(n * 3);
    this.prevRgba = new Uint8Array(n * 4);
    this.prevGray = new Uint8Array(n);
    this.prev2Gray = new Uint8Array(n);
    this.mask = new Uint8Array(n);
    this.visited = new Uint8Array(n);
    this.queue = new Int32Array(n);
  }

  /**
   * Process a single RGBA frame (already downscaled to e.g. 640px wide)
   * and return top ball candidates sorted by score.
   */
  detect(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    homography: PitchHomographyModel | null,
    colorLock: ColorLockProfile | null,
    expectedVelDir?: { dx: number; dy: number } | null,
    threshold = 13
  ): { candidates: BallCandidate[]; shake: CameraShakeMetrics } {
    const isFirstFrame = this.width !== width || this.height !== height || !this.bgFloat;
    this.ensureBuffers(width, height);

    const gray = rgbaToGray(rgba);
    const n = width * height;
    const bg = this.bgFloat!;
    const prevRgba = this.prevRgba!;
    const prev = this.prevGray!;
    const mask = this.mask!;
    const visited = this.visited!;
    const queue = this.queue!;

    let shake: CameraShakeMetrics = { magnitudePx: 0, dxPx: 0, dyPx: 0, isShaky: false };

    if (isFirstFrame) {
      for (let i = 0; i < n; i++) {
        const p4 = i << 2;
        const p3 = i * 3;
        bg[p3] = rgba[p4];
        bg[p3 + 1] = rgba[p4 + 1];
        bg[p3 + 2] = rgba[p4 + 2];
        prev[i] = gray[i];
        this.prev2Gray![i] = gray[i];
      }
      prevRgba.set(rgba);
      return { candidates: [], shake };
    }

    // Estimate global micro-shake
    shake = estimateCameraShake(prev, gray, width, height);

    // Stage 2: TRUE FULL-RGB COLOR DISTANCE differencing (keeps all chroma contrast!)
    // Orange/red/white/yellow balls stand out dramatically against green/brown/gray backgrounds
    // even when grayscale luminance is similar.
    mask.fill(0);
    const alphaBg = shake.isShaky ? 0.08 : 0.035;
    const rgbDiffThresh = (shake.isShaky ? threshold + 4 : threshold) * 2.4;
    const useColorMask = Boolean(colorLock && colorLock.enabled);

    for (let i = 0; i < n; i++) {
      const p4 = i << 2;
      const p3 = i * 3;
      const r = rgba[p4];
      const g = rgba[p4 + 1];
      const b = rgba[p4 + 2];

      const drPrev = Math.abs(r - prevRgba[p4]);
      const dgPrev = Math.abs(g - prevRgba[p4 + 1]);
      const dbPrev = Math.abs(b - prevRgba[p4 + 2]);
      const dRgbPrev = drPrev + dgPrev + dbPrev;

      const drBg = Math.abs(r - bg[p3]);
      const dgBg = Math.abs(g - bg[p3 + 1]);
      const dbBg = Math.abs(b - bg[p3 + 2]);
      const dRgbBg = drBg + dgBg + dbBg;

      let isCandidatePx = dRgbPrev > rgbDiffThresh || dRgbBg > rgbDiffThresh * 1.15;

      // Direct HSV color-lock match when user tapped the actual ball
      if (!isCandidatePx && useColorMask && colorLock) {
        const sim = computeColorSimilarity(r, g, b, colorLock);
        if (sim > 0.72 && (dRgbPrev > 12 || dRgbBg > 16)) {
          isCandidatePx = true;
        }
      }

      if (isCandidatePx) {
        mask[i] = 1;
      }

      if (!isCandidatePx || shake.isShaky) {
        bg[p3] = bg[p3] * (1 - alphaBg) + r * alphaBg;
        bg[p3 + 1] = bg[p3 + 1] * (1 - alphaBg) + g * alphaBg;
        bg[p3 + 2] = bg[p3 + 2] * (1 - alphaBg) + b * alphaBg;
      }
    }

    // Connected components BFS
    visited.fill(0);
    const candidates: BallCandidate[] = [];

    const maxBlobsToKeep = 28;

    for (let y = 2; y < height - 2; y++) {
      const rowOffset = y * width;
      for (let x = 2; x < width - 2; x++) {
        const startIdx = rowOffset + x;
        if (mask[startIdx] === 0 || visited[startIdx] === 1) continue;

        let head = 0;
        let tail = 0;
        queue[tail++] = startIdx;
        visited[startIdx] = 1;

        let sumX = 0;
        let sumY = 0;
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let sumEnergy = 0;
        let minX = x;
        let maxX = x;
        let minY = y;
        let maxY = y;
        // Second moments for orientation & elongation
        let mxx = 0;
        let myy = 0;
        let mxy = 0;
        let area = 0;

        while (head < tail) {
          const idx = queue[head++];
          const cy = (idx / width) | 0;
          const cx = idx - cy * width;
          const p4 = idx << 2;

          area++;
          sumX += cx;
          sumY += cy;
          sumR += rgba[p4];
          sumG += rgba[p4 + 1];
          sumB += rgba[p4 + 2];
          sumEnergy += Math.abs(gray[idx] - prev[idx]);

          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;

          if (cx > 1 && mask[idx - 1] && !visited[idx - 1]) {
            visited[idx - 1] = 1;
            queue[tail++] = idx - 1;
          }
          if (cx < width - 2 && mask[idx + 1] && !visited[idx + 1]) {
            visited[idx + 1] = 1;
            queue[tail++] = idx + 1;
          }
          if (cy > 1 && mask[idx - width] && !visited[idx - width]) {
            visited[idx - width] = 1;
            queue[tail++] = idx - width;
          }
          if (cy < height - 2 && mask[idx + width] && !visited[idx + width]) {
            visited[idx + width] = 1;
            queue[tail++] = idx + width;
          }
        }

        // Quick noise rejection
        if (area < 5 || area > width * height * 0.015) continue;

        const meanX = sumX / area;
        const meanY = sumY / area;
        const normX = meanX / width;
        const normY = meanY / height;

        // PITCH-CORRIDOR SPATIAL ROI FILTER (uses calibrated pitch trapezoid!):
        // Immediately reject background netting, trees, fences, spectators, and bowler
        // shoulders/hips well outside the calibrated cricket pitch playing corridor.
        if (homography) {
          const c = homography.corners;
          const farY = Math.min(c.strikerLeft.y, c.strikerRight.y);
          const nearY = Math.max(c.bowlerLeft.y, c.bowlerRight.y);
          const ySpan = Math.max(0.05, nearY - farY);
          // Clamp t so release points above the striker's crease still stay inside a reasonable corridor
          const tDepth = Math.max(-0.35, Math.min(1.05, (normY - farY) / ySpan));
          const leftBound = c.strikerLeft.x + (c.bowlerLeft.x - c.strikerLeft.x) * Math.max(0, tDepth);
          const rightBound = c.strikerRight.x + (c.bowlerRight.x - c.strikerRight.x) * Math.max(0, tDepth);
          const corridorWidth = Math.max(0.18, rightBound - leftBound);
          // Generous lateral margin (28%) so wide/edge bounces anywhere on/near the pitch edge are kept,
          // while still cutting off far-left/right netting and spectator clutter.
          const margin = Math.max(0.06, corridorWidth * 0.28);
          if (normX < leftBound - margin || normX > rightBound + margin) continue;
          // Allow release points well above striker's stumps down to near edge of pitch
          const minAllowedY = Math.max(0.02, c.stumpTop.y - (nearY - farY) * 0.95);
          if (normY < minAllowedY || normY > Math.min(0.99, nearY + 0.1)) continue;
        }

        const bw = maxX - minX + 1;
        const bh = maxY - minY + 1;
        const bboxArea = bw * bh;
        const fillRatio = area / Math.max(1, bboxArea);
        const majorApprox = Math.max(bw, bh);
        const minorApprox = Math.max(1, Math.min(bw, bh));
        const aspectRatio = majorApprox / minorApprox;

        // Compute expected pixel diameter at this depth using Homography
        const expectedDiameterPx = homography
          ? getExpectedBallDiameterPx(homography, meanY / height, width, height)
          : Math.max(6, Math.min(26, height * 0.028));

        const minExpectedArea = Math.max(4, Math.PI * Math.pow(expectedDiameterPx * 0.22, 2));
        const maxExpectedArea = Math.max(55, Math.PI * Math.pow(expectedDiameterPx * 2.8, 2));

        // Depth-aware size filter (rejects bats, shoes, limbs, birds, insects)
        if (area < minExpectedArea || area > maxExpectedArea) continue;

        // Local Center-vs-Ring RGB contrast + isolation check
        const ringPad = Math.max(4, Math.round(Math.max(bw, bh) * 0.85));
        const rMinX = Math.max(1, minX - ringPad);
        const rMaxX = Math.min(width - 2, maxX + ringPad);
        const rMinY = Math.max(1, minY - ringPad);
        const rMaxY = Math.min(height - 2, maxY + ringPad);
        let ringTotal = 0;
        let ringMotion = 0;
        let ringR = 0;
        let ringG = 0;
        let ringB = 0;
        for (let ry = rMinY; ry <= rMaxY; ry += 2) {
          const rOff = ry * width;
          for (let rx = rMinX; rx <= rMaxX; rx += 2) {
            if (rx >= minX && rx <= maxX && ry >= minY && ry <= maxY) continue;
            const rIdx = rOff + rx;
            const rp4 = rIdx << 2;
            ringTotal++;
            ringR += rgba[rp4];
            ringG += rgba[rp4 + 1];
            ringB += rgba[rp4 + 2];
            if (mask[rIdx]) ringMotion++;
          }
        }
        const surroundMotionRatio = ringTotal > 0 ? ringMotion / ringTotal : 0;
        if (surroundMotionRatio > 0.62) continue;
        const isolationScore = Math.max(0, 1 - surroundMotionRatio * 1.45);

        // Estimate orientation for motion-blur elongation check
        for (let k = 0; k < tail; k++) {
          const idx = queue[k];
          const cy = (idx / width) | 0;
          const cx = idx - cy * width;
          const dx = cx - meanX;
          const dy = cy - meanY;
          mxx += dx * dx;
          myy += dy * dy;
          mxy += dx * dy;
        }
        const orientationRad = 0.5 * Math.atan2(2 * mxy, mxx - myy);

        // Allow moderate elongation if aligned with velocity vector (motion blur)
        let motionAlignmentBoost = 0.5;
        if (expectedVelDir && Math.hypot(expectedVelDir.dx, expectedVelDir.dy) > 0.001) {
          const vAngle = Math.atan2(expectedVelDir.dy, expectedVelDir.dx);
          const angleDiff = Math.abs(Math.sin(orientationRad - vAngle));
          motionAlignmentBoost = 1 - angleDiff; // 1 = aligned with motion, 0 = perpendicular
        }
        const maxAllowedAspect = motionAlignmentBoost > 0.7 ? 3.8 : 2.35;
        if (aspectRatio > maxAllowedAspect) continue;

        // Circularity / compactness check (lenient for motion-blurred cricket balls)
        const equivRadius = Math.sqrt(area / Math.PI);
        const circularity = Math.min(1, fillRatio / 0.785) * Math.max(0.25, 1 / Math.max(1, aspectRatio * 0.85));
        if (circularity < 0.18) continue;

        // Size match score (peaks when blob diameter matches homography expectation)
        const equivDiam = equivRadius * 2;
        const sizeRatio = Math.log(Math.max(0.1, equivDiam / Math.max(1, expectedDiameterPx)));
        const sizeScore = Math.exp(-(sizeRatio * sizeRatio) / (2 * 0.65 * 0.65));

        const meanR = sumR / area;
        const meanG = sumG / area;
        const meanB = sumB / area;
        const colorScore = computeColorSimilarity(meanR, meanG, meanB, colorLock);
        const motionEnergy = Math.min(1, sumEnergy / (area * 65));

        // Local contrast score: a contrasting cricket ball pops strongly against its immediate surrounding ring!
        const bgR = ringTotal > 0 ? ringR / ringTotal : meanR;
        const bgG = ringTotal > 0 ? ringG / ringTotal : meanG;
        const bgB = ringTotal > 0 ? ringB / ringTotal : meanB;
        const localContrast = Math.min(
          1,
          Math.hypot(meanR - bgR, meanG - bgG, meanB - bgB) / 130
        );

        // Center-of-pitch proximity bonus (prefers deliveries traveling inside the playing strip)
        let corridorBonus = 0.5;
        if (homography) {
          const c = homography.corners;
          const midFarX = (c.strikerLeft.x + c.strikerRight.x) * 0.5;
          const midNearX = (c.bowlerLeft.x + c.bowlerRight.x) * 0.5;
          const farY = Math.min(c.strikerLeft.y, c.strikerRight.y);
          const nearY = Math.max(c.bowlerLeft.y, c.bowlerRight.y);
          const t = Math.max(0, Math.min(1, (normY - farY) / Math.max(0.05, nearY - farY)));
          const centerX = midFarX + (midNearX - midFarX) * t;
          const distFromCenter = Math.abs(normX - centerX);
          corridorBonus = Math.exp(-(distFromCenter * distFromCenter) / (2 * 0.16 * 0.16));
        }

        // When user explicitly locked ball color (e.g. via "Set Actual Ball & Re-Track"),
        // give color match stronger weight so it locks firmly onto the real ball.
        const hasColorLock = Boolean(colorLock && colorLock.enabled);
        const score = hasColorLock
          ? 0.16 * sizeScore +
            0.14 * circularity +
            0.10 * motionEnergy +
            0.14 * isolationScore +
            0.16 * localContrast +
            0.22 * colorScore +
            0.08 * corridorBonus
          : 0.18 * sizeScore +
            0.16 * circularity +
            0.12 * motionEnergy +
            0.16 * isolationScore +
            0.20 * localContrast +
            0.06 * colorScore +
            0.12 * corridorBonus;

        candidates.push({
          x: meanX / width,
          y: meanY / height,
          areaPx: area,
          widthPx: bw,
          heightPx: bh,
          circularity,
          aspectRatio,
          orientationRad,
          motionEnergy,
          colorScore,
          expectedDiameterPx,
          score,
        });
      }
    }

    // Shift frame history buffers in-place (zero allocation)
    this.prev2Gray!.set(prev);
    this.prevGray!.set(gray);
    this.prevRgba!.set(rgba);

    candidates.sort((a, b) => b.score - a.score);
    return {
      candidates: candidates.slice(0, maxBlobsToKeep),
      shake,
    };
  }
}

/**
 * Sample average RGB/HSV color around a normalized image point (for "Tap Ball to Lock Color").
 */
export function sampleColorAtPoint(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  normX: number,
  normY: number,
  radiusPx = 4
): ColorLockProfile {
  const cx = Math.max(0, Math.min(width - 1, Math.round(normX * width)));
  const cy = Math.max(0, Math.min(height - 1, Math.round(normY * height)));
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;

  for (let y = Math.max(0, cy - radiusPx); y <= Math.min(height - 1, cy + radiusPx); y++) {
    for (let x = Math.max(0, cx - radiusPx); x <= Math.min(width - 1, cx + radiusPx); x++) {
      const idx = (y * width + x) << 2;
      r += rgba[idx];
      g += rgba[idx + 1];
      b += rgba[idx + 2];
      count++;
    }
  }
  if (count === 0) count = 1;
  const mr = Math.round(r / count);
  const mg = Math.round(g / count);
  const mb = Math.round(b / count);
  const hsv = rgbToHsv(mr, mg, mb);
  return {
    enabled: true,
    h: hsv.h,
    s: hsv.s,
    v: hsv.v,
    r: mr,
    g: mg,
    b: mb,
  };
}
