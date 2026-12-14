import { Trash2, X } from 'lucide-react';
import type { DeliveryRecord, SpeedUnit } from '../types/cricket';
import { formatDistance, formatSpeed } from '../core/units';

interface SessionModalProps {
  open: boolean;
  onClose: () => void;
  deliveries: DeliveryRecord[];
  speedUnit: SpeedUnit;
  onDelete: (id: string) => void;
  onClearAll: () => void;
  onLoadDelivery: (record: DeliveryRecord) => void;
}

export function SessionModal({
  open,
  onClose,
  deliveries,
  speedUnit,
  onDelete,
  onClearAll,
  onLoadDelivery,
}: SessionModalProps) {
  if (!open) return null;

  const avgSpeed =
    deliveries.length > 0
      ? deliveries.reduce((acc, d) => acc + d.telemetry.releaseSpeedKmh, 0) / deliveries.length
      : 0;

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-sm p-0 sm:p-4">
      <div className="broadcast-card flex max-h-[90dvh] w-full max-w-3xl flex-col rounded-t-2xl sm:rounded-2xl overflow-hidden border-slate-700">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3.5">
          <div>
            <h2 className="text-base font-bold text-white">Session History &amp; Pitch Map</h2>
            <p className="text-xs text-slate-400">
              {deliveries.length} tracked deliveries
              {deliveries.length > 0 ? ` • Avg Release ${formatSpeed(avgSpeed, speedUnit)}` : ''}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {deliveries.length > 0 && (
              <button
                type="button"
                onClick={onClearAll}
                className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-xs font-semibold text-rose-300 hover:bg-rose-500/20"
              >
                Clear All
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 bg-slate-900 p-1.5 text-slate-300 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="overflow-y-auto p-4 space-y-4">
          {deliveries.length === 0 ? (
            <div className="py-10 text-center text-sm text-slate-400">
              No saved deliveries yet. Analyze a ball and tap <strong className="text-white">Save Delivery to Session</strong> to build your Pitch Map and Stump Beehive.
            </div>
          ) : (
            <>
              {/* Combined Pitch Map + Stump Beehive */}
              <div className="grid gap-3 sm:grid-cols-2">
                {/* Combined Pitch Map */}
                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                  <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-2">
                    Combined Pitch Map (Bounce Points)
                  </div>
                  <svg viewBox="0 0 180 220" className="w-full max-h-[200px] mx-auto rounded-lg bg-[#203324]">
                    {/* Pitch strip */}
                    <rect x="40" y="10" width="100" height="200" fill="#b49a73" />
                    {/* Zone bands */}
                    <rect x="40" y="10" width="100" height="20" fill="#ef4444" fillOpacity="0.25" />
                    <rect x="40" y="30" width="100" height="28" fill="#f59e0b" fillOpacity="0.25" />
                    <rect x="40" y="58" width="100" height="34" fill="#10b981" fillOpacity="0.25" />
                    <rect x="40" y="92" width="100" height="50" fill="#38bdf8" fillOpacity="0.2" />
                    {/* Striker stumps */}
                    <line x1="78" y1="12" x2="102" y2="12" stroke="#f8fafc" strokeWidth="3" />
                    <line x1="40" y1="26" x2="140" y2="26" stroke="#f8fafc" strokeWidth="1" strokeDasharray="3 2" />
                    {/* Bounce dots */}
                    {deliveries.map((d) => {
                      const bx = d.telemetry.bouncePos?.x ?? 0;
                      const by = d.telemetry.bouncePos?.y ?? d.pitchConfig.lengthMeters * 0.65;
                      const cx = 90 + (bx / Math.max(0.5, d.pitchConfig.widthMeters * 0.5)) * 46;
                      const ratioFromStriker = Math.max(0, Math.min(1, (d.pitchConfig.lengthMeters - by) / Math.max(1, d.pitchConfig.lengthMeters)));
                      const cy = 12 + ratioFromStriker * 190;
                      const color = d.telemetry.hitsStumpsNoBat === 'Hitting' ? '#f43f5e' : '#fbbf24';
                      return <circle key={d.id} cx={Math.max(44, Math.min(136, cx))} cy={cy} r="5.5" fill={color} stroke="#0f172a" strokeWidth="1.5" />;
                    })}
                  </svg>
                </div>

                {/* Combined Stump Beehive */}
                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                  <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-2">
                    Stump Beehive (Crease Arrival)
                  </div>
                  <svg viewBox="0 0 180 220" className="w-full max-h-[200px] mx-auto rounded-lg bg-[#0c1421]">
                    {/* Ground line */}
                    <line x1="15" y1="190" x2="165" y2="190" stroke="#334155" strokeWidth="2" />
                    {/* 3 Stumps */}
                    <rect x="66" y="75" width="7" height="115" rx="2" fill="#e2e8f0" fillOpacity="0.85" />
                    <rect x="86.5" y="75" width="7" height="115" rx="2" fill="#e2e8f0" fillOpacity="0.85" />
                    <rect x="107" y="75" width="7" height="115" rx="2" fill="#e2e8f0" fillOpacity="0.85" />
                    <line x1="66" y1="73" x2="114" y2="73" stroke="#fbbf24" strokeWidth="3" />
                    {/* Ball arrival dots */}
                    {deliveries.map((d) => {
                      const sp = d.telemetry.stumpPlanePos ?? { x: 0, y: 0, z: 0.4 };
                      const cx = 90 + sp.x * 165;
                      const cy = 190 - sp.z * 162;
                      const color = d.telemetry.hitsStumpsNoBat === 'Hitting' ? '#f43f5e' : d.telemetry.hitsStumpsNoBat === "Umpire's Call" ? '#f59e0b' : '#38bdf8';
                      return <circle key={d.id} cx={Math.max(16, Math.min(164, cx))} cy={Math.max(18, Math.min(186, cy))} r="6" fill={color} stroke="#f8fafc" strokeWidth="1.2" />;
                    })}
                  </svg>
                </div>
              </div>

              {/* Delivery List */}
              <div className="space-y-2">
                {deliveries.map((d) => (
                  <div
                    key={d.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/70 px-3 py-2.5"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onLoadDelivery(d);
                        onClose();
                      }}
                      className="flex-1 text-left min-w-[180px]"
                    >
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-white">{d.label}</span>
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-emerald-300">
                          {d.mode === 'batsman' ? d.lbwVerdict?.finalVerdict ?? 'LBW' : d.telemetry.hitsStumpsNoBat}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-400 tabular-nums">
                        {formatSpeed(d.telemetry.releaseSpeedKmh, speedUnit)} • {d.telemetry.lengthZone} / {d.telemetry.lineZone} • {formatDistance(d.pitchConfig.lengthMeters, d.pitchConfig.unit)}
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => onDelete(d.id)}
                      className="rounded-lg p-1.5 text-slate-500 hover:bg-rose-500/15 hover:text-rose-400"
                      title="Delete delivery"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
