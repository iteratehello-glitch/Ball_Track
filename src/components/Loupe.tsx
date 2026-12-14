import { useEffect, useRef } from 'react';

interface LoupeProps {
  /** Source canvas holding the current video/camera frame */
  sourceCanvas: HTMLCanvasElement | null;
  /** Normalized [0..1] pointer coordinate inside the source frame */
  normX: number;
  normY: number;
  /** Screen position (px relative to overlay container) for positioning the loupe */
  overlayWidth: number;
  overlayHeight: number;
  label: string;
  visible: boolean;
  zoom?: number;
}

/**
 * Offset magnified zoom loupe shown above the user's finger when dragging
 * pitch calibration corners or stump markers on touchscreens.
 */
export function Loupe({
  sourceCanvas,
  normX,
  normY,
  overlayWidth,
  overlayHeight,
  label,
  visible,
  zoom = 3.2,
}: LoupeProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const size = 112;

  useEffect(() => {
    if (!visible || !sourceCanvas || !canvasRef.current) return;
    const ctx = canvasRef.current.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, size, size);
    ctx.fillStyle = '#070b12';
    ctx.fillRect(0, 0, size, size);

    const srcW = sourceCanvas.width;
    const srcH = sourceCanvas.height;
    const sampleW = size / zoom;
    const sampleH = size / zoom;
    const sx = normX * srcW - sampleW / 2;
    const sy = normY * srcH - sampleH / 2;

    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(sourceCanvas, sx, sy, sampleW, sampleH, 0, 0, size, size);

    // Crosshair reticle
    ctx.strokeStyle = 'rgba(16, 185, 129, 0.95)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(size / 2, 8);
    ctx.lineTo(size / 2, size - 8);
    ctx.moveTo(8, size / 2);
    ctx.lineTo(size - 8, size / 2);
    ctx.stroke();

    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, 5, 0, Math.PI * 2);
    ctx.stroke();
  }, [visible, sourceCanvas, normX, normY, zoom]);

  if (!visible) return null;

  const px = normX * overlayWidth;
  const py = normY * overlayHeight;
  // Position loupe cleanly above finger, clamped inside container
  const left = Math.max(8, Math.min(overlayWidth - size - 8, px - size / 2));
  const top = py > size + 36 ? py - size - 34 : Math.min(overlayHeight - size - 8, py + 34);

  return (
    <div
      className="pointer-events-none absolute z-30 flex flex-col items-center gap-1"
      style={{ left, top }}
    >
      <div className="overflow-hidden rounded-full border-2 border-emerald-400 shadow-2xl shadow-black/80 bg-slate-950">
        <canvas ref={canvasRef} width={size} height={size} className="block" />
      </div>
      <span className="rounded-full bg-slate-950/90 border border-emerald-500/40 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-emerald-300 shadow">
        {label}
      </span>
    </div>
  );
}
