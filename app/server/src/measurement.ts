// One spot-check measurement: the user starts it, keeps a finger on the
// sensor, and gets one result. Pure state machine, fed once per second by the
// server's analysis loop. No I/O here.
import { median, type QualityLevel } from './analysis.js';

export const CONTEXTS = ['rest', 'after_exercise', 'woke_up', 'unwell', 'other'] as const;
export type MeasurementContext = (typeof CONTEXTS)[number];

export type Phase = 'waiting' | 'settling' | 'measuring' | 'done' | 'failed' | 'cancelled';

export type TickInput = {
  now: number;
  deviceLive: boolean;
  finger: boolean | null;
  quality: QualityLevel;
  qualityReasons: string[];
  beatBpm: number | null;
  stm32Bpm: number | null;
  spo2: number | null;
  temperature: number | null;
  temperatureState: 'unknown' | 'warming' | 'cooling' | 'stable';
  respiration: number | null;
  newestSampleIndex: number | null;
};

export type MeasurementResult = {
  device_id: string;
  context: MeasurementContext;
  note: string;
  started_at: string;
  ended_at: string;
  duration_s: number;
  bpm: number | null;
  bpm_min: number | null;
  bpm_max: number | null;
  bpm_source: 'beat_detection' | 'stm32' | null;
  spo2: number | null;
  temperature_c: number | null;
  temperature_stable: boolean;
  respiration_rate: number | null;
  rmssd_ms: number | null;
  quality: 'good' | 'fair' | 'poor';
  quality_good_pct: number;
  quality_notes: string[];
  seconds: number;
};

export type MeasurementStatus = {
  phase: Phase;
  context: MeasurementContext;
  note: string;
  started_at: string;
  progress: number;          // 0..1 of the measuring phase
  seconds_left: number | null;
  coach: string;             // what the user should do right now
  live: { bpm: number | null; spo2: number | null; quality: QualityLevel };
  error: string | null;
};

type Second = {
  quality: QualityLevel;
  reasons: string[];
  beatBpm: number | null;
  stm32Bpm: number | null;
  spo2: number | null;
  temperature: number | null;
  respiration: number | null;
};

export const MEASURE_SECONDS = 30;
const SETTLED_TICKS = 2;          // consecutive clean seconds before counting starts
const LIFT_TOLERANCE_S = 3;       // finger may leave the sensor this long
const TIMEOUT_MS = 120_000;       // give up if no result after two minutes

/** Turns analysis reasons into an instruction the user can act on. */
export function coachFor(input: Pick<TickInput, 'deviceLive' | 'finger' | 'quality' | 'qualityReasons'>): string {
  if (!input.deviceLive) return 'The device is not sending data. Check the board and Wi-Fi';
  if (!input.finger || input.quality === 'none') return 'Place a fingertip over the whole sensor';
  const reason = (input.qualityReasons[0] ?? '').toLowerCase();
  if (reason.includes('motion')) return 'Keep your hand still and resting on the table';
  if (reason.includes('weak')) return 'Press a little more firmly so the finger covers the sensor';
  if (reason.includes('saturated')) return 'Press more gently, too much pressure blocks the pulse';
  if (reason.includes('collecting')) return 'Hold still while the signal settles';
  if (reason.includes('beat') || reason.includes('irregular')) return 'Stay relaxed and breathe normally';
  return 'Hold still, measuring';
}

export class Measurement {
  phase: Phase = 'waiting';
  readonly startedAt: number;
  private measureStartedAt: number | null = null;
  measureStartIndex: number | null = null;
  private seconds: Second[] = [];
  private cleanStreak = 0;
  private liftedSince: number | null = null;
  private lastInput: TickInput | null = null;
  private temperatureState: TickInput['temperatureState'] = 'unknown';
  error: string | null = null;
  private restartNotice = false;

  constructor(readonly deviceId: string, readonly context: MeasurementContext, readonly note: string, now: number) {
    this.startedAt = now;
  }

  get active(): boolean {
    return this.phase === 'waiting' || this.phase === 'settling' || this.phase === 'measuring';
  }

  /** True while the finger is off the sensor during the counted window. The buzzer sounds until it returns or the grace period ends. */
  get lifted(): boolean {
    return this.phase === 'measuring' && this.liftedSince !== null;
  }

  cancel(): void {
    if (this.active) this.phase = 'cancelled';
  }

  tick(x: TickInput): void {
    if (!this.active) return;
    this.lastInput = x;
    if (x.now - this.startedAt > TIMEOUT_MS) {
      this.error = this.seconds.length === 0
        ? 'No steady signal within two minutes. Check the finger position and try again'
        : 'The measurement could not finish. Try again';
      this.phase = 'failed';
      return;
    }
    const fingerOn = x.deviceLive && x.finger === true && x.quality !== 'none';
    const usable = fingerOn && (x.quality === 'good' || x.quality === 'fair');

    if (this.phase === 'waiting') {
      if (fingerOn) this.phase = 'settling';
      else return;
    }

    if (this.phase === 'settling') {
      if (!fingerOn) { this.phase = 'waiting'; this.cleanStreak = 0; return; }
      this.cleanStreak = usable && x.beatBpm !== null ? this.cleanStreak + 1 : 0;
      if (this.cleanStreak >= SETTLED_TICKS) {
        this.phase = 'measuring';
        this.measureStartedAt = x.now;
        this.measureStartIndex = x.newestSampleIndex;
        this.seconds = [];
        this.restartNotice = false;
      }
      return;
    }

    // measuring
    if (!fingerOn) {
      this.liftedSince ??= x.now;
      if (x.now - this.liftedSince > LIFT_TOLERANCE_S * 1000) {
        // Too long without a finger: start counting again from zero.
        this.phase = 'waiting';
        this.seconds = [];
        this.cleanStreak = 0;
        this.liftedSince = null;
        this.restartNotice = true;
      }
      return;
    }
    this.liftedSince = null;
    this.temperatureState = x.temperatureState;
    this.seconds.push({
      quality: x.quality, reasons: x.qualityReasons, beatBpm: x.beatBpm, stm32Bpm: x.stm32Bpm,
      spo2: x.spo2, temperature: x.temperature, respiration: x.respiration,
    });
    if (this.seconds.length >= MEASURE_SECONDS) this.phase = 'done';
  }

  status(): MeasurementStatus {
    const x = this.lastInput;
    let coach = x ? coachFor(x) : 'Place a fingertip over the whole sensor';
    if (this.phase === 'waiting' && this.restartNotice) coach = 'Finger lifted for too long. Place it back to start again';
    if (this.phase === 'settling' && x && (x.quality === 'good' || x.quality === 'fair')) coach = 'Hold still while the signal settles';
    if (this.phase === 'measuring' && this.liftedSince !== null) coach = 'Finger lifted. Place it back within 3 seconds';
    if (this.phase === 'done') coach = 'Measurement complete';
    if (this.phase === 'cancelled') coach = 'Measurement cancelled';
    if (this.phase === 'failed') coach = this.error ?? 'Measurement failed';
    return {
      phase: this.phase,
      context: this.context,
      note: this.note,
      started_at: new Date(this.startedAt).toISOString(),
      progress: this.phase === 'done' ? 1 : this.phase === 'measuring' ? this.seconds.length / MEASURE_SECONDS : 0,
      seconds_left: this.phase === 'measuring' ? MEASURE_SECONDS - this.seconds.length : null,
      coach,
      live: { bpm: x?.beatBpm ?? x?.stm32Bpm ?? null, spo2: x?.spo2 ?? null, quality: x?.quality ?? 'none' },
      error: this.error,
    };
  }

  /** Summarises the measuring window. RMSSD comes from the caller's beat tracker. */
  result(now: number, rmssd: number | null): MeasurementResult {
    const s = this.seconds;
    const usable = s.filter((x) => x.quality === 'good' || x.quality === 'fair');
    const good = s.filter((x) => x.quality === 'good').length;
    const goodPct = s.length ? good / s.length : 0;
    const usablePct = s.length ? usable.length / s.length : 0;
    const quality = goodPct >= 0.7 ? 'good' : usablePct >= 0.6 ? 'fair' : 'poor';

    const values = (pick: (x: Second) => number | null, from: Second[]) =>
      from.map(pick).filter((v): v is number => v !== null && Number.isFinite(v));
    let bpmValues = values((x) => x.beatBpm, usable);
    let source: MeasurementResult['bpm_source'] = 'beat_detection';
    if (bpmValues.length < 5) {
      bpmValues = values((x) => x.stm32Bpm, s);
      source = 'stm32';
    }
    if (bpmValues.length === 0) source = null;
    const spo2Values = values((x) => x.spo2, usable.length ? usable : s);
    const respValues = values((x) => x.respiration, usable);
    const temps = values((x) => x.temperature, s);

    const reasonCounts = new Map<string, number>();
    for (const x of s) if (x.quality !== 'good') for (const r of x.reasons) reasonCounts.set(r, (reasonCounts.get(r) ?? 0) + 1);
    const notes = [...reasonCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([r]) => r);

    const r1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
    return {
      device_id: this.deviceId,
      context: this.context,
      note: this.note,
      started_at: new Date(this.measureStartedAt ?? this.startedAt).toISOString(),
      ended_at: new Date(now).toISOString(),
      duration_s: s.length,
      bpm: r1(bpmValues.length ? median(bpmValues) : null),
      bpm_min: r1(bpmValues.length ? Math.min(...bpmValues) : null),
      bpm_max: r1(bpmValues.length ? Math.max(...bpmValues) : null),
      bpm_source: source,
      spo2: r1(spo2Values.length ? median(spo2Values) : null),
      temperature_c: temps.length ? Math.round(temps.at(-1)! * 100) / 100 : null,
      temperature_stable: this.temperatureState === 'stable',
      respiration_rate: r1(respValues.length >= 3 ? median(respValues) : null),
      rmssd_ms: rmssd,
      quality,
      quality_good_pct: Math.round(goodPct * 100),
      quality_notes: notes,
      seconds: s.length,
    };
  }
}
