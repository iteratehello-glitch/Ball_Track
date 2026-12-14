import { Activity, Camera, Compass, History, PlayCircle } from 'lucide-react';
import type { AppMode, WorkflowStep } from '../types/cricket';

interface HeaderProps {
  step: WorkflowStep;
  onStepChange: (step: WorkflowStep) => void;
  mode: AppMode;
  onModeChange: (mode: AppMode) => void;
  canProceedToCalibrate: boolean;
  canProceedToTrack: boolean;
  canProceedToReplay: boolean;
  sessionCount: number;
  onOpenSessions: () => void;
}

const STEPS: Array<{ id: WorkflowStep; label: string; short: string; icon: typeof Camera }> = [
  { id: 1, label: 'Capture / Upload', short: 'Input', icon: Camera },
  { id: 2, label: 'Map Pitch', short: 'Pitch', icon: Compass },
  { id: 3, label: 'Track & Inspect', short: 'Track', icon: Activity },
  { id: 4, label: '3D Replay & DRS', short: 'Replay', icon: PlayCircle },
];

export function Header({
  step,
  onStepChange,
  mode,
  onModeChange,
  canProceedToCalibrate,
  canProceedToTrack,
  canProceedToReplay,
  sessionCount,
  onOpenSessions,
}: HeaderProps) {
  const isEnabled = (s: WorkflowStep) => {
    if (s === 1) return true;
    if (s === 2) return canProceedToCalibrate;
    if (s === 3) return canProceedToTrack;
    return canProceedToReplay;
  };

  return (
    <header className="sticky top-0 z-40 border-b border-slate-800/80 bg-[#070b12]/95 backdrop-blur-md pt-safe">
      <div className="mx-auto max-w-6xl px-3 sm:px-5">
        {/* Top Row: Brand + Mode Toggle + Sessions */}
        <div className="flex h-14 items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-500 to-teal-700 shadow-lg shadow-emerald-950/60">
              <svg viewBox="0 0 24 24" className="h-5 w-5 text-white" fill="none" stroke="currentColor" strokeWidth="2.2">
                <circle cx="12" cy="12" r="9" strokeOpacity="0.45" />
                <path d="M5 16C8.5 11.5 13 8.5 19 6.5" strokeLinecap="round" />
                <circle cx="16.5" cy="7.5" r="2.2" fill="#f43f5e" stroke="none" />
              </svg>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h1 className="truncate text-sm sm:text-base font-bold tracking-tight text-white">
                  HawkTrack <span className="text-emerald-400">DRS</span>
                </h1>
                <span className="hidden sm:inline-block rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-300 border border-emerald-500/25">
                  Client CV
                </span>
              </div>
              <p className="truncate text-[11px] text-slate-400 hidden sm:block">
                Mobile Ball Tracking, Pitch Mapping &amp; LBW Engine
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {/* Batsman / No Batsman quick mode switch */}
            <div
              className="flex rounded-lg bg-slate-900/90 p-0.5 border border-slate-700/70"
              role="group"
              aria-label="Tracking Mode"
            >
              <button
                type="button"
                onClick={() => onModeChange('no-batsman')}
                className={`rounded-md px-2 sm:px-2.5 py-1 text-[11px] font-semibold transition ${
                  mode === 'no-batsman'
                    ? 'bg-emerald-500 text-slate-950 shadow'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                No Bat
              </button>
              <button
                type="button"
                onClick={() => onModeChange('batsman')}
                className={`rounded-md px-2 sm:px-2.5 py-1 text-[11px] font-semibold transition ${
                  mode === 'batsman'
                    ? 'bg-sky-400 text-slate-950 shadow'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                Batsman
              </button>
            </div>

            <button
              type="button"
              onClick={onOpenSessions}
              className="flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-900/90 px-2.5 py-1.5 text-xs font-semibold text-slate-200 hover:border-emerald-500/50 hover:text-white transition"
              title="Session History & Pitch Map"
            >
              <History className="h-3.5 w-3.5 text-emerald-400" />
              <span className="hidden sm:inline">Sessions</span>
              <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-emerald-500/20 px-1 text-[10px] font-bold text-emerald-300 tabular-nums">
                {sessionCount}
              </span>
            </button>
          </div>
        </div>

        {/* 4-Step Workflow Bar */}
        <nav className="flex gap-1.5 pb-2.5 overflow-x-auto no-scrollbar" aria-label="Workflow steps">
          {STEPS.map((s) => {
            const Icon = s.icon;
            const active = step === s.id;
            const enabled = isEnabled(s.id);
            return (
              <button
                key={s.id}
                type="button"
                disabled={!enabled}
                onClick={() => onStepChange(s.id)}
                className={`flex flex-1 min-w-[78px] items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-semibold transition border ${
                  active
                    ? 'border-emerald-400/70 bg-emerald-500/15 text-emerald-300 shadow-inner shadow-emerald-500/10'
                    : enabled
                    ? 'border-slate-800 bg-slate-900/60 text-slate-300 hover:bg-slate-800/80 hover:text-white'
                    : 'border-slate-900 bg-slate-950/40 text-slate-600 cursor-not-allowed'
                }`}
              >
                <span
                  className={`flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${
                    active ? 'bg-emerald-400 text-slate-950' : enabled ? 'bg-slate-700 text-slate-200' : 'bg-slate-900 text-slate-600'
                  }`}
                >
                  {s.id}
                </span>
                <Icon className="h-3.5 w-3.5 hidden md:inline shrink-0" />
                <span className="sm:hidden truncate">{s.short}</span>
                <span className="hidden sm:inline truncate">{s.label}</span>
              </button>
            );
          })}
        </nav>
      </div>
    </header>
  );
}
