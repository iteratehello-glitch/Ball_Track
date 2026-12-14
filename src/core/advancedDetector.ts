import type { BallCandidate, ColorLockProfile } from '../types/cricket';
import { computeColorSimilarity } from './ballDetector';
import { getExpectedBallDiameterPx, type PitchHomographyModel } from './homography';

/**
 * Compute pixel-wise temporal median RGB background across up to 15 evenly sampled frames.
 * Any fast-moving cricket ball vanishes completely from the median image, leaving a clean
 * pitch, sightscreen, and net background reference!
 */
export function computeTemporalMedianBackground(
  framesRgba: Uint8ClampedArray[],
  width: number,
  height: number
): Uint8Array {
  const n = width * height;
  const medianRgb = new Uint8Array(n * 3);
  if (framesRgba.length === 0) return medianRgb;

  const sampleCount = Math.min(13, framesRgba.length);
  const sampled: Uint8ClampedArray[] = [];
  for (let s = 0; s < sampleCount; s++) {
    const idx = Math.min(
      framesRgba.length - 1,
      Math.round((s / Math.max(1, sampleCount - 1)) * (framesRgba.length - 1))
    );
    sampled.push(framesRgba[idx]);
  }

  const bufR = new Uint8Array(sampleCount);
  const bufG = new Uint8Array(sampleCount);
  const bufB = new Uint8Array(sampleCount);
  const mid = sampleCount >> 1;

  for (let i = 0; i < n; i++) {
    const p4 = i << 2;
    for (let s = 0; s < sampleCount; s++) {
      const f = sampled[s];
      bufR[s] = f[p4];
      bufG[s] = f[p4 + 1];
      bufB[s] = f[p4 + 2];
    }
    bufR.sort();
    bufG.sort();
    bufB.sort();
    const p3 = i * 3;
    medianRgb[p3] = bufR[mid];
    medianRgb[p3 + 1] = bufG[mid];
    medianRgb[p3 + 2] = bufB[mid];
  }

  return medianRgb;
}

/**
 * TrackNet-Inspired 3-Frame Symmetric TripleDiff + Temporal Median + Center-Surround Blob Detector.
 *
 * Key insight:
 *   TripleDiff(t) = min(|I_t - I_{t-1}|, |I_{t+1} - I_t|)
 * Eliminates:
 *   - ALL static pitch, net, shadow, and sightscreen features (0 difference)
 *   - Slow-moving player interiors (overlap across t-1, t, t+1 -> min ≈ 0)
 *   - Double-ghost trailing edges (only the ball's TRUE position at frame t lights up!)
 */
export interface BatsmanBodyPrior {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

export function detectCandidatesTripleDiff(
  prevRgba: Uint8ClampedArray | null,
  currRgba: Uint8ClampedArray,
  nextRgba: Uint8ClampedArray | null,
  medianRgb: Uint8Array | null,
  width: number,
  height: number,
  homography: PitchHomographyModel | null,
  colorLock: ColorLockProfile | null,
  scratchMask?: Uint8Array,
  scratchVisited?: Uint8Array,
  scratchQueue?: Int32Array,
  batsmanBody?: BatsmanBodyPrior | null,
  personBoxes?: BatsmanBodyPrior[] | null
): BallCandidate[] {
  const n = width * height;
  const mask = scratchMask && scratchMask.length === n ? scratchMask : new Uint8Array(n);
  const visited = scratchVisited && scratchVisited.length === n ? scratchVisited : new Uint8Array(n);
  const queue = scratchQueue && scratchQueue.length === n ? scratchQueue : new Int32Array(n);

  mask.fill(0);
  visited.fill(0);

  // Restrict pixel scan strictly to calibrated pitch playing corridor ROI (+ generous top flight space)
  let roiMinX = 1;
  let roiMaxX = width - 2;
  let roiMinY = 1;
  let roiMaxY = height - 2;

  if (homography) {
    const c = homography.corners;
    const farY = Math.min(c.strikerLeft.y, c.strikerRight.y);
    const nearY = Math.max(c.bowlerLeft.y, c.bowlerRight.y);
    const minLeft = Math.min(c.strikerLeft.x, c.bowlerLeft.x);
    const maxRight = Math.max(c.strikerRight.x, c.bowlerRight.x);
    const spanX = Math.max(0.2, maxRight - minLeft);
    roiMinX = Math.max(1, Math.floor((minLeft - spanX * 0.25) * width));
    roiMaxX = Math.min(width - 2, Math.ceil((maxRight + spanX * 0.25) * width));
    roiMinY = Math.max(1, Math.floor(Math.max(0.02, c.stumpTop.y - (nearY - farY) * 0.95) * height));
    roiMaxY = Math.min(height - 2, Math.ceil(Math.min(0.99, nearY + 0.08) * height));
  }

  const useColorBoost = Boolean(colorLock && colorLock.enabled);
  const baseTripleThresh = 24;
  const baseMedianThresh = 32;
  // Inside the calibrated pitch surface itself, use high sensitivity so fast blurred balls on the pitch pop clearly!
  const pitchTripleThresh = 14;
  const pitchMedianThresh = 18;

  const cHom = homography?.corners ?? null;
  const farY = cHom ? Math.min(cHom.strikerLeft.y, cHom.strikerRight.y) : 0;
  const nearY = cHom ? Math.max(cHom.bowlerLeft.y, cHom.bowlerRight.y) : 1;
  const ySpan = Math.max(0.05, nearY - farY);

  for (let y = roiMinY; y <= roiMaxY; y++) {
    const row = y * width;
    const normY = y / height;
    let pitchLeftPx = roiMinX;
    let pitchRightPx = roiMaxX;
    let rowOnPitch = false;
    if (cHom && normY >= farY - 0.02 && normY <= nearY + 0.03) {
      rowOnPitch = true;
      const tD = Math.max(0, Math.min(1, (normY - farY) / ySpan));
      pitchLeftPx = (cHom.strikerLeft.x + (cHom.bowlerLeft.x - cHom.strikerLeft.x) * tD) * width;
      pitchRightPx = (cHom.strikerRight.x + (cHom.bowlerRight.x - cHom.strikerRight.x) * tD) * width;
    }

    for (let x = roiMinX; x <= roiMaxX; x++) {
      const i = row + x;
      const p4 = i << 2;
      const r = currRgba[p4];
      const g = currRgba[p4 + 1];
      const b = currRgba[p4 + 2];

      let dPrev = 0;
      let dNext = 0;
      if (prevRgba) {
        dPrev =
          Math.abs(r - prevRgba[p4]) +
          Math.abs(g - prevRgba[p4 + 1]) +
          Math.abs(b - prevRgba[p4 + 2]);
      }
      if (nextRgba) {
        dNext =
          Math.abs(nextRgba[p4] - r) +
          Math.abs(nextRgba[p4 + 1] - g) +
          Math.abs(nextRgba[p4 + 2] - b);
      }

      const minDiff = prevRgba && nextRgba ? Math.min(dPrev, dNext) : Math.max(dPrev, dNext);
      const maxDiff = Math.max(dPrev, dNext);

      let dMed = 0;
      if (medianRgb) {
        const p3 = i * 3;
        dMed =
          Math.abs(r - medianRgb[p3]) +
          Math.abs(g - medianRgb[p3 + 1]) +
          Math.abs(b - medianRgb[p3 + 2]);
      }

      const onPitch = rowOnPitch && x >= pitchLeftPx - 12 && x <= pitchRightPx + 12;
      const tThresh = onPitch ? pitchTripleThresh : baseTripleThresh;
      const mThresh = onPitch ? pitchMedianThresh : baseMedianThresh;

      // CRITICAL FOR 30fps MOTION-BLURRED BALLS:
      // When a fast ball's blur streak overlaps itself across adjacent frames (t-1, t, t+1),
      // min(dPrev, dNext) drops to ~0 in the center of the ball!
      // Using Temporal Median (dMed) + max(dPrev, dNext) keeps 100% of fast overlapping streaks!
      let active = medianRgb
        ? dMed > mThresh && (maxDiff > tThresh * 0.65 || !prevRgba || !nextRgba)
        : minDiff > tThresh;

      // Color-boosted rescue for blurry/low-contrast frames when user tapped the ball
      if (!active && useColorBoost && colorLock) {
        const sim = computeColorSimilarity(r, g, b, colorLock);
        if (sim > 0.68 && (maxDiff > 10 || dMed > 18)) {
          active = true;
        }
      }

      if (active) mask[i] = 1;
    }
  }

  const candidates: BallCandidate[] = [];

  for (let y = roiMinY + 1; y < roiMaxY; y++) {
    const row = y * width;
    for (let x = roiMinX + 1; x < roiMaxX; x++) {
      const startIdx = row + x;
      if (!mask[startIdx] || visited[startIdx]) continue;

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
      let area = 0;

      while (head < tail) {
        const idx = queue[head++];
        const cy = (idx / width) | 0;
        const cx = idx - cy * width;
        const p4 = idx << 2;

        area++;
        sumX += cx;
        sumY += cy;
        sumR += currRgba[p4];
        sumG += currRgba[p4 + 1];
        sumB += currRgba[p4 + 2];

        if (prevRgba || nextRgba) {
          const dp = prevRgba
            ? Math.abs(currRgba[p4] - prevRgba[p4]) +
              Math.abs(currRgba[p4 + 1] - prevRgba[p4 + 1]) +
              Math.abs(currRgba[p4 + 2] - prevRgba[p4 + 2])
            : 0;
          const dn = nextRgba
            ? Math.abs(nextRgba[p4] - currRgba[p4]) +
              Math.abs(nextRgba[p4 + 1] - currRgba[p4 + 1]) +
              Math.abs(nextRgba[p4 + 2] - currRgba[p4 + 2])
            : 0;
          sumEnergy += Math.max(dp, dn);
        }

        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        if (cx > roiMinX && mask[idx - 1] && !visited[idx - 1]) {
          visited[idx - 1] = 1;
          queue[tail++] = idx - 1;
        }
        if (cx < roiMaxX && mask[idx + 1] && !visited[idx + 1]) {
          visited[idx + 1] = 1;
          queue[tail++] = idx + 1;
        }
        if (cy > roiMinY && mask[idx - width] && !visited[idx - width]) {
          visited[idx - width] = 1;
          queue[tail++] = idx - width;
        }
        if (cy < roiMaxY && mask[idx + width] && !visited[idx + width]) {
          visited[idx + width] = 1;
          queue[tail++] = idx + width;
        }
      }

      if (area < 4 || area > width * height * 0.015) continue;

      const meanX = sumX / area;
      const meanY = sumY / area;
      const normX = meanX / width;
      const normY = meanY / height;

      // Exact perspective trapezoid ROI check
      if (homography) {
        const c = homography.corners;
        const farY = Math.min(c.strikerLeft.y, c.strikerRight.y);
        const nearY = Math.max(c.bowlerLeft.y, c.bowlerRight.y);
        const ySpan = Math.max(0.05, nearY - farY);
        const tDepth = Math.max(0, Math.min(1.05, (normY - farY) / ySpan));
        const leftBound = c.strikerLeft.x + (c.bowlerLeft.x - c.strikerLeft.x) * tDepth;
        const rightBound = c.strikerRight.x + (c.bowlerRight.x - c.strikerRight.x) * tDepth;
        const cw = Math.max(0.18, rightBound - leftBound);
        const margin = Math.max(0.06, cw * 0.28);
        if (normX < leftBound - margin || normX > rightBound + margin) continue;
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;

      const expectedDiameterPx = homography
        ? getExpectedBallDiameterPx(homography, normY, width, height)
        : Math.max(5, Math.min(24, height * 0.028));

      // Compute oriented 2nd-moment principal axes so FAST MOTION-BLURRED STREAKS
      // (elongated diagonally up to 8.5x ball diameter!) are cleanly accepted via minor-axis width!
      let mxx = 0;
      let myy = 0;
      let mxy = 0;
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
      mxx /= area;
      myy /= area;
      mxy /= area;
      const trace = mxx + myy;
      const disc = Math.sqrt(Math.max(0, (mxx - myy) * (mxx - myy) + 4 * mxy * mxy));
      const lambdaMax = Math.max(0.25, (trace + disc) * 0.5);
      const lambdaMin = Math.max(0.25, (trace - disc) * 0.5);
      const majorAxisPx = 4 * Math.sqrt(lambdaMax);
      const minorAxisPx = 4 * Math.sqrt(lambdaMin);
      const orientationRad = 0.5 * Math.atan2(2 * mxy, mxx - myy);
      const trueAspectRatio = majorAxisPx / Math.max(1, minorAxisPx);

      // Allow extreme motion blur elongation (up to 8.5x) as long as minor-axis thickness matches a cricket ball!
      if (trueAspectRatio > 8.5) continue;
      if (minorAxisPx < expectedDiameterPx * 0.30 || minorAxisPx > expectedDiameterPx * 2.6) continue;
      if (majorAxisPx > expectedDiameterPx * 9.0) continue;

      // Rotated-ellipse solidity instead of axis-aligned bbox fill (protects diagonal motion-blur streaks!)
      const ellipseArea = Math.PI * (majorAxisPx * 0.5) * (minorAxisPx * 0.5);
      const solidity = Math.min(1, area / Math.max(4, ellipseArea));
      if (solidity < 0.32) continue;

      // Center-vs-Ring RGB contrast & surround isolation check
      const ringPad = Math.max(3, Math.round(Math.max(bw, bh) * 0.85));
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
          ringR += currRgba[rp4];
          ringG += currRgba[rp4 + 1];
          ringB += currRgba[rp4 + 2];
          if (mask[rIdx]) ringMotion++;
        }
      }
      const surroundRatio = ringTotal > 0 ? ringMotion / ringTotal : 0;
      if (surroundRatio > 0.6) continue;
      const isolationScore = Math.max(0, 1 - surroundRatio * 1.45);

      const meanR = sumR / area;
      const meanG = sumG / area;
      const meanB = sumB / area;
      const bgR = ringTotal > 0 ? ringR / ringTotal : meanR;
      const bgG = ringTotal > 0 ? ringG / ringTotal : meanG;
      const bgB = ringTotal > 0 ? ringB / ringTotal : meanB;
      const localContrast = Math.min(
        1,
        Math.hypot(meanR - bgR, meanG - bgG, meanB - bgB) / 120
      );

      const circularity = solidity * Math.max(0.35, 1 / Math.max(1, Math.sqrt(trueAspectRatio) * 0.85));

      // Size score based on minor-axis thickness (invariant to fast motion blur length!)
      const sizeRatio = Math.log(Math.max(0.1, minorAxisPx / Math.max(1, expectedDiameterPx)));
      const sizeScore = Math.exp(-(sizeRatio * sizeRatio) / (2 * 0.68 * 0.68));
      const colorScore = computeColorSimilarity(meanR, meanG, meanB, colorLock);
      const motionEnergy = Math.min(1, sumEnergy / Math.max(1, area * 95));

      // Strong bonus if candidate is physically inside the calibrated pitch strip itself!
      let onPitchBonus = 0.0;
      if (cHom && normY >= farY - 0.02 && normY <= nearY + 0.04) {
        const tD = Math.max(0, Math.min(1, (normY - farY) / ySpan));
        const pL = cHom.strikerLeft.x + (cHom.bowlerLeft.x - cHom.strikerLeft.x) * tD;
        const pR = cHom.strikerRight.x + (cHom.bowlerRight.x - cHom.strikerRight.x) * tD;
        if (normX >= pL - 0.04 && normX <= pR + 0.04) {
          onPitchBonus = 1.0;
        }
      }

      // Softly suppress clutter inside detected `person` boxes (bowler + batsman + swinging bat/helmet/pads)
      // while keeping full score for balls in clean flight or bouncing on the pitch.
      let bodyPenalty = 1.0;
      const inBatsmanBox =
        batsmanBody &&
        normX >= batsmanBody.xMin &&
        normX <= batsmanBody.xMax &&
        normY >= batsmanBody.yMin &&
        normY <= batsmanBody.yMax;
      const inNeuralPersonBox =
        personBoxes &&
        personBoxes.some(
          (pb) => normX >= pb.xMin && normX <= pb.xMax && normY >= pb.yMin && normY <= pb.yMax
        );
      if (inNeuralPersonBox) {
        bodyPenalty = 0.42;
      } else if (inBatsmanBox) {
        bodyPenalty = 0.55;
      }

      const rawScore = useColorBoost
        ? 0.14 * sizeScore +
          0.12 * circularity +
          0.15 * motionEnergy +
          0.12 * isolationScore +
          0.16 * localContrast +
          0.21 * colorScore +
          0.10 * onPitchBonus
        : 0.16 * sizeScore +
          0.14 * circularity +
          0.16 * motionEnergy +
          0.16 * isolationScore +
          0.18 * localContrast +
          0.07 * colorScore +
          0.13 * onPitchBonus;

      const score = rawScore * bodyPenalty;

      candidates.push({
        x: normX,
        y: normY,
        areaPx: area,
        widthPx: bw,
        heightPx: bh,
        circularity,
        aspectRatio: trueAspectRatio,
        orientationRad,
        motionEnergy,
        colorScore,
        expectedDiameterPx,
        score,
        meanR,
        meanG,
        meanB,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, 28);
}
