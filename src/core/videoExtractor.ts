export interface ExtractedClip {
  frames: HTMLCanvasElement[];
  timestampsSec: number[];
  effectiveFps: number;
}

function waitForEvent(el: HTMLElement, eventName: string, timeoutMs = 1500): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      el.removeEventListener(eventName, finish);
      resolve();
    };
    el.addEventListener(eventName, finish);
    window.setTimeout(finish, timeoutMs);
  });
}

/**
 * Extract continuous, sequential frames from an uploaded or recorded video URL.
 *
 * Uses hardware `requestVideoFrameCallback` during sequential playback whenever supported
 * (Chrome, Safari iOS 15.4+, Edge, Android) to eliminate H.264/HEVC keyframe-seek
 * stuttering, skipped frames, and duplicate frames. Falls back cleanly to `seeked`
 * stepping on older browsers.
 */
export async function extractContinuousVideoFrames(
  url: string,
  startSec: number,
  endSec: number,
  declaredFps: number,
  onProgress: (frac: number) => void
): Promise<ExtractedClip> {
  const video = document.createElement('video');
  video.src = url;
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';

  await new Promise<void>((resolve, reject) => {
    if (video.readyState >= 1) {
      resolve();
      return;
    }
    video.onloadedmetadata = () => resolve();
    video.onerror = () => reject(new Error('Failed to decode video file.'));
  });

  const maxW = 640;
  const scale = video.videoWidth > maxW ? maxW / video.videoWidth : 1;
  const w = Math.max(320, Math.round((video.videoWidth || 640) * scale));
  const h = Math.max(180, Math.round((video.videoHeight || 360) * scale));

  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : endSec;
  const safeStart = Math.max(0, Math.min(startSec, Math.max(0, duration - 0.1)));
  const safeEnd = Math.max(safeStart + 0.1, Math.min(endSec, duration));
  const clipDur = safeEnd - safeStart;
  const maxFrames = 150;

  const frames: HTMLCanvasElement[] = [];
  const timestampsSec: number[] = [];

  const captureCurrent = (relTimeSec: number) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    if (ctx) ctx.drawImage(video, 0, 0, w, h);
    frames.push(c);
    timestampsSec.push(Math.max(0, relTimeSec));
  };

  // Seek once to startSec
  if (Math.abs(video.currentTime - safeStart) > 0.01) {
    video.currentTime = safeStart;
    await waitForEvent(video, 'seeked', 1200);
  }

  const hasRVFC =
    typeof (video as HTMLVideoElement & { requestVideoFrameCallback?: unknown }).requestVideoFrameCallback === 'function';

  if (hasRVFC) {
    type RVFCCallback = (now: number, meta: { mediaTime: number }) => void;
    const rVFCVideo = video as HTMLVideoElement & {
      requestVideoFrameCallback: (cb: RVFCCallback) => number;
      cancelVideoFrameCallback: (id: number) => void;
    };

    // Slow playback slightly for high-FPS clips so every decoded frame is captured without vsync drops
    const targetPlayRate = declaredFps > 60 ? 0.5 : 0.75;
    video.playbackRate = targetPlayRate;

    await new Promise<void>((resolve) => {
      let finished = false;
      let lastMediaTime = -1;
      let cbId = 0;

      // Minimum frame spacing so 120/240fps clips over >2s don't hit maxFrames before safeEnd
      const minStepSec = clipDur > 2.2 ? clipDur / maxFrames : 0.004;

      const finish = () => {
        if (finished) return;
        finished = true;
        try {
          rVFCVideo.cancelVideoFrameCallback(cbId);
        } catch {
          // ignore
        }
        video.pause();
        resolve();
      };

      // Safety timeout so broken streams never hang
      const safetyMs = Math.max(4000, Math.round((clipDur / targetPlayRate) * 1000 + 3500));
      const timer = window.setTimeout(finish, safetyMs);

      const onFrame: RVFCCallback = (_now, meta) => {
        if (finished) return;
        const mt = meta.mediaTime;
        if (mt >= safeStart - 0.01 && mt <= safeEnd + 0.02) {
          if (lastMediaTime < 0 || mt - lastMediaTime >= minStepSec) {
            captureCurrent(mt - safeStart);
            lastMediaTime = mt;
            onProgress(Math.min(1, (mt - safeStart) / Math.max(0.05, clipDur)));
          }
        }
        if (mt >= safeEnd || frames.length >= maxFrames || video.ended) {
          window.clearTimeout(timer);
          finish();
          return;
        }
        cbId = rVFCVideo.requestVideoFrameCallback(onFrame);
      };

      video.onended = () => {
        window.clearTimeout(timer);
        finish();
      };

      cbId = rVFCVideo.requestVideoFrameCallback(onFrame);
      video.play().catch(() => {
        window.clearTimeout(timer);
        finish();
      });
    });
  }

  // Fallback to seeked stepping only if rVFC isn't supported or produced < 6 frames
  if (frames.length < 6) {
    frames.length = 0;
    timestampsSec.length = 0;
    const targetFps = Math.min(60, Math.max(15, declaredFps));
    const total = Math.max(8, Math.min(maxFrames, Math.round(clipDur * targetFps)));

    for (let i = 0; i < total; i++) {
      const t = safeStart + (i / Math.max(1, total - 1)) * clipDur;
      const targetTime = Math.min(Math.max(0, duration - 0.01), t);
      if (Math.abs(video.currentTime - targetTime) > 0.004) {
        video.currentTime = targetTime;
        await waitForEvent(video, 'seeked', 600);
      }
      captureCurrent(t - safeStart);
      onProgress((i + 1) / total);
    }
  }

  // Release temporary video element memory immediately
  video.pause();
  video.src = '';
  video.load();

  const spanSec =
    timestampsSec.length >= 2
      ? Math.max(0.05, timestampsSec[timestampsSec.length - 1] - timestampsSec[0])
      : clipDur;
  const effectiveFps = Math.max(10, Math.round((frames.length - 1) / spanSec));

  return {
    frames,
    timestampsSec,
    effectiveFps,
  };
}
