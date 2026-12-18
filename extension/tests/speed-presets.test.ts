import { describe, expect, it } from 'vitest';
import {
  SPEED_PRESETS,
  detectMatchingSpeedPreset,
  getSpeedPresetById,
} from '../src/shared/speed-presets';
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/shared/settings';

describe('Speed optimization preset combos', () => {
  it('provides 4 distinct curated usage presets whose values all survive sanitizeSettings unchanged', () => {
    expect(SPEED_PRESETS).toHaveLength(4);
    const ids = new Set(SPEED_PRESETS.map((p) => p.id));
    expect(ids.size).toBe(4);

    for (const preset of SPEED_PRESETS) {
      const sanitized = sanitizeSettings({
        ...DEFAULT_SETTINGS,
        ...preset.values,
      });
      expect(sanitized.vadPauseMs).toBe(preset.values.vadPauseMs);
      expect(sanitized.vadMaxSegmentMs).toBe(preset.values.vadMaxSegmentMs);
      expect(sanitized.lookaheadSeconds).toBe(preset.values.lookaheadSeconds);
      expect(sanitized.backpressureMax).toBe(preset.values.backpressureMax);
    }
  });

  it('detects matching preset ID accurately and falls back to custom when tweaked', () => {
    const livestream = getSpeedPresetById('livestream');
    expect(livestream).toBeDefined();
    expect(detectMatchingSpeedPreset(livestream!.values)).toBe('livestream');
    expect(
      detectMatchingSpeedPreset({
        vadPauseMs: DEFAULT_SETTINGS.vadPauseMs,
        vadMaxSegmentMs: DEFAULT_SETTINGS.vadMaxSegmentMs,
        lookaheadSeconds: DEFAULT_SETTINGS.lookaheadSeconds,
        backpressureMax: DEFAULT_SETTINGS.backpressureMax,
      }),
    ).toBe('cinema');
    expect(
      detectMatchingSpeedPreset({
        ...livestream!.values,
        vadPauseMs: 300,
      }),
    ).toBe('custom');
  });
});
