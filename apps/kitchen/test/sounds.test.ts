import { describe, expect, it } from 'vitest';

import {
  ALERT_SOUNDS,
  DEFAULT_ALERT_SOUND,
  DEFAULT_ALERT_VOLUME,
  buildAlertSchedule,
  coerceAlertSound,
  coerceAlertVolume,
  playSchedule,
  type AlertSoundId,
  type AudioContextLike,
  type OscVoice,
} from '../src/lib/sounds';

const ALL_IDS = ALERT_SOUNDS.map((s) => s.id);

describe('coerceAlertSound', () => {
  it('passes through valid ids', () => {
    for (const id of ALL_IDS) {
      expect(coerceAlertSound(id)).toBe(id);
    }
  });
  it('falls back to the default for unknown / null', () => {
    expect(coerceAlertSound(null)).toBe(DEFAULT_ALERT_SOUND);
    expect(coerceAlertSound('nope')).toBe(DEFAULT_ALERT_SOUND);
    expect(coerceAlertSound(undefined)).toBe(DEFAULT_ALERT_SOUND);
  });
});

describe('coerceAlertVolume', () => {
  it('clamps to 0..1', () => {
    expect(coerceAlertVolume('0.5')).toBe(0.5);
    expect(coerceAlertVolume('1.5')).toBe(1);
    expect(coerceAlertVolume('-0.2')).toBe(0);
  });
  it('falls back to default for null / non-numeric', () => {
    expect(coerceAlertVolume(null)).toBe(DEFAULT_ALERT_VOLUME);
    expect(coerceAlertVolume('abc')).toBe(DEFAULT_ALERT_VOLUME);
  });
});

describe('buildAlertSchedule', () => {
  it('produces a non-empty schedule for every preset', () => {
    for (const id of ALL_IDS) {
      const voices = buildAlertSchedule(id, 0.8);
      expect(voices.length).toBeGreaterThan(0);
    }
  });

  it('preset voice counts are stable (regression guard)', () => {
    const counts: Record<AlertSoundId, number> = {
      beep: 1,
      double_beep: 2,
      chime: 3,
      bell: 2,
      alarm: 4,
    };
    for (const id of ALL_IDS) {
      expect(buildAlertSchedule(id, 0.8).length).toBe(counts[id]);
    }
  });

  it('scales the gain peak with volume', () => {
    const peakOf = (v: OscVoice[]): number =>
      Math.max(...v.flatMap((voice) => voice.gain.map(([, value]) => value)));
    const quiet = peakOf(buildAlertSchedule('beep', 0.2));
    const loud = peakOf(buildAlertSchedule('beep', 0.9));
    expect(loud).toBeGreaterThan(quiet);
    expect(loud).toBeCloseTo(0.9, 5);
  });

  it('never schedules a gain target of 0 (exponential ramp would throw)', () => {
    for (const id of ALL_IDS) {
      for (const voice of buildAlertSchedule(id, 0)) {
        for (const [, value] of voice.gain) {
          expect(value).toBeGreaterThan(0);
        }
      }
    }
  });

  it('orders start before stop for every voice', () => {
    for (const id of ALL_IDS) {
      for (const voice of buildAlertSchedule(id, 0.8)) {
        expect(voice.stop).toBeGreaterThan(voice.start);
      }
    }
  });
});

// A recording stand-in for AudioContext — captures the scheduled calls
// instead of producing audio (acceptance E).
function recordingContext() {
  const events: string[] = [];
  const param = (name: string) => ({
    setValueAtTime: (v: number, t: number) => events.push(`${name}.set(${v}@${t})`),
    exponentialRampToValueAtTime: (v: number, t: number) =>
      events.push(`${name}.ramp(${v}@${t})`),
  });
  const ctx: AudioContextLike = {
    currentTime: 10,
    destination: {},
    createOscillator: () => ({
      type: 'sine',
      frequency: param('freq'),
      connect: () => events.push('osc.connect'),
      start: (t: number) => events.push(`osc.start(${t})`),
      stop: (t: number) => events.push(`osc.stop(${t})`),
    }),
    createGain: () => ({
      gain: param('gain'),
      connect: () => events.push('gain.connect'),
    }),
  };
  return { ctx, events };
}

describe('playSchedule', () => {
  it('schedules one oscillator+gain per voice, offset from t0', () => {
    const { ctx, events } = recordingContext();
    playSchedule(ctx, buildAlertSchedule('double_beep', 0.8));
    // 2 voices → 2 starts, 2 stops, 4 connects (osc+gain each).
    expect(events.filter((e) => e.startsWith('osc.start')).length).toBe(2);
    expect(events.filter((e) => e.startsWith('osc.stop')).length).toBe(2);
    expect(events.filter((e) => e === 'osc.connect').length).toBe(2);
    expect(events.filter((e) => e === 'gain.connect').length).toBe(2);
    // First voice starts at t0 (currentTime=10) + offset 0.
    expect(events).toContain('osc.start(10)');
  });

  it('honors an explicit t0', () => {
    const { ctx, events } = recordingContext();
    playSchedule(ctx, buildAlertSchedule('beep', 0.8), 100);
    expect(events).toContain('osc.start(100)');
    expect(events).toContain('osc.stop(100.24)');
  });
});
