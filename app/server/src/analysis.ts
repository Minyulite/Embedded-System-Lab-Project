// Signal analysis for the MAX30100 PPG stream. Pure functions, no I/O.
// Everything here is an educational estimate, not a medical measurement.

export type WavePoint = { index: number; ir: number; red: number };
export type QualityLevel = 'none' | 'poor' | 'fair' | 'good';

export type SignalQuality = {
  level: QualityLevel;
  score: number;                 // 0..100
  perfusion_ir: number | null;   // AC peak-to-peak / DC, in %
  perfusion_red: number | null;
  reasons: string[];
};

export type Spectrum = { start_hz: number; step_hz: number; power: number[]; peak_hz: number | null };

export type WaveAnalysis = {
  segment_start: number | null;  // first sample index of the analysed finger-on run
  segment_samples: number;
  quality: SignalQuality;
  beats: number[];               // fractional sample indices of confirmed systolic peaks
  beat_bpm: number | null;       // from the median beat-to-beat interval
  ibi_rejected_pct: number | null;
  spectral_bpm: number | null;   // dominant frequency of the AC signal
  spectrum: Spectrum | null;
  respiration_rate: number | null;     // breaths per minute, from baseline wander
  respiration_confidence: number | null; // share of band power near the peak, 0..1
};

export const FS_HZ = 100;
const FINGER_THRESHOLD = 1000;
const CLIP_LEVEL = 65000;
const MIN_IBI_MS = 333;   // 180 BPM
const MAX_IBI_MS = 1500;  // 40 BPM

// ---------------------------------------------------------------- helpers

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function percentile(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))));
  return s[i];
}

function mean(values: number[]): number {
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/** Centered moving average; the window shrinks at the edges. */
export function movingAverage(x: number[], window: number): number[] {
  const half = Math.floor(window / 2);
  const prefix = new Float64Array(x.length + 1);
  for (let i = 0; i < x.length; i++) prefix[i + 1] = prefix[i] + x[i];
  const out = new Array<number>(x.length);
  for (let i = 0; i < x.length; i++) {
    const a = Math.max(0, i - half);
    const b = Math.min(x.length, i + half + 1);
    out[i] = (prefix[b] - prefix[a]) / (b - a);
  }
  return out;
}

/** Power at chosen frequencies via a direct DFT with a Hann window. */
function dftPower(x: number[], fs: number, startHz: number, stepHz: number, bins: number): number[] {
  const n = x.length;
  const m = mean(x);
  const w = x.map((v, i) => (v - m) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1))));
  const power: number[] = [];
  for (let k = 0; k < bins; k++) {
    const f = startHz + k * stepHz;
    const omega = (2 * Math.PI * f) / fs;
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i++) {
      re += w[i] * Math.cos(omega * i);
      im -= w[i] * Math.sin(omega * i);
    }
    power.push(re * re + im * im);
  }
  return power;
}

function blockAverage(x: number[], block: number): number[] {
  const out: number[] = [];
  for (let i = 0; i + block <= x.length; i += block) {
    let s = 0;
    for (let j = 0; j < block; j++) s += x[i + j];
    out.push(s / block);
  }
  return out;
}

function detrend(x: number[]): number[] {
  const n = x.length;
  const tMean = (n - 1) / 2;
  const xMean = mean(x);
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (i - tMean) * (x[i] - xMean);
    den += (i - tMean) ** 2;
  }
  const slope = den > 0 ? num / den : 0;
  return x.map((v, i) => v - (xMean + slope * (i - tMean)));
}

// --------------------------------------------------------------- segments

/** The newest run of contiguous samples with a finger on the sensor. */
export function lastSegment(points: WavePoint[]): WavePoint[] {
  let start = points.length;
  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i];
    if (p.ir < FINGER_THRESHOLD || p.red < FINGER_THRESHOLD) break;
    if (i < points.length - 1 && points[i + 1].index !== p.index + 1) break;
    start = i;
  }
  return points.slice(start);
}

// ------------------------------------------------------------ beat finding

type BeatResult = { peaks: number[]; ac: number[]; amplitude: number };

/**
 * Systolic peaks of the PPG. Raw MAX30100 values DROP when blood volume rises,
 * so the signal is inverted first. A peak must be the maximum within ±0.25 s
 * and rise at least half the typical pulse amplitude above the preceding
 * trough, which rejects the smaller dicrotic wave.
 */
export function detectBeats(ir: number[]): BeatResult {
  const inv = ir.map((v) => -v);
  const baseline = movingAverage(inv, 151);
  const ac = inv.map((v, i) => v - baseline[i]);
  const smooth = movingAverage(ac, 5);
  const amplitude = percentile(smooth, 0.95) - percentile(smooth, 0.05);
  const peaks: number[] = [];
  const half = 25;
  for (let i = half; i < smooth.length - half; i++) {
    const v = smooth[i];
    let isMax = true;
    for (let j = i - half; j <= i + half; j++) {
      if (smooth[j] > v || (smooth[j] === v && j < i)) { isMax = false; break; }
    }
    if (!isMax) continue;
    let trough = v;
    for (let j = Math.max(0, i - 60); j < i; j++) trough = Math.min(trough, smooth[j]);
    if (v - trough < 0.5 * amplitude) continue;
    // Parabolic interpolation refines the 10 ms sample grid.
    const a = smooth[i - 1];
    const c = smooth[i + 1];
    const den = a - 2 * v + c;
    const offset = den !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
    peaks.push(i + offset);
  }
  return { peaks, ac, amplitude };
}

/** Beat-to-beat intervals in ms that are physiologic and near the local median. */
export function validIntervals(peaks: number[]): { valid: number[]; rejected: number } {
  const raw: number[] = [];
  for (let i = 1; i < peaks.length; i++) raw.push(((peaks[i] - peaks[i - 1]) / FS_HZ) * 1000);
  const physio = raw.filter((v) => v >= MIN_IBI_MS && v <= MAX_IBI_MS);
  if (physio.length === 0) return { valid: [], rejected: raw.length };
  const med = median(physio);
  const valid = physio.filter((v) => Math.abs(v - med) <= 0.3 * med);
  return { valid, rejected: raw.length - valid.length };
}

// ---------------------------------------------------------------- analysis

export function analyzeWave(points: WavePoint[]): WaveAnalysis {
  const segment = lastSegment(points);
  const empty: WaveAnalysis = {
    segment_start: segment[0]?.index ?? null,
    segment_samples: segment.length,
    quality: { level: 'none', score: 0, perfusion_ir: null, perfusion_red: null, reasons: ['No finger on the sensor'] },
    beats: [], beat_bpm: null, ibi_rejected_pct: null,
    spectral_bpm: null, spectrum: null, respiration_rate: null, respiration_confidence: null,
  };
  const last = points.at(-1);
  if (!last || last.ir < FINGER_THRESHOLD || last.red < FINGER_THRESHOLD) return empty;
  if (segment.length < 300) {
    return { ...empty, quality: { level: 'poor', score: 0, perfusion_ir: null, perfusion_red: null,
      reasons: ['Collecting signal, keep the finger still'] } };
  }

  // Beat detection works on the newest 10 s.
  const recent = segment.slice(-1000);
  const ir = recent.map((p) => p.ir);
  const red = recent.map((p) => p.red);
  const beats = detectBeats(ir);
  const redAc = detectBeats(red).ac;
  const intervals = validIntervals(beats.peaks);
  const totalIntervals = Math.max(0, beats.peaks.length - 1);
  const rejectedPct = totalIntervals > 0 ? (intervals.rejected / totalIntervals) * 100 : null;
  const beatBpm = intervals.valid.length >= 3 ? 60000 / median(intervals.valid) : null;

  // Perfusion index: pulse amplitude relative to the DC level.
  const pi = (ac: number[], raw: number[]) =>
    ((percentile(ac, 0.95) - percentile(ac, 0.05)) / mean(raw)) * 100;
  const perfusionIr = pi(beats.ac, ir);
  const perfusionRed = pi(redAc, red);

  // Motion: swings far larger than a normal pulse, or a sudden DC shift.
  const beatAmplitudes: number[] = [];
  for (const p of beats.peaks) {
    const i = Math.round(p);
    let trough = beats.ac[i];
    for (let j = Math.max(0, i - 60); j < i; j++) trough = Math.min(trough, beats.ac[j]);
    beatAmplitudes.push(beats.ac[i] - trough);
  }
  const typicalBeat = beatAmplitudes.length ? median(beatAmplitudes) : 0;
  const maxSwing = Math.max(...beats.ac.map(Math.abs));
  const dcQuarter = Math.floor(ir.length / 4);
  const dcShift = Math.abs(mean(ir.slice(-dcQuarter)) - mean(ir.slice(0, dcQuarter))) / mean(ir);
  // Energy per 1 s block: motion makes some seconds far louder than the rest.
  const blockRms: number[] = [];
  for (let i = 0; i + 100 <= beats.ac.length; i += 100) {
    let s = 0;
    for (let j = i; j < i + 100; j++) s += beats.ac[j] ** 2;
    blockRms.push(Math.sqrt(s / 100));
  }
  const burst = blockRms.length >= 3 && Math.max(...blockRms) > 3 * median(blockRms);
  // A finger PPG rarely pulses more than ~8% of its DC level; larger means movement.
  const tooLarge = perfusionIr > 8;
  const motion = (typicalBeat > 0 && maxSwing > 3 * typicalBeat) || dcShift > 0.04 || burst || tooLarge;
  const clipped = recent.some((p) => p.ir >= CLIP_LEVEL || p.red >= CLIP_LEVEL);

  let score = 100;
  const reasons: string[] = [];
  if (clipped) { score -= 40; reasons.push('Sensor saturated'); }
  if (motion) { score -= 60; reasons.push('Motion or pressure change'); }
  if (perfusionIr < 0.1) { score -= 50; reasons.push('Weak pulse, press the finger more firmly'); }
  if (intervals.valid.length < 3) { score -= 30; reasons.push('Too few clear beats'); }
  else if (rejectedPct !== null && rejectedPct > 30) { score -= 30; reasons.push('Irregular beat intervals'); }
  score = Math.max(0, score);
  const level: QualityLevel = score >= 75 ? 'good' : score >= 45 ? 'fair' : 'poor';

  // Spectrum of the AC signal, decimated to 25 Hz, 0.5–4 Hz.
  let spectrum: Spectrum | null = null;
  let spectralBpm: number | null = null;
  if (recent.length >= 600) {
    const decimated = blockAverage(beats.ac, 4);
    const start = 0.5;
    const step = 0.025;
    const power = dftPower(decimated, FS_HZ / 4, start, step, 141);
    const peakPower = Math.max(...power);
    let peakBin = -1;
    for (let k = 0; k < power.length; k++) {
      const f = start + k * step;
      if (f >= 0.67 && f <= 3 && (peakBin < 0 || power[k] > power[peakBin])) peakBin = k;
    }
    const peakHz = peakBin >= 0 && power[peakBin] > 3 * mean(power) ? start + peakBin * step : null;
    spectrum = {
      start_hz: start, step_hz: step, peak_hz: peakHz,
      power: power.map((v) => (peakPower > 0 ? Math.round((v / peakPower) * 1000) / 1000 : 0)),
    };
    spectralBpm = peakHz !== null ? peakHz * 60 : null;
  }

  // Respiration from the slow baseline of the raw IR, at least 20 s, 0.1–0.6 Hz.
  let respiration: number | null = null;
  let respConfidence: number | null = null;
  const respSegment = segment.slice(-3000);
  if (respSegment.length >= 2000 && !motion) {
    const slow = detrend(blockAverage(respSegment.map((p) => p.ir), 25)); // 4 Hz
    const start = 0.1;
    const step = 0.005;
    const power = dftPower(slow, 4, start, step, 101);
    let peakBin = 0;
    for (let k = 1; k < power.length; k++) if (power[k] > power[peakBin]) peakBin = k;
    const total = power.reduce((a, b) => a + b, 0);
    let near = 0;
    for (let k = Math.max(0, peakBin - 4); k <= Math.min(power.length - 1, peakBin + 4); k++) near += power[k];
    respConfidence = total > 0 ? near / total : 0;
    if (respConfidence >= 0.25) respiration = (start + peakBin * step) * 60;
  }

  const offset = recent[0].index;
  return {
    segment_start: segment[0].index,
    segment_samples: segment.length,
    quality: {
      level, score,
      perfusion_ir: round(perfusionIr, 3),
      perfusion_red: round(perfusionRed, 3),
      reasons,
    },
    beats: beats.peaks.map((p) => round(offset + p, 2)),
    beat_bpm: round(beatBpm, 1),
    ibi_rejected_pct: round(rejectedPct, 1),
    spectral_bpm: round(spectralBpm, 1),
    spectrum,
    respiration_rate: round(respiration, 1),
    respiration_confidence: round(respConfidence, 2),
  };
}

function round<T extends number | null>(v: T, digits: number): T {
  if (v === null || !Number.isFinite(v)) return null as T;
  const f = 10 ** digits;
  return (Math.round((v as number) * f) / f) as T;
}

// --------------------------------------------------------------------- HRV

export type NewBeat = { sample_index: number; run_id: number; ibi_ms: number | null };
export type Hrv = {
  rmssd_ms: number | null;
  sdnn_ms: number | null;
  pnn50_pct: number | null;
  mean_nn_ms: number | null;
  intervals: number;
  needed: number;
  window_s: number;
  tachogram: { index: number; ibi_ms: number }[];
};

/**
 * Accumulates confirmed beats across analysis runs. Intervals are only taken
 * between beats of the same uninterrupted run, so gaps and finger lifts never
 * become fake long intervals.
 */
export class BeatTracker {
  private beats: { index: number; run: number; ibi: number | null }[] = [];
  private run = 0;
  static readonly MIN_INTERVALS = 30;

  reset(): void {
    this.beats = [];
    this.run++;
  }

  /** Adds beats from one analysis; returns the ones not seen before. */
  add(beats: number[], segmentStart: number, newestIndex: number): NewBeat[] {
    const last = this.beats.at(-1);
    if (last && segmentStart > last.index) this.run++;
    const added: NewBeat[] = [];
    // A beat too close to the newest sample may still move; wait for it.
    for (const b of beats) {
      if (b > newestIndex - 30) continue;
      const prev = this.beats.at(-1);
      if (prev && b <= prev.index + 30) continue;
      let ibi: number | null = null;
      if (prev && prev.run === this.run) {
        const ms = ((b - prev.index) / FS_HZ) * 1000;
        const recent = this.beats.filter((x) => x.run === this.run && x.ibi !== null).slice(-8).map((x) => x.ibi!);
        const local = recent.length >= 3 ? median(recent) : ms;
        if (ms >= MIN_IBI_MS && ms <= MAX_IBI_MS && Math.abs(ms - local) <= 0.2 * local) ibi = ms;
      }
      const beat = { index: b, run: this.run, ibi };
      this.beats.push(beat);
      added.push({ sample_index: b, run_id: this.run, ibi_ms: ibi === null ? null : round(ibi, 1) });
    }
    const cutoff = (this.beats.at(-1)?.index ?? 0) - 5 * 60 * FS_HZ;
    if (this.beats.length && this.beats[0].index < cutoff) this.beats = this.beats.filter((x) => x.index >= cutoff);
    return added;
  }

  /** RMSSD over beats at or after a sample index, e.g. one measurement's window. */
  rmssdSince(sinceIndex: number): { rmssd_ms: number | null; intervals: number } {
    const beats = this.beats.filter((b) => b.index >= sinceIndex);
    const diffs: number[] = [];
    let intervals = 0;
    for (let i = 0; i < beats.length; i++) {
      if (beats[i].ibi !== null) intervals++;
      if (i === 0) continue;
      const a = beats[i - 1];
      const b = beats[i];
      if (a.ibi !== null && b.ibi !== null && a.run === b.run) diffs.push(b.ibi - a.ibi);
    }
    const rmssd = diffs.length >= 15 ? Math.sqrt(mean(diffs.map((d) => d * d))) : null;
    return { rmssd_ms: round(rmssd, 1), intervals };
  }

  recentBeats(sinceIndex: number): number[] {
    return this.beats.filter((b) => b.index >= sinceIndex).map((b) => b.index);
  }

  hrv(): Hrv {
    const ibis = this.beats.filter((b) => b.ibi !== null);
    const values = ibis.map((b) => b.ibi!);
    const tachogram = ibis.slice(-90).map((b) => ({ index: b.index, ibi_ms: round(b.ibi!, 1) }));
    const span = this.beats.length > 1 ? (this.beats.at(-1)!.index - this.beats[0].index) / FS_HZ : 0;
    const base = { intervals: values.length, needed: BeatTracker.MIN_INTERVALS, window_s: Math.round(span), tachogram };
    if (values.length < BeatTracker.MIN_INTERVALS) {
      return { rmssd_ms: null, sdnn_ms: null, pnn50_pct: null, mean_nn_ms: null, ...base };
    }
    const m = mean(values);
    const sdnn = Math.sqrt(values.reduce((s, v) => s + (v - m) ** 2, 0) / (values.length - 1));
    const diffs: number[] = [];
    for (let i = 1; i < this.beats.length; i++) {
      const a = this.beats[i - 1];
      const b = this.beats[i];
      if (a.ibi !== null && b.ibi !== null && a.run === b.run) diffs.push(b.ibi - a.ibi);
    }
    const rmssd = diffs.length ? Math.sqrt(mean(diffs.map((d) => d * d))) : null;
    const pnn50 = diffs.length ? (diffs.filter((d) => Math.abs(d) > 50).length / diffs.length) * 100 : null;
    return {
      rmssd_ms: round(rmssd, 1), sdnn_ms: round(sdnn, 1), pnn50_pct: round(pnn50, 1),
      mean_nn_ms: round(m, 1), ...base,
    };
  }
}

// ------------------------------------------------------------- temperature

export type TemperatureTrend = { state: 'unknown' | 'warming' | 'cooling' | 'stable'; slope_c_per_min: number | null };

/** Slope over the last 60 s. A DS18B20 on skin warms for a few minutes before it settles. */
export function temperatureTrend(readings: { at: number; temp: number | null }[], now: number): TemperatureTrend {
  const pts = readings.filter((r) => r.temp !== null && now - r.at <= 60000) as { at: number; temp: number }[];
  if (pts.length < 20) return { state: 'unknown', slope_c_per_min: null };
  const t = pts.map((p) => (p.at - pts[0].at) / 60000);
  const y = pts.map((p) => p.temp);
  const tm = mean(t);
  const ym = mean(y);
  let num = 0;
  let den = 0;
  for (let i = 0; i < t.length; i++) { num += (t[i] - tm) * (y[i] - ym); den += (t[i] - tm) ** 2; }
  const slope = den > 0 ? num / den : 0;
  const state = Math.abs(slope) < 0.1 ? 'stable' : slope > 0 ? 'warming' : 'cooling';
  return { state, slope_c_per_min: round(slope, 3) };
}
