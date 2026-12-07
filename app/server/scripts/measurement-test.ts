// Checks the spot-check measurement state machine with scripted seconds.
// Run: npm run test:measurement
import { coachFor, Measurement, MEASURE_SECONDS, type TickInput } from '../src/measurement.js';

let failures = 0;
function check(name: string, ok: boolean, detail: string): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${detail})`);
  if (!ok) failures++;
}

const base: TickInput = {
  now: 0, deviceLive: true, finger: true, quality: 'good', qualityReasons: [],
  beatBpm: 72, stm32Bpm: 73, spo2: 97.5, temperature: 34.5, temperatureState: 'warming',
  respiration: 15, newestSampleIndex: 1000,
};

function run(m: Measurement, seconds: number, from: number, patch: (i: number) => Partial<TickInput> = () => ({})): number {
  for (let i = 0; i < seconds; i++) {
    const now = (from + i) * 1000;
    m.tick({ ...base, now, newestSampleIndex: 1000 + (from + i) * 100, ...patch(i) });
  }
  return from + seconds;
}

// 1. Normal measurement: waits, settles for 2 s, then counts 30 s.
{
  const m = new Measurement('stm32-01', 'rest', '', 0);
  let t = run(m, 3, 0, () => ({ finger: false, quality: 'none' }));
  check('waits for a finger', m.phase === 'waiting', `phase=${m.phase}`);
  t = run(m, 2, t);
  check('settles for 2 s before counting', m.phase === 'measuring' && m.status().seconds_left === MEASURE_SECONDS, `phase=${m.phase} left=${m.status().seconds_left}`);
  t = run(m, MEASURE_SECONDS, t, (i) => ({ beatBpm: 70 + (i % 5) }));
  check('finishes after 30 s', m.phase === 'done', `phase=${m.phase}`);
  const r = m.result(t * 1000, 31.2);
  check('median BPM from beat detection', r.bpm === 72 && r.bpm_source === 'beat_detection' && r.bpm_min === 70 && r.bpm_max === 74,
        `bpm=${r.bpm} ${r.bpm_min}–${r.bpm_max} source=${r.bpm_source}`);
  check('good quality', r.quality === 'good' && r.quality_good_pct === 100, `quality=${r.quality} ${r.quality_good_pct}%`);
  check('temperature still warming is flagged', r.temperature_stable === false, `stable=${r.temperature_stable}`);
}

// 2. A short finger lift is tolerated; a long one restarts the count.
{
  const m = new Measurement('stm32-01', 'rest', '', 0);
  let t = run(m, 2, 0);
  t = run(m, 10, t);
  t = run(m, 2, t, () => ({ finger: false, quality: 'none' }));
  check('short lift keeps measuring', m.phase === 'measuring' && m.status().seconds_left === MEASURE_SECONDS - 10,
        `phase=${m.phase} left=${m.status().seconds_left}`);
  t = run(m, 5, t, () => ({ finger: false, quality: 'none' }));
  check('long lift restarts', m.phase === 'waiting' && m.status().coach.includes('start again'), `phase=${m.phase} coach="${m.status().coach}"`);
}

// 3. Mostly poor signal: the result says so and falls back to STM32 BPM.
{
  const m = new Measurement('stm32-01', 'after_exercise', 'stairs', 0);
  let t = run(m, 2, 0);
  t = run(m, MEASURE_SECONDS, t, (i) => (i % 8 === 0 ? {} : { quality: 'poor', beatBpm: null, qualityReasons: ['Motion or pressure change'] }));
  const r = m.result(t * 1000, null);
  check('poor quality reported', r.quality === 'poor' && r.quality_notes[0] === 'Motion or pressure change',
        `quality=${r.quality} notes=${r.quality_notes.join('; ')}`);
  check('falls back to STM32 BPM', r.bpm_source === 'stm32' && r.bpm === 73, `bpm=${r.bpm} source=${r.bpm_source}`);
}

// 4. Never settles: times out with a reason.
{
  const m = new Measurement('stm32-01', 'rest', '', 0);
  run(m, 125, 0, () => ({ quality: 'poor', beatBpm: null, qualityReasons: ['Motion or pressure change'] }));
  check('times out', m.phase === 'failed' && (m.error ?? '').includes('two minutes'), `phase=${m.phase} error="${m.error}"`);
}

// 4b. `lifted` drives the buzzer: on while the finger is off during the count,
// off when it returns, and off once the grace period expires and the count restarts.
{
  const m = new Measurement('stm32-01', 'rest', '', 0);
  let t = run(m, 2, 0);
  check('no buzzer before the finger leaves', !m.lifted, `lifted=${m.lifted}`);
  t = run(m, 1, t, () => ({ finger: false, quality: 'none' }));
  check('buzzer when finger lifts mid-count', m.lifted, `lifted=${m.lifted}`);
  t = run(m, 1, t);
  check('buzzer stops when finger returns', !m.lifted && m.phase === 'measuring', `lifted=${m.lifted} phase=${m.phase}`);
  t = run(m, 5, t, () => ({ finger: false, quality: 'none' }));
  check('buzzer stops when the grace period ends', !m.lifted && m.phase === 'waiting', `lifted=${m.lifted} phase=${m.phase}`);
}

// 5. Coach messages are actionable.
check('coach for motion', coachFor({ deviceLive: true, finger: true, quality: 'poor', qualityReasons: ['Motion or pressure change'] }).includes('still'), '');
check('coach for weak pulse', coachFor({ deviceLive: true, finger: true, quality: 'poor', qualityReasons: ['Weak pulse, press the finger more firmly'] }).includes('firmly'), '');
check('coach when offline', coachFor({ deviceLive: false, finger: null, quality: 'none', qualityReasons: [] }).includes('not sending'), '');

console.log(failures ? `\n${failures} check(s) failed` : '\nAll measurement checks passed');
process.exitCode = failures ? 1 : 0;
