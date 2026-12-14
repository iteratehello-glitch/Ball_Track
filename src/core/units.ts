import type { DistanceUnit, PitchConfig, SpeedUnit } from '../types/cricket';

export const METERS_PER_YARD = 0.9144;
export const METERS_PER_FOOT = 0.3048;

export interface PitchPreset {
  name: string;
  shortLabel: string;
  lengthMeters: number;
  widthMeters: number;
  description: string;
}

export const PITCH_PRESETS: PitchPreset[] = [
  {
    name: 'Standard 22 yds',
    shortLabel: '22 yd',
    lengthMeters: 20.12,
    widthMeters: 3.05,
    description: 'Regulation international pitch (20.12m)',
  },
  {
    name: 'Junior 18 yds',
    shortLabel: '18 yd',
    lengthMeters: 16.46,
    widthMeters: 2.8,
    description: 'U13 / Junior cricket pitch (16.46m)',
  },
  {
    name: 'Box/Turf 16 yds',
    shortLabel: '16 yd',
    lengthMeters: 14.63,
    widthMeters: 2.6,
    description: 'Indoor / box / turf cricket (14.63m)',
  },
  {
    name: 'Gully 12 yds',
    shortLabel: '12 yd',
    lengthMeters: 10.97,
    widthMeters: 2.4,
    description: 'Short gully / backyard pitch (10.97m)',
  },
  {
    name: 'Mini 8 yds',
    shortLabel: '8 yd',
    lengthMeters: 7.32,
    widthMeters: 2.0,
    description: 'Small indoor / street / kids pitch (7.32m)',
  },
];

export interface StumpPreset {
  name: string;
  heightMeters: number;
  widthMeters: number;
}

export const STUMP_PRESETS: StumpPreset[] = [
  { name: 'Standard (71.1 × 22.86 cm)', heightMeters: 0.711, widthMeters: 0.2286 },
  { name: 'Junior (68.6 × 20.3 cm)', heightMeters: 0.686, widthMeters: 0.203 },
  { name: 'Box / Custom (65 × 22 cm)', heightMeters: 0.65, widthMeters: 0.22 },
];

export const DEFAULT_PITCH_CONFIG: PitchConfig = {
  lengthMeters: 20.12,
  widthMeters: 3.05,
  stumpHeightMeters: 0.711,
  stumpWidthMeters: 0.2286,
  ballDiameterMeters: 0.072,
  unit: 'm',
  presetName: 'Standard 22 yds',
  viewMode: 'full',
  visibleFraction: 0.55,
};

export function metersToUnit(meters: number, unit: DistanceUnit): number {
  switch (unit) {
    case 'yd':
      return meters / METERS_PER_YARD;
    case 'ft':
      return meters / METERS_PER_FOOT;
    default:
      return meters;
  }
}

export function unitToMeters(value: number, unit: DistanceUnit): number {
  switch (unit) {
    case 'yd':
      return value * METERS_PER_YARD;
    case 'ft':
      return value * METERS_PER_FOOT;
    default:
      return value;
  }
}

export function formatDistance(meters: number, unit: DistanceUnit, decimals = 2): string {
  const val = metersToUnit(meters, unit);
  return `${val.toFixed(decimals)} ${unit}`;
}

export function kmhToMph(kmh: number): number {
  return kmh * 0.621371;
}

export function formatSpeed(kmh: number, unit: SpeedUnit): string {
  if (!Number.isFinite(kmh) || kmh <= 0) return '—';
  if (unit === 'mph') return `${kmhToMph(kmh).toFixed(1)} mph`;
  return `${kmh.toFixed(1)} km/h`;
}

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
