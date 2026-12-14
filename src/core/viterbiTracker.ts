import type { FrameCandidatePacket, SeedPoint } from './kalman';
import type { RansacTrackedPoint } from './ransacTracker';
import { clamp } from './units';

interface GraphNode {
  pktIdx: number;
  frameIndex: number;
  timestampSec: number;
  x: number;
  y: number;
  radiusPx: number;
  score: number;
  isSeed: boolean;
  meanR?: number;
  meanG?: number;
  meanB?: number;
}

/**
 * Second-order Viterbi Dynamic Programming Ball Trajectory Optimizer.
 *
 * Unlike greedy Kalman chaining or straight-line RANSAC, this evaluates ALL smooth
 * curved trajectories across the frame candidate graph simultaneously:
 *   - Naturally handles gravitational curvature AND perspective foreshortening
 *   - Allows ONE sharp bounce kink (downward -> upward) anywhere on the pitch
 *   - Rejects zig-zags, stationary clutter, and player body fragments
 *   - Bridges brief occlusions via smooth quadratic/linear interpolation
 *   - If user provides a SeedPoint, forces the optimal path right through it!
 */
export function runViterbiTrajectoryTracker(
  packets: FrameCandidatePacket[],
  fps: number,
  seedOrAnchors?: SeedPoint | SeedPoint[] | null
): RansacTrackedPoint[] {
  if (packets.length < 2) return [];

  const anchors: SeedPoint[] = Array.isArray(seedOrAnchors)
    ? seedOrAnchors
    : seedOrAnchors
    ? [seedOrAnchors]
    : [];
  const anchorByFrame = new Map<number, SeedPoint>();
  for (const a of anchors) anchorByFrame.set(a.frameIndex, a);

  const dtDefault = 1 / Math.max(15, fps);
  const maxFrameGap = Math.max(4, Math.round(fps * 0.14)); // bridge up to ~140ms extreme blur/occlusion
  const maxStepPerFrame = 0.14; // handles ultra-fast 145km/h blurred balls at 30fps!
  const minDisplacementOverSpan = 0.04;

  // Build per-packet node lists (keeping top 12 candidates sorted by score)
  const nodesByPkt: GraphNode[][] = packets.map((pkt, pktIdx) => {
    const anchor = anchorByFrame.get(pkt.frameIndex);
    if (anchor) {
      return [
        {
          pktIdx,
          frameIndex: pkt.frameIndex,
          timestampSec: pkt.timestampSec,
          x: anchor.x2d,
          y: anchor.y2d,
          radiusPx: 6,
          score: 3.0, // hard anchor bonus
          isSeed: true,
        },
      ];
    }

    const sorted = [...pkt.candidates].sort((a, b) => b.score - a.score).slice(0, 12);
    return sorted.map((c) => ({
      pktIdx,
      frameIndex: pkt.frameIndex,
      timestampSec: pkt.timestampSec,
      x: c.x,
      y: c.y,
      radiusPx: Math.max(3, Math.sqrt(c.areaPx / Math.PI)),
      score: c.score,
      isSeed: false,
      meanR: c.meanR,
      meanG: c.meanG,
      meanB: c.meanB,
    }));
  });

  // 1st-order DP state keyed by edge (prevPkt, prevIdx -> currPkt, currIdx)
  interface EdgeState {
    score: number;
    prevEdgeKey: string | null;
    u: GraphNode;
    v: GraphNode;
    bounced: boolean;
    chainLen: number;
    preBounceLen: number;
    postBounceLen: number;
    bounceY: number | null;
  }

  const edgeKey = (p1: number, i1: number, p2: number, i2: number) =>
    `${p1}:${i1}->${p2}:${i2}`;

  const states = new Map<string, EdgeState>();
  // Index incoming edges ending at (p2, i2) for O(K^2) transitions
  const incomingByNode = new Map<string, string[]>();
  const nodeKey = (p: number, i: number) => `${p}:${i}`;

  const addEdge = (key: string, st: EdgeState, p2: number, i2: number) => {
    states.set(key, st);
    const nk = nodeKey(p2, i2);
    const list = incomingByNode.get(nk);
    if (list) list.push(key);
    else incomingByNode.set(nk, [key]);
  };

  // Seed initial 2-node edges and advance frame-by-frame
  for (let p2 = 1; p2 < packets.length; p2++) {
    const nodes2 = nodesByPkt[p2];
    if (nodes2.length === 0) continue;

    for (let i2 = 0; i2 < nodes2.length; i2++) {
      const v = nodes2[i2];

      for (let p1 = Math.max(0, p2 - maxFrameGap); p1 < p2; p1++) {
        const nodes1 = nodesByPkt[p1];
        if (nodes1.length === 0) continue;
        const gap12 = v.frameIndex - packets[p1].frameIndex;
        if (gap12 <= 0 || gap12 > maxFrameGap) continue;
        const dt12 = Math.max(dtDefault * 0.5, v.timestampSec - packets[p1].timestampSec);

        for (let i1 = 0; i1 < nodes1.length; i1++) {
          const u = nodes1[i1];
          const dx12 = v.x - u.x;
          const dy12 = v.y - u.y;
          const dist12 = Math.hypot(dx12, dy12);
          const stepPerF = dist12 / gap12;

          // Must be genuinely moving (not stationary net/helmet glint) and not teleporting
          if (stepPerF < 0.002 || stepPerF > maxStepPerFrame) continue;

          const vx12 = dx12 / dt12;
          const vy12 = dy12 / dt12;
          const gapPenalty = (gap12 - 1) * 0.9;

          // Reject flat horizontal slides across boots/creases (cricket deliveries travel down/up pitch!)
          if (Math.abs(dy12) < Math.abs(dx12) * 0.35 && dist12 > 0.008) continue;

          // Color consistency check: a cricket ball keeps its color from frame to frame!
          let colorJumpCost = 0;
          let stepRgbDist = 0;
          if (
            !u.isSeed &&
            !v.isSeed &&
            u.meanR !== undefined &&
            v.meanR !== undefined &&
            u.meanG !== undefined &&
            v.meanG !== undefined &&
            u.meanB !== undefined &&
            v.meanB !== undefined
          ) {
            stepRgbDist = Math.hypot(u.meanR - v.meanR, u.meanG - v.meanG, u.meanB - v.meanB);
            if (stepRgbDist > 165) continue; // strict color consistency across adjacent frames
            if (stepRgbDist > 45) colorJumpCost = ((stepRgbDist - 45) / 65) * 1.4;
          }

          // Base score starting a fresh chain u -> v
          let bestScoreForUV =
            (u.isSeed ? 6 : u.score * 1.4) +
            (v.isSeed ? 6 : v.score * 1.4) +
            0.7 -
            gapPenalty -
            colorJumpCost;
          let bestPrevKey: string | null = null;
          let bestBounced = false;
          let bestChainLen = 2;
          let bestPreBounceLen = 2;
          let bestPostBounceLen = 0;
          let bestBounceY: number | null = null;

          // Extend existing chains ending at u
          const prevEdges = incomingByNode.get(nodeKey(p1, i1));
          if (prevEdges) {
            for (const pk of prevEdges) {
              const prevSt = states.get(pk);
              if (!prevSt) continue;
              const a = prevSt.u;
              const dt01 = Math.max(dtDefault * 0.5, u.timestampSec - a.timestampSec);
              const vx01 = (u.x - a.x) / dt01;
              const vy01 = (u.y - a.y) / dt01;

              const dvx = vx12 - vx01;
              const dvy = vy12 - vy01;

              const v0Mag = Math.hypot(vx01, vy01);
              const v1Mag = Math.hypot(vx12, vy12);

              // Detect downward -> upward vertical reversal (legitimate ground bounce!)
              // Must have >= 3 pre-bounce frames, matching ball color, tight lateral continuity,
              // and genuine upward rebound. Strong bounce barrier prevents inventing fake V-shapes!
              const isBounceKink =
                !prevSt.bounced &&
                prevSt.preBounceLen >= 3 &&
                vy01 > 0.12 &&
                vy12 < -0.22 * Math.max(0.2, v1Mag) &&
                Math.abs(dvx) < 0.38 &&
                stepRgbDist <= 85 &&
                Math.sign(vx01 || 1) * Math.sign(vx12 || 1) >= 0;

              let accelCost = 0;
              let nextBounced = prevSt.bounced;
              let nextPreLen = prevSt.preBounceLen;
              let nextPostLen = prevSt.postBounceLen;
              let nextBounceY = prevSt.bounceY;

              if (isBounceKink) {
                nextBounced = true;
                nextPostLen = 1;
                nextBounceY = u.y;
                // Moderate barrier: prevents gluing weak noise, while real 4+ frame bounce paths pass easily!
                accelCost = 1.45 + Math.abs(dvx) * 1.2;
              } else {
                const cosSim =
                  v0Mag > 1e-4 && v1Mag > 1e-4
                    ? (vx01 * vx12 + vy01 * vy12) / (v0Mag * v1Mag)
                    : 1;
                // Strictly forbid sharp bends / zig-zags / bat-swing loops!
                const minCos = prevSt.bounced ? 0.82 : 0.72;
                if (cosSim < minCos) continue;

                const dvMag = Math.hypot(dvx, dvy);
                const relChange = dvMag / Math.max(0.15, v0Mag);
                if (relChange > 0.62 && dvMag > 0.28) continue;
                accelCost = relChange * 1.65 + (1 - cosSim) * 2.2;
                if (prevSt.bounced) nextPostLen++;
                else nextPreLen++;
              }

              const candidateScore =
                prevSt.score +
                (v.isSeed ? 7.0 : v.score * 1.4) +
                0.95 -
                gapPenalty -
                colorJumpCost -
                accelCost;

              if (candidateScore > bestScoreForUV) {
                bestScoreForUV = candidateScore;
                bestPrevKey = pk;
                bestBounced = nextBounced;
                bestChainLen = prevSt.chainLen + 1;
                bestPreBounceLen = nextPreLen;
                bestPostBounceLen = nextPostLen;
                bestBounceY = nextBounceY;
              }
            }
          }

          addEdge(
            edgeKey(p1, i1, p2, i2),
            {
              score: bestScoreForUV,
              prevEdgeKey: bestPrevKey,
              u,
              v,
              bounced: bestBounced,
              chainLen: bestChainLen,
              preBounceLen: bestPreBounceLen,
              postBounceLen: bestPostBounceLen,
              bounceY: bestBounceY,
            },
            p2,
            i2
          );
        }
      }
    }
  }

  // Reconstruct globally highest-scoring path (MUST hit max possible user anchors — e.g. Release + Bounce!)
  let bestEndState: EdgeState | null = null;
  let bestGlobalScore = -Infinity;
  let bestAnchorHits = 0;
  const requiredAnchors = anchors.length;

  for (const st of states.values()) {
    // Reject incomplete V-shapes (fewer than 3 post-bounce frames) or physically impossible rebounds
    // that shoot back above the release height!
    if (st.bounced && st.postBounceLen < 3) continue;

    const chain: GraphNode[] = [st.v, st.u];
    let cur = st.prevEdgeKey;
    let anchorHits = (st.v.isSeed ? 1 : 0) + (st.u.isSeed ? 1 : 0);
    while (cur) {
      const pst = states.get(cur);
      if (!pst) break;
      chain.push(pst.u);
      if (pst.u.isSeed) anchorHits++;
      cur = pst.prevEdgeKey;
    }

    if (chain.length < 3) continue;
    if (requiredAnchors > 0 && anchorHits === 0) continue;

    const first = chain[chain.length - 1];
    const last = chain[0];
    const disp = Math.hypot(last.x - first.x, last.y - first.y);
    if (disp < minDisplacementOverSpan && requiredAnchors < 2) continue;

    // Physical rebound sanity: a ball bouncing on the pitch cannot rebound far ABOVE its release point
    if (st.bounced && last.y < first.y - 0.1) continue;

    // Score favors sustained clean ball trajectories (strong quality per frame + genuine duration)
    const avgPerNode = st.score / chain.length;
    const effective =
      avgPerNode * 1.5 + st.score * 0.45 + disp * 3.0 + anchorHits * 100.0;
    if (
      anchorHits > bestAnchorHits ||
      (anchorHits === bestAnchorHits && effective > bestGlobalScore)
    ) {
      bestAnchorHits = anchorHits;
      bestGlobalScore = effective;
      bestEndState = st;
    }
  }

  if (!bestEndState || (requiredAnchors >= 2 && bestAnchorHits < requiredAnchors)) {
    // If user marked >= 2 anchors (e.g. Release + Bounce) directly, connect & bridge them cleanly!
    if (anchors.length >= 2) {
      const sortedAnchors = [...anchors].sort((a, b) => a.frameIndex - b.frameIndex);
      const bridged: RansacTrackedPoint[] = [];
      for (let i = 0; i < sortedAnchors.length; i++) {
        const curr = sortedAnchors[i];
        const pktCurr = packets.find((p) => p.frameIndex === curr.frameIndex);
        if (i > 0) {
          const prev = sortedAnchors[i - 1];
          const gap = Math.max(1, curr.frameIndex - prev.frameIndex);
          for (let f = prev.frameIndex + 1; f < curr.frameIndex; f++) {
            const alpha = (f - prev.frameIndex) / gap;
            const pkt = packets.find((p) => p.frameIndex === f);
            bridged.push({
              frameIndex: f,
              timestampSec: pkt?.timestampSec ?? f * dtDefault,
              x2d: clamp(prev.x2d + (curr.x2d - prev.x2d) * alpha, 0, 1),
              y2d: clamp(prev.y2d + (curr.y2d - prev.y2d) * alpha, 0, 1),
              radiusPx: 6,
              confidence: 0.8,
              isManual: false,
              isInterpolated: true,
            });
          }
        }
        bridged.push({
          frameIndex: curr.frameIndex,
          timestampSec: pktCurr?.timestampSec ?? curr.frameIndex * dtDefault,
          x2d: clamp(curr.x2d, 0, 1),
          y2d: clamp(curr.y2d, 0, 1),
          radiusPx: 6,
          confidence: 1,
          isManual: true,
          isInterpolated: false,
        });
      }
      return bridged;
    }
    if (anchors.length === 1) {
      const a0 = anchors[0];
      const seedPkt = packets.find((p) => p.frameIndex === a0.frameIndex);
      return [
        {
          frameIndex: a0.frameIndex,
          timestampSec: seedPkt?.timestampSec ?? a0.frameIndex * dtDefault,
          x2d: clamp(a0.x2d, 0, 1),
          y2d: clamp(a0.y2d, 0, 1),
          radiusPx: 6,
          confidence: 1,
          isManual: true,
          isInterpolated: false,
        },
      ];
    }
    return [];
  }

  // Extract winning node sequence in chronological order
  const rawChain: GraphNode[] = [bestEndState.v, bestEndState.u];
  let currKey = bestEndState.prevEdgeKey;
  while (currKey) {
    const prevSt = states.get(currKey);
    if (!prevSt) break;
    rawChain.push(prevSt.u);
    currKey = prevSt.prevEdgeKey;
  }
  rawChain.reverse();

  // Fill any occluded/skipped frames smoothly by linear interpolation between adjacent Viterbi nodes
  const output: RansacTrackedPoint[] = [];
  for (let i = 0; i < rawChain.length; i++) {
    const curr = rawChain[i];
    if (i > 0) {
      const prev = rawChain[i - 1];
      const gap = curr.frameIndex - prev.frameIndex;
      if (gap > 1) {
        for (let f = prev.frameIndex + 1; f < curr.frameIndex; f++) {
          const alpha = (f - prev.frameIndex) / gap;
          const pkt = packets.find((p) => p.frameIndex === f);
          output.push({
            frameIndex: f,
            timestampSec: pkt?.timestampSec ?? f * dtDefault,
            x2d: clamp(prev.x + (curr.x - prev.x) * alpha, 0, 1),
            y2d: clamp(prev.y + (curr.y - prev.y) * alpha, 0, 1),
            radiusPx: (prev.radiusPx + curr.radiusPx) * 0.5,
            confidence: 0.6,
            isManual: false,
            isInterpolated: true,
          });
        }
      }
    }

    output.push({
      frameIndex: curr.frameIndex,
      timestampSec: curr.timestampSec,
      x2d: clamp(curr.x, 0, 1),
      y2d: clamp(curr.y, 0, 1),
      radiusPx: curr.radiusPx,
      confidence: curr.isSeed ? 1 : curr.score,
      isManual: curr.isSeed,
      isInterpolated: false,
    });
  }

  return output;
}
