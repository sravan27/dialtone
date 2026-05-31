/**
 * Kitchen alert sounds (#347). A small library of synthesized Web Audio
 * presets + a volume control. No audio assets — every preset is an
 * oscillator schedule, so it works offline and adds nothing to the
 * bundle.
 *
 * The schedule is built as plain data (`buildAlertSchedule`) separately
 * from the code that applies it to an AudioContext (`playSchedule`), so
 * the preset definitions are unit-testable without playing audio: a test
 * passes a recording stand-in for the context and asserts on the
 * scheduled oscillator/gain calls.
 */

export type AlertSoundId = 'beep' | 'double_beep' | 'chime' | 'bell' | 'alarm';

export interface AlertSoundOption {
  id: AlertSoundId;
  label: string;
}

export const ALERT_SOUNDS: ReadonlyArray<AlertSoundOption> = [
  { id: 'beep', label: 'Beep' },
  { id: 'double_beep', label: 'Double beep' },
  { id: 'chime', label: 'Chime' },
  { id: 'bell', label: 'Bell' },
  { id: 'alarm', label: 'Alarm' },
];

export const DEFAULT_ALERT_SOUND: AlertSoundId = 'beep';
// Louder than the old hardcoded 0.18 peak — a real kitchen with range
// hoods + dish machines needs the headroom (#347). Above ~0.6 some
// onboard tablet speakers start to clip; that's the operator's call via
// the slider, not worth a UI warning until field feedback says so.
export const DEFAULT_ALERT_VOLUME = 0.8;

const VALID_IDS = new Set<string>(ALERT_SOUNDS.map((s) => s.id));

/** Coerce a stored/raw value to a valid preset id, falling back to default. */
export function coerceAlertSound(raw: string | null | undefined): AlertSoundId {
  return raw != null && VALID_IDS.has(raw) ? (raw as AlertSoundId) : DEFAULT_ALERT_SOUND;
}

/** Coerce a stored/raw value to a 0..1 volume, falling back to default. */
export function coerceAlertVolume(raw: string | null | undefined): number {
  if (raw == null) return DEFAULT_ALERT_VOLUME;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_ALERT_VOLUME;
  return Math.min(1, Math.max(0, n));
}

/** A single automation point: [time offset from t0 in seconds, value]. */
export type AutomationPoint = [number, number];

export interface OscVoice {
  type: OscillatorType;
  /** Frequency automation. First point is set; the rest ramp. */
  freq: AutomationPoint[];
  /** Gain automation. First point is set; the rest ramp exponentially. */
  gain: AutomationPoint[];
  /** Start offset from t0, seconds. */
  start: number;
  /** Stop offset from t0, seconds. */
  stop: number;
}

// Exponential ramps can't target 0, so envelopes floor here.
const GAIN_FLOOR = 0.0001;

/**
 * Build the oscillator schedule for a preset at a given volume. Pure +
 * deterministic — the unit-test surface. `volume` (0..1) scales every
 * voice's gain peak.
 */
export function buildAlertSchedule(id: AlertSoundId, volume: number): OscVoice[] {
  const peak = Math.max(GAIN_FLOOR * 2, Math.min(1, volume));

  // A short percussive pulse at a fixed frequency.
  const pulse = (
    at: number,
    freq: number,
    type: OscillatorType,
    dur: number,
    gainPeak: number,
  ): OscVoice => ({
    type,
    freq: [[at, freq]],
    gain: [
      [at, GAIN_FLOOR],
      [at + 0.02, gainPeak],
      [at + dur - 0.02, GAIN_FLOOR],
    ],
    start: at,
    stop: at + dur,
  });

  switch (id) {
    case 'beep':
      // The historical tone: triangle sweep 880 -> 660 over ~0.24s.
      return [
        {
          type: 'triangle',
          freq: [
            [0, 880],
            [0.18, 660],
          ],
          gain: [
            [0, GAIN_FLOOR],
            [0.02, peak],
            [0.22, GAIN_FLOOR],
          ],
          start: 0,
          stop: 0.24,
        },
      ];

    case 'double_beep':
      return [pulse(0, 880, 'triangle', 0.12, peak), pulse(0.16, 880, 'triangle', 0.12, peak)];

    case 'chime':
      // Descending arpeggio E5 -> C5 -> G4.
      return [
        pulse(0, 659.25, 'sine', 0.32, peak),
        pulse(0.14, 523.25, 'sine', 0.32, peak),
        pulse(0.28, 392.0, 'sine', 0.4, peak),
      ];

    case 'bell':
      // Sustained tone with a slow decay + a quieter overtone for body.
      return [
        {
          type: 'sine',
          freq: [[0, 659.25]],
          gain: [
            [0, GAIN_FLOOR],
            [0.01, peak],
            [1.25, GAIN_FLOOR],
          ],
          start: 0,
          stop: 1.3,
        },
        {
          type: 'sine',
          freq: [[0, 1318.5]],
          gain: [
            [0, GAIN_FLOOR],
            [0.01, peak * 0.3],
            [0.8, GAIN_FLOOR],
          ],
          start: 0,
          stop: 1.3,
        },
      ];

    case 'alarm':
      // Four rapid square pulses over ~1s — the most attention-grabbing.
      return [
        pulse(0, 1000, 'square', 0.14, peak),
        pulse(0.25, 1000, 'square', 0.14, peak),
        pulse(0.5, 1000, 'square', 0.14, peak),
        pulse(0.75, 1000, 'square', 0.14, peak),
      ];

    default: {
      // Exhaustiveness guard — a new id must add a case above.
      const _never: never = id;
      return _never;
    }
  }
}

// Minimal structural shape of the Web Audio surface we use, so
// playSchedule is testable with a recording stand-in.
export interface AudioParamLike {
  setValueAtTime(value: number, time: number): void;
  exponentialRampToValueAtTime(value: number, time: number): void;
}
export interface OscillatorLike {
  type: OscillatorType;
  frequency: AudioParamLike;
  connect(node: unknown): void;
  start(when: number): void;
  stop(when: number): void;
}
export interface GainLike {
  gain: AudioParamLike;
  connect(node: unknown): void;
}
export interface AudioContextLike {
  currentTime: number;
  destination: unknown;
  createOscillator(): OscillatorLike;
  createGain(): GainLike;
}

/**
 * Apply a schedule to an AudioContext, starting at `t0` (defaults to the
 * context's current time). First freq/gain point is set; subsequent
 * points ramp (exponential for gain so envelopes sound natural).
 */
export function playSchedule(
  ctx: AudioContextLike,
  voices: OscVoice[],
  t0: number = ctx.currentTime,
): void {
  for (const voice of voices) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = voice.type;

    voice.freq.forEach(([offset, value], i) => {
      if (i === 0) osc.frequency.setValueAtTime(value, t0 + offset);
      else osc.frequency.exponentialRampToValueAtTime(value, t0 + offset);
    });
    voice.gain.forEach(([offset, value], i) => {
      if (i === 0) gain.gain.setValueAtTime(value, t0 + offset);
      else gain.gain.exponentialRampToValueAtTime(value, t0 + offset);
    });

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0 + voice.start);
    osc.stop(t0 + voice.stop);
  }
}
