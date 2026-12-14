/// <reference lib="webworker" />

import {
  computeTemporalMedianBackground,
  detectCandidatesTripleDiff,
  type BatsmanBodyPrior,
} from '../core/advancedDetector';
import { estimateCameraShake, rgbaToGray } from '../core/ballDetector';
import { buildPitchHomography, type PitchHomographyModel } from '../core/homography';
import {
  reconstruct3DTrajectory,
  type FrameCandidatePacket,
  type SeedPoint,
} from '../core/kalman';
import { runViterbiTrajectoryTracker } from '../core/viterbiTracker';
import { computeDeliveryTelemetry } from '../core/telemetry';
import { detectImpactFrameIndex, evaluateLBWVerdict } from '../core/lbwEngine';
import type {
  AppMode,
  CalibrationCorners,
  CameraShakeMetrics,
  ColorLockProfile,
  DeliveryTelemetry,
  LBWVerdict,
  PitchConfig,
  TrackingPoint,
} from '../types/cricket';

export type WorkerRequest =
  | {
      type: 'INIT_SESSION';
      width: number;
      height: number;
      fps: number;
      pitchConfig: PitchConfig;
      corners: CalibrationCorners;
      colorLock: ColorLockProfile | null;
      mode: AppMode;
      shotOffered: boolean;
      batInvolved: boolean;
      batsmanBody?: BatsmanBodyPrior | null;
      neuralPerFrame?: Array<{
        frameIndex: number;
        balls: Array<{ xCenter: number; yCenter: number; xMin: number; yMin: number; xMax: number; yMax: number; score: number }>;
        persons: BatsmanBodyPrior[];
      }>;
    }
  | {
      type: 'PROCESS_FRAME';
      frameIndex: number;
      timestampSec: number;
      width: number;
      height: number;
      buffer: ArrayBuffer;
      expectedVelDir?: { dx: number; dy: number } | null;
    }
  | {
      type: 'FINALIZE';
      explicitImpactFrameIndex?: number | null;
      explicitBounceFrameIndex?: number | null;
      seedPoint?: SeedPoint | null;
      anchors?: SeedPoint[];
      overridePoints?: Array<{
        frameIndex: number;
        timestampSec: number;
        x2d: number;
        y2d: number;
        isManual?: boolean;
      }>;
    }
  | { type: 'RESET' };

export type WorkerResponse =
  | {
      type: 'FRAME_DONE';
      frameIndex: number;
      candidateCount: number;
      topCandidate: { x: number; y: number; score: number } | null;
      shake: CameraShakeMetrics;
    }
  | {
      type: 'TRACK_COMPLETE';
      points: TrackingPoint[];
      telemetry: DeliveryTelemetry | null;
      lbwVerdict: LBWVerdict | null;
      impactFrameIndex: number | null;
      totalFramesProcessed: number;
      detectedFramesCount: number;
      frameCandidates: Array<{
        frameIndex: number;
        candidates: Array<{ x: number; y: number; score: number }>;
      }>;
    }
  | { type: 'ERROR'; message: string };

const ctx: DedicatedWorkerGlobalScope = self as unknown as DedicatedWorkerGlobalScope;

interface BufferedFrame {
  frameIndex: number;
  timestampSec: number;
  rgba: Uint8ClampedArray;
}

let bufferedFrames: BufferedFrame[] = [];
let prevGrayForShake: Uint8Array | null = null;
let frameWidth = 0;
let frameHeight = 0;
let homography: PitchHomographyModel | null = null;
let sessionPitchConfig: PitchConfig | null = null;
let sessionFps = 60;
let sessionColorLock: ColorLockProfile | null = null;
let sessionMode: AppMode = 'no-batsman';
let sessionShotOffered = true;
let sessionBatInvolved = false;
let sessionBatsmanBody: BatsmanBodyPrior | null = null;
let sessionNeuralMap = new Map<
  number,
  {
    balls: Array<{ xCenter: number; yCenter: number; xMin: number; yMin: number; xMax: number; yMax: number; score: number }>;
    persons: BatsmanBodyPrior[];
  }
>();

function clearMemory(): void {
  bufferedFrames = [];
  prevGrayForShake = null;
  sessionNeuralMap.clear();
}

ctx.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === 'RESET') {
      clearMemory();
      return;
    }

    if (msg.type === 'INIT_SESSION') {
      clearMemory();
      frameWidth = msg.width;
      frameHeight = msg.height;
      sessionFps = msg.fps;
      sessionPitchConfig = msg.pitchConfig;
      sessionColorLock = msg.colorLock;
      sessionMode = msg.mode;
      sessionShotOffered = msg.shotOffered;
      sessionBatInvolved = msg.batInvolved;
      sessionBatsmanBody = msg.batsmanBody ?? null;
      sessionNeuralMap.clear();
      if (msg.neuralPerFrame) {
        for (const item of msg.neuralPerFrame) {
          sessionNeuralMap.set(item.frameIndex, { balls: item.balls, persons: item.persons });
        }
      }
      homography = buildPitchHomography(msg.corners, msg.pitchConfig);
      return;
    }

    if (msg.type === 'PROCESS_FRAME') {
      const rgba = new Uint8ClampedArray(msg.buffer);
      const gray = rgbaToGray(rgba);
      const shake: CameraShakeMetrics = prevGrayForShake
        ? estimateCameraShake(prevGrayForShake, gray, msg.width, msg.height)
        : { magnitudePx: 0, dxPx: 0, dyPx: 0, isShaky: false };
      prevGrayForShake = gray;

      bufferedFrames.push({
        frameIndex: msg.frameIndex,
        timestampSec: msg.timestampSec,
        rgba,
      });

      ctx.postMessage({
        type: 'FRAME_DONE',
        frameIndex: msg.frameIndex,
        candidateCount: 0,
        topCandidate: null,
        shake,
      } satisfies WorkerResponse);
      return;
    }

    if (msg.type === 'FINALIZE') {
      if (!homography || !sessionPitchConfig) {
        ctx.postMessage({
          type: 'ERROR',
          message: 'Tracking session not initialized.',
        } satisfies WorkerResponse);
        return;
      }

      bufferedFrames.sort((a, b) => a.frameIndex - b.frameIndex);

      let packets: FrameCandidatePacket[] = [];
      if (!msg.overridePoints || msg.overridePoints.length < 2) {
        // Compute Temporal Median clean empty-pitch background across the clip
        const rgbaList = bufferedFrames.map((f) => f.rgba);
        const medianRgb = computeTemporalMedianBackground(rgbaList, frameWidth, frameHeight);

        const n = frameWidth * frameHeight;
        const scratchMask = new Uint8Array(n);
        const scratchVisited = new Uint8Array(n);
        const scratchQueue = new Int32Array(n);

        // Run TrackNet-style 3-frame symmetric TripleDiff + Temporal Median + Center-Surround detector
        packets = bufferedFrames.map((f, idx) => {
          const prev = idx > 0 ? bufferedFrames[idx - 1].rgba : null;
          const next = idx < bufferedFrames.length - 1 ? bufferedFrames[idx + 1].rgba : null;
          const neural = sessionNeuralMap.get(f.frameIndex);
          const candidates = detectCandidatesTripleDiff(
            prev,
            f.rgba,
            next,
            medianRgb,
            frameWidth,
            frameHeight,
            homography,
            sessionColorLock,
            scratchMask,
            scratchVisited,
            scratchQueue,
            sessionBatsmanBody,
            neural?.persons ?? null
          );

          // Fuse Neural `sports ball` detections directly as high-confidence candidates!
          if (neural && neural.balls.length > 0) {
            for (const nb of neural.balls) {
              const bwPx = Math.max(4, (nb.xMax - nb.xMin) * frameWidth);
              const bhPx = Math.max(4, (nb.yMax - nb.yMin) * frameHeight);
              const existingIdx = candidates.findIndex(
                (c) => Math.hypot(c.x - nb.xCenter, c.y - nb.yCenter) < 0.035
              );
              if (existingIdx >= 0) {
                // Boost motion candidate confirmed by the Neural CNN
                candidates[existingIdx].score = Math.min(1.15, Math.max(candidates[existingIdx].score, nb.score) + 0.25);
              } else {
                candidates.push({
                  x: nb.xCenter,
                  y: nb.yCenter,
                  areaPx: bwPx * bhPx * 0.78,
                  widthPx: bwPx,
                  heightPx: bhPx,
                  circularity: 0.9,
                  aspectRatio: Math.max(bwPx, bhPx) / Math.max(1, Math.min(bwPx, bhPx)),
                  orientationRad: 0,
                  motionEnergy: 0.85,
                  colorScore: 0.9,
                  expectedDiameterPx: (bwPx + bhPx) * 0.5,
                  score: Math.min(1.1, nb.score + 0.22),
                });
              }
            }
            candidates.sort((a, b) => b.score - a.score);
          }

          return {
            frameIndex: f.frameIndex,
            timestampSec: f.timestampSec,
            candidates,
          };
        });
      }

      const combinedAnchors: SeedPoint[] = [
        ...(msg.anchors ?? []),
        ...(msg.seedPoint ? [msg.seedPoint] : []),
      ];
      const rawPoints =
        msg.overridePoints && msg.overridePoints.length >= 2
          ? msg.overridePoints.map((p) => ({
              frameIndex: p.frameIndex,
              timestampSec: p.timestampSec,
              x2d: p.x2d,
              y2d: p.y2d,
              isManual: p.isManual ?? false,
              isInterpolated: false,
              confidence: p.isManual ? 1 : 0.9,
              radiusPx: 6,
            }))
          : runViterbiTrajectoryTracker(
              packets,
              sessionFps,
              combinedAnchors.length > 0 ? combinedAnchors : null
            );

      const frameCandidates = packets.map((p) => ({
        frameIndex: p.frameIndex,
        candidates: p.candidates.slice(0, 8).map((c) => ({ x: c.x, y: c.y, score: c.score })),
      }));

      // Release frame RGBA buffers immediately after extraction to keep mobile memory low
      clearMemory();

      if (rawPoints.length < 2) {
        ctx.postMessage({
          type: 'TRACK_COMPLETE',
          points: [],
          telemetry: null,
          lbwVerdict: null,
          impactFrameIndex: null,
          totalFramesProcessed: packets.length,
          detectedFramesCount: 0,
          frameCandidates,
        } satisfies WorkerResponse);
        return;
      }

      const initialTrack = reconstruct3DTrajectory(
        rawPoints,
        homography,
        null,
        msg.explicitBounceFrameIndex ?? null
      );
      let impactFrameIndex: number | null = msg.explicitImpactFrameIndex ?? null;
      if (sessionMode === 'batsman' && impactFrameIndex == null) {
        impactFrameIndex = detectImpactFrameIndex(initialTrack, sessionPitchConfig, {
          corners: homography.corners,
          batsmanCorridor: sessionBatsmanBody,
        });
      }

      const finalTrack = reconstruct3DTrajectory(
        rawPoints,
        homography,
        impactFrameIndex,
        msg.explicitBounceFrameIndex ?? null
      );
      const telemetry = computeDeliveryTelemetry(finalTrack, sessionPitchConfig, homography);

      let lbwVerdict: LBWVerdict | null = null;
      if (sessionMode === 'batsman') {
        lbwVerdict = evaluateLBWVerdict(telemetry, sessionPitchConfig, {
          shotOffered: sessionShotOffered,
          batInvolved: sessionBatInvolved,
        });
      }

      ctx.postMessage({
        type: 'TRACK_COMPLETE',
        points: finalTrack,
        telemetry,
        lbwVerdict,
        impactFrameIndex,
        totalFramesProcessed: packets.length,
        detectedFramesCount: finalTrack.filter((p) => !p.isInterpolated).length,
        frameCandidates,
      } satisfies WorkerResponse);
    }
  } catch (err) {
    clearMemory();
    ctx.postMessage({
      type: 'ERROR',
      message: err instanceof Error ? err.message : 'Tracking worker error',
    } satisfies WorkerResponse);
  }
};
