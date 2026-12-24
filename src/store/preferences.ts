import { getActiveDatabase } from '@/platform';
import type { ThemeMode } from '@/platform/types';

export const PREFERENCE_KEYS = {
  theme: 'theme',
  fontSize: 'fontSize',
  lineHeight: 'lineHeight',
} as const;

export type PreferenceKey = (typeof PREFERENCE_KEYS)[keyof typeof PREFERENCE_KEYS];

export const FONT_SIZE_MIN = 14;
export const FONT_SIZE_MAX = 24;
export const FONT_SIZE_STEP = 1;
export const DEFAULT_FONT_SIZE = 17;
export const LINE_HEIGHT_MIN = 1.5;
export const LINE_HEIGHT_MAX = 2.2;
export const LINE_HEIGHT_STEP = 0.05;
export const DEFAULT_LINE_HEIGHT = 1.85;

export interface StoredPreferences {
  theme?: ThemeMode;
  fontSize?: number;
  lineHeight?: number;
}

export function clampFontSize(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_FONT_SIZE;
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(n)));
}

export function clampLineHeight(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_LINE_HEIGHT;
  return Math.round(Math.min(LINE_HEIGHT_MAX, Math.max(LINE_HEIGHT_MIN, n)) * 100) / 100;
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'cobalt' || value === 'jade';
}

/** Reads one UI preference from the Dexie settings table. Failures degrade to the fallback. */
export async function readPreference<T>(key: PreferenceKey, fallback: T): Promise<T> {
  try {
    const record = await getActiveDatabase().settings.get(key);
    if (!record) return fallback;
    return JSON.parse(record.valueJson) as T;
  } catch {
    return fallback;
  }
}

export async function writePreference(key: PreferenceKey, value: unknown): Promise<void> {
  try {
    await getActiveDatabase().settings.put({
      key,
      valueJson: JSON.stringify(value),
      updatedAt: Date.now(),
    });
  } catch {
    // Preference persistence is best-effort; localStorage still mirrors the theme.
  }
}

export async function loadStoredPreferences(): Promise<StoredPreferences> {
  try {
    const rows = await getActiveDatabase().settings.bulkGet([
      PREFERENCE_KEYS.theme,
      PREFERENCE_KEYS.fontSize,
      PREFERENCE_KEYS.lineHeight,
    ]);
    const result: StoredPreferences = {};
    const [themeRow, fontRow, lineRow] = rows;
    if (themeRow) {
      try {
        const value: unknown = JSON.parse(themeRow.valueJson);
        if (isThemeMode(value)) result.theme = value;
      } catch { /* ignore malformed preference */ }
    }
    if (fontRow) {
      try {
        result.fontSize = clampFontSize(JSON.parse(fontRow.valueJson));
      } catch { /* ignore */ }
    }
    if (lineRow) {
      try {
        result.lineHeight = clampLineHeight(JSON.parse(lineRow.valueJson));
      } catch { /* ignore */ }
    }
    return result;
  } catch {
    return {};
  }
}
