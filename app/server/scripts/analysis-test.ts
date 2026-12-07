// Checks the signal analysis against synthetic PPG with known answers.
// Run: npm run test:analysis
import { analyzeWave, BeatTracker, temperatureTrend, type WavePoint } from '../src/analysis.js';

let failures = 0;
function check(name: string, ok: boolean, detail: string): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${detail})`);
  if (!ok) failures++;
}

/** Synthetic PPG: beats with breathing-linked variability, baseline wander and noise. */
function makePpg(opts: { seconds: number; bpm: number; breathsPerMin: number; motionFrom?: number; seed?: number }): WavePoint[] {
  let seed = opts.seed ?? 1;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const fs = 100;
  const points: WavePoint[] = [];
  let phase = 0;
  let period = 60 / opts.bpm;
  const pulse = (p: number) => Math.exp(-((p - 0.18) ** 2) / 0.0098) + 0.35 * Math.exp(-((p - 0.48) ** 2) / 0.0162);
  for (let i = 0; i < opts.seconds * fs; i++) {
    const t = i / fs;
    phase += 1 / (period * fs);
    if (phase >= 1) {
      phase -= 1;
      const rsa = 0.05 * Math.sin(2 * Math.PI * (opts.breathsPerMin / 60) * t);
      period = (60 / opts.bpm) * (1 + rsa + 0.01 * rand());
    }
    const breathing = Math.sin(2 * Math.PI * (opts.breathsPerMin / 60) * t);
    let motion = 0;
    if (opts.motionFrom !== undefined && t >= opts.motionFrom) {
      motion = 1800 * Math.sin(2 * Math.PI * 1.3 * t) + 900 * Math.sin(2 * Math.PI * 2.9 * t + 1);
    }
    points.push({
      index: i,
      ir: Math.round(15400 + 120 * breathing - 180 * pulse(phase) + motion + 12 * rand()),
      red: Math.round(22300 + 160 * breathing - 230 * pulse(phase) + motion * 1.2 + 15 * rand()),
    });
  }
  return points;
}

// 1. Clean signal at 72 BPM, 15 breaths/min.
const clean = makePpg({ seconds: 30, bpm: 72, breathsPerMin: 15 });
const a = analyzeWave(clean);
check('clean signal rated good', a.quality.level === 'good', `level=${a.quality.level} score=${a.quality.score} ${a.quality.reasons.join('; ')}`);
check('beat detection ≈ 72 BPM', a.beat_bpm !== null && Math.abs(a.beat_bpm - 72) <= 3, `beat_bpm=${a.beat_bpm}`);
check('spectrum peak ≈ 72 BPM', a.spectral_bpm !== null && Math.abs(a.spectral_bpm - 72) <= 3, `spectral_bpm=${a.spectral_bpm}`);
check('respiration ≈ 15 /min', a.respiration_rate !== null && Math.abs(a.respiration_rate - 15) <= 1.5,
      `rate=${a.respiration_rate} confidence=${a.respiration_confidence}`);
check('perfusion index plausible', a.quality.perfusion_ir !== null && a.quality.perfusion_ir > 0.5 && a.quality.perfusion_ir < 3,
      `PI=${a.quality.perfusion_ir}%`);
check('about one beat per 0.83 s', a.beats.length >= 10 && a.beats.length <= 13, `beats in 10 s=${a.beats.length}`);

// 2. A fast heart rate.
const fast = analyzeWave(makePpg({ seconds: 15, bpm: 130, breathsPerMin: 20, seed: 7 }));
check('beat detection ≈ 130 BPM', fast.beat_bpm !== null && Math.abs(fast.beat_bpm - 130) <= 4, `beat_bpm=${fast.beat_bpm}`);

// 3. Motion artifact in the last 4 s.
const moving = analyzeWave(makePpg({ seconds: 20, bpm: 72, breathsPerMin: 15, motionFrom: 16 }));
check('motion lowers quality', moving.quality.level === 'poor', `level=${moving.quality.level} ${moving.quality.reasons.join('; ')}`);

// 4. Finger lifted.
const lifted = clean.map((p, i) => (i >= clean.length - 50 ? { ...p, ir: 300, red: 200 } : p));
check('no finger reported', analyzeWave(lifted).quality.level === 'none', 'last 0.5 s below threshold');

// 5. HRV accumulates over successive 1 s analyses.
const long = makePpg({ seconds: 70, bpm: 72, breathsPerMin: 15, seed: 3 });
const tracker = new BeatTracker();
for (let end = 1000; end <= long.length; end += 100) {
  const window = long.slice(Math.max(0, end - 3000), end);
  const r = analyzeWave(window);
  if (r.segment_start !== null) tracker.add(r.beats, r.segment_start, window.at(-1)!.index);
}
const hrv = tracker.hrv();
check('HRV after ~1 min', hrv.rmssd_ms !== null && hrv.rmssd_ms > 5 && hrv.rmssd_ms < 150,
      `RMSSD=${hrv.rmssd_ms} ms SDNN=${hrv.sdnn_ms} ms intervals=${hrv.intervals}`);
check('mean NN ≈ 833 ms', hrv.mean_nn_ms !== null && Math.abs(hrv.mean_nn_ms - 833) <= 25, `meanNN=${hrv.mean_nn_ms}`);

// 6. Temperature trend.
const now = 1_000_000;
const warming = Array.from({ length: 60 }, (_, i) => ({ at: now - (59 - i) * 1000, temp: 34 + i * 0.01 }));
const stable = Array.from({ length: 60 }, (_, i) => ({ at: now - (59 - i) * 1000, temp: 36.5 + (i % 2) * 0.0625 }));
check('warming detected', temperatureTrend(warming, now).state === 'warming', JSON.stringify(temperatureTrend(warming, now)));
check('stable detected', temperatureTrend(stable, now).state === 'stable', JSON.stringify(temperatureTrend(stable, now)));

console.log(failures ? `\n${failures} check(s) failed` : '\nAll analysis checks passed');
process.exitCode = failures ? 1 : 0;
