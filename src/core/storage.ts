import type { CalibrationProfile, DeliveryRecord } from '../types/cricket';

const PROFILES_KEY = 'hawktrack_calibration_profiles_v1';
const DELIVERIES_KEY = 'hawktrack_session_deliveries_v1';

export function loadCalibrationProfiles(): CalibrationProfile[] {
  try {
    const raw = localStorage.getItem(PROFILES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveCalibrationProfile(profile: CalibrationProfile): CalibrationProfile[] {
  const existing = loadCalibrationProfiles().filter((p) => p.id !== profile.id);
  const next = [profile, ...existing].slice(0, 12);
  try {
    localStorage.setItem(PROFILES_KEY, JSON.stringify(next));
  } catch {
    // ignore quota errors
  }
  return next;
}

export function deleteCalibrationProfile(id: string): CalibrationProfile[] {
  const next = loadCalibrationProfiles().filter((p) => p.id !== id);
  try {
    localStorage.setItem(PROFILES_KEY, JSON.stringify(next));
  } catch {
    // ignore quota errors
  }
  return next;
}

export function loadSessionDeliveries(): DeliveryRecord[] {
  try {
    const raw = localStorage.getItem(DELIVERIES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveSessionDelivery(record: DeliveryRecord): DeliveryRecord[] {
  const existing = loadSessionDeliveries().filter((d) => d.id !== record.id);
  const next = [record, ...existing].slice(0, 50);
  try {
    localStorage.setItem(DELIVERIES_KEY, JSON.stringify(next));
  } catch {
    // ignore quota errors
  }
  return next;
}

export function deleteSessionDelivery(id: string): DeliveryRecord[] {
  const next = loadSessionDeliveries().filter((d) => d.id !== id);
  try {
    localStorage.setItem(DELIVERIES_KEY, JSON.stringify(next));
  } catch {
    // ignore quota errors
  }
  return next;
}

export function clearSessionDeliveries(): void {
  try {
    localStorage.removeItem(DELIVERIES_KEY);
  } catch {
    // ignore quota errors
  }
}
