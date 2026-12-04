// Mock STM32 + ESP32: sends the same HTTP requests the real ESP32 uploader
// (ard/Telemetry_Upload) sends, so the dashboard can be developed without boards.
//
//   npm run mock                      realistic: occasional motion and packet loss
//   npm run mock -- --clean           no motion, no packet loss
//   npm run mock -- --finger-cycle    finger on 40 s, off 8 s, repeat
//   npm run mock -- --exercise        heart rate climbs to ~130 BPM, holds, then recovers
//   npm run mock -- --fever           temperature settles at 38.2 °C
//   npm run mock -- --bpm 95          change the resting heart rate
//
// Environment: TEST_URL (default http://127.0.0.1:8080)

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? Number(args[i + 1]) : fallback;
};

const BASE = process.env.TEST_URL ?? 'http://127.0.0.1:8080';
const DEVICE_ID = 'stm32-01';
const FS_HZ = 100;
const REST_BPM = option('--bpm', 72);
const CLEAN = flag('--clean');
const FINGER_CYCLE = flag('--finger-cycle');
const EXERCISE = flag('--exercise');
const TEMP_TARGET = flag('--fever') ? 38.2 : 36.5;
const BREATHS_PER_MIN = 15;
const FINGER_ON_MS = 40_000;
const FINGER_OFF_MS = 8_000;
const MOTION_EVERY_S = 60;        // a motion burst every minute...
const MOTION_FIRST_S = 45;        // ...starting 45 s in
const MOTION_LENGTH_S = 4;
const TELEMETRY_LOSS = CLEAN ? 0 : 0.02;   // share of summary packets lost
const WAVE_DROP = CLEAN ? 0 : 0.01;        // share of waveform batches that lose samples
const PPG_WARMUP_SAMPLES = 600;   // STM32 needs a full 6 s window before BPM is valid
const WAVE_POST_INTERVAL_MS = 500;
const WAVE_POST_MAX = 100;

const bootMs = Date.now();
let sampleIndex = 0;          // monotonically increasing, like g_wave_written
let fingerSamples = 0;        // consecutive samples with finger present
let phase = 0;                // heart-cycle phase, 0..1
let beatPeriod = 60 / REST_BPM;
let tempC = 33.2;             // skin warms up toward the target
let sequence = 0;
let lastIr = 0;
let lastRed = 0;
let motionPhase = Math.random() * 10;
const waveQueue = [];         // pending [ir, red] pairs, like the ESP32 queue
let waveQueueFirst = 0;

const uptime = () => Date.now() - bootMs;
const noise = (amp) => (Math.random() * 2 - 1) * amp;

function fingerPresent() {
  if (!FINGER_CYCLE) return true;
  return uptime() % (FINGER_ON_MS + FINGER_OFF_MS) < FINGER_ON_MS;
}

function inMotion(t) {
  if (CLEAN || t < MOTION_FIRST_S) return false;
  return (t - MOTION_FIRST_S) % MOTION_EVERY_S < MOTION_LENGTH_S;
}

/** Target heart rate. Exercise: rest 20 s, climb to 130 over 60 s, hold 60 s, recover over 80 s. */
function targetBpm(t) {
  const drift = 3 * Math.sin(t / 9);
  if (!EXERCISE) return REST_BPM + drift;
  const peak = 130;
  if (t < 20) return REST_BPM + drift;
  if (t < 80) return REST_BPM + (peak - REST_BPM) * ((t - 20) / 60) + drift;
  if (t < 140) return peak + drift;
  if (t < 220) return peak - (peak - REST_BPM - 4) * ((t - 140) / 80) + drift;
  return REST_BPM + 4 + drift;
}

// One PPG beat: systolic peak plus a smaller dicrotic wave.
function pulseShape(p) {
  const g = (x, mu, sigma) => Math.exp(-((x - mu) ** 2) / (2 * sigma ** 2));
  return g(p, 0.18, 0.07) + 0.35 * g(p, 0.48, 0.09);
}

function nextSample() {
  const finger = fingerPresent();
  const t = sampleIndex / FS_HZ;
  let ir, red;
  if (finger) {
    phase += 1 / (beatPeriod * FS_HZ);
    if (phase >= 1) {
      // Each beat gets its own length: breathing speeds the heart up on the
      // in-breath (respiratory sinus arrhythmia), plus a little randomness.
      phase -= 1;
      const rsa = 0.05 * Math.sin(2 * Math.PI * (BREATHS_PER_MIN / 60) * t);
      beatPeriod = (60 / targetBpm(t)) * (1 + rsa + noise(0.015));
    }
    const beat = pulseShape(phase);
    const breathing = Math.sin(2 * Math.PI * (BREATHS_PER_MIN / 60) * t);
    let motion = 0;
    if (inMotion(t)) {
      motionPhase += 0.013;
      motion = 1800 * Math.sin(2 * Math.PI * 1.3 * t + motionPhase) + 900 * Math.sin(2 * Math.PI * 2.9 * t + 1) + noise(250);
    }
    // Raw MAX30100 values drop when more blood absorbs the light.
    ir = 15400 + 120 * breathing - 180 * beat + motion + noise(12);
    red = 22300 + 160 * breathing - 230 * beat + motion * 1.2 + noise(15);
    fingerSamples++;
  } else {
    ir = 250 + noise(60);
    red = 180 + noise(50);
    fingerSamples = 0;
  }
  lastIr = Math.max(0, Math.min(65535, Math.round(ir)));
  lastRed = Math.max(0, Math.min(65535, Math.round(red)));
  if (waveQueue.length === 0) waveQueueFirst = sampleIndex;
  waveQueue.push([lastIr, lastRed]);
  sampleIndex++;
}

async function post(path, body) {
  try {
    const res = await fetch(BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(1200),
    });
    return res.status;
  } catch {
    return -1;
  }
}

async function sendSummary() {
  const finger = fingerPresent();
  const t = sampleIndex / FS_HZ;
  tempC += (TEMP_TARGET - tempC) * 0.02 + noise(0.02);
  const pulseReady = finger && fingerSamples >= PPG_WARMUP_SAMPLES;
  const currentBpm = 60 / beatPeriod;
  // During motion the STM32's autocorrelation locks onto the movement instead.
  const stm32Bpm = !pulseReady ? null : inMotion(t) ? 95 + noise(25) : currentBpm + noise(0.8);
  const body = {
    device_id: DEVICE_ID,
    sequence,
    stm32_ms: uptime(),
    temperature_c: Number(tempC.toFixed(3)),
    ir: lastIr,
    red: lastRed,
    bpm: stm32Bpm === null ? null : Number(stm32Bpm.toFixed(1)),
    spo2_demo: pulseReady ? Number((97.5 + noise(1)).toFixed(1)) : null,
    finger_detected: finger,
  };
  sequence++;
  if (Math.random() < TELEMETRY_LOSS) {
    console.log(`DROP seq=${body.sequence} (simulated lost packet)`);
    return;
  }
  const status = await post('/api/telemetry', body);
  console.log(`POST seq=${body.sequence} status=${status} temp=${body.temperature_c} ` +
              `bpm=${body.bpm ?? 'NA'} spo2=${body.spo2_demo ?? 'NA'} finger=${finger}` +
              `${inMotion(t) ? ' motion' : ''}`);
}

async function sendWave() {
  if (waveQueue.length === 0) return;
  if (Math.random() < WAVE_DROP && waveQueue.length > 10) {
    // Like the ESP32 dropping its oldest samples when its queue overflows.
    waveQueue.splice(0, 10);
    waveQueueFirst += 10;
    console.log('DROP 10 waveform samples (simulated queue overflow)');
  }
  const samples = waveQueue.slice(0, WAVE_POST_MAX);
  const status = await post('/api/waveform', {
    device_id: DEVICE_ID,
    first_sample_index: waveQueueFirst,
    sample_rate_hz: FS_HZ,
    samples,
  });
  if (status >= 200 && status < 300) {
    waveQueue.splice(0, samples.length);
    waveQueueFirst += samples.length;
  } else {
    // Keep at most ~5 s of samples while the server is unreachable.
    const overflow = waveQueue.length - 512;
    if (overflow > 0) {
      waveQueue.splice(0, overflow);
      waveQueueFirst += overflow;
    }
    console.log(`WAVE status=${status} queue=${waveQueue.length} (is the server running at ${BASE}?)`);
  }
}

// Generate samples in real time at 100 Hz.
let generated = 0;
setInterval(() => {
  const due = Math.floor(uptime() / (1000 / FS_HZ));
  while (generated < due) { nextSample(); generated++; }
}, 10);

setInterval(sendSummary, 1000);
setInterval(sendWave, WAVE_POST_INTERVAL_MS);

const modes = [CLEAN ? 'clean' : 'realistic', FINGER_CYCLE && 'finger-cycle', EXERCISE && 'exercise',
               TEMP_TARGET > 37 && 'fever'].filter(Boolean).join(', ');
console.log(`Mock STM32/ESP32 -> ${BASE}  (rest ${REST_BPM} BPM; ${modes})`);
console.log('BPM/SpO2 stay null for the first 6 s, like the real STM32. Ctrl+C to stop.');
