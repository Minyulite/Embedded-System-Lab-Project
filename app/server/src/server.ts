import express from 'express';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { analyzeWave, BeatTracker, temperatureTrend, type Hrv, type TemperatureTrend, type WaveAnalysis } from './analysis.js';
import { AlertEngine, type ActiveAlert } from './alerts.js';
import { Store, type StoredMeasurement } from './db.js';
import { CONTEXTS, Measurement, type MeasurementContext, type MeasurementResult } from './measurement.js';

// Local settings such as DATABASE_URL live in .env, which is not committed.
// Copy .env.example to .env to get started.
try { process.loadEnvFile(); } catch { /* no .env file: use the process environment only */ }

type Telemetry = {
  device_id: string;
  sequence: number;
  stm32_ms: number;
  temperature_c: number | null;
  ir: number;
  red: number;
  bpm: number | null;
  spo2_demo: number | null;
  finger_detected: boolean;
};

type ReceivedTelemetry = Telemetry & { received_at: string };

type AliveWebSocket = WebSocket & { isAlive?: boolean };

type WaveformUpload = {
  device_id: string;
  first_sample_index: number;
  sample_rate_hz: number;
  samples: [number, number][];
};
type WavePoint = { index: number; ir: number; red: number };

type AnalysisState = {
  computed_at: string;
  wave: WaveAnalysis | null;
  stm32_bpm: number | null;
  bpm_difference: number | null;   // beat detection minus STM32
  hrv: Hrv;
  temperature: TemperatureTrend;
  alerts: ActiveAlert[];
};

const WAVE_RATE_HZ = 100;
const WAVE_HISTORY_LIMIT = 3000; // 30 seconds at 100 Hz, enough for respiration
const WAVE_POST_MAX = 200; // larger batches let the ESP32 keep up over a high-latency tunnel
const STALE_MS = 5000;
let waveDeviceId: string | null = null;
let latestWaveAt: string | null = null;
const waveHistory: WavePoint[] = [];

function isWaveformUpload(value: unknown): value is WaveformUpload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const x = value as Record<string, unknown>;
  if (typeof x.device_id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(x.device_id)) return false;
  if (!Number.isSafeInteger(x.first_sample_index) || (x.first_sample_index as number) < 0) return false;
  if (x.sample_rate_hz !== WAVE_RATE_HZ) return false;
  if (!Array.isArray(x.samples) || x.samples.length < 1 || x.samples.length > WAVE_POST_MAX) return false;
  if ((x.first_sample_index as number) + x.samples.length > Number.MAX_SAFE_INTEGER) return false;
  return x.samples.every((p: unknown) => Array.isArray(p) && p.length === 2 && p.every(
    (n: unknown) =>
    typeof n === "number" &&
    Number.isInteger(n) &&
    n >= 0 &&
    n <= 65535
  ));
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));

const history: ReceivedTelemetry[] = [];
const HISTORY_LIMIT = 300;
const MAX_WS_BUFFERED_BYTES = 128 * 1024;
let latest: ReceivedTelemetry | null = null;

const isFiniteNumber = (x: unknown): x is number =>
  typeof x === 'number' && Number.isFinite(x);
const isOptionalNumber = (x: unknown): x is number | null =>
  x === null || isFiniteNumber(x);

// Keep the original Stage 3 payload and its validation rules.
function isTelemetry(value: unknown): value is Telemetry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const x = value as Record<string, unknown>;
  return (
    typeof x.device_id === 'string' &&
    /^[A-Za-z0-9_-]{1,32}$/.test(x.device_id) &&
    Number.isSafeInteger(x.sequence) && (x.sequence as number) >= 0 &&
    Number.isSafeInteger(x.stm32_ms) && (x.stm32_ms as number) >= 0 &&
    isOptionalNumber(x.temperature_c) &&
    isFiniteNumber(x.ir) && x.ir >= 0 && x.ir <= 65535 &&
    isFiniteNumber(x.red) && x.red >= 0 && x.red <= 65535 &&
    isOptionalNumber(x.bpm) &&
    isOptionalNumber(x.spo2_demo) &&
    typeof x.finger_detected === 'boolean'
  );
}

const server = createServer(app);
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

function broadcast(message: object): void {
  const payload = JSON.stringify(message);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.bufferedAmount < MAX_WS_BUFFERED_BYTES) {
      client.send(payload);
    }
  }
}

// ------------------------------------------------------------ measurements

// Without DATABASE_URL (or with DATABASE_URL=off) the server runs without saving measurements.
const databaseUrl = process.env.DATABASE_URL;
const store = new Store(!databaseUrl || databaseUrl === 'off' ? undefined : databaseUrl);

let measurement: Measurement | null = null;
let lastResult: { result: MeasurementResult | StoredMeasurement; saved: boolean } | null = null;

function measurementPayload() {
  return {
    db: store.status(),
    status: measurement ? measurement.status() : null,
    result: lastResult?.result ?? null,
    saved: lastResult?.saved ?? false,
  };
}

async function finishMeasurement(m: Measurement, now: number): Promise<void> {
  const rmssd = beatTracker.rmssdSince(m.measureStartIndex ?? 0).rmssd_ms;
  const result = m.result(now, rmssd);
  const stored = await store.insert(result);
  lastResult = { result: stored ?? result, saved: stored !== null };
  broadcast({ type: 'measurement', data: measurementPayload() });
  if (stored) broadcast({ type: 'measurements_changed' });
  console.log(`measurement ${stored ? `#${stored.id} saved` : 'not saved (no database)'}: ` +
    `bpm=${result.bpm ?? 'NA'} spo2=${result.spo2 ?? 'NA'} temp=${result.temperature_c ?? 'NA'} quality=${result.quality}`);
}

// ---------------------------------------------------------------- analysis

const beatTracker = new BeatTracker();
const alertEngine = new AlertEngine();
let analysisState: AnalysisState | null = null;

async function runAnalysis(): Promise<void> {
  const now = Date.now();
  const deviceLive = latest !== null && now - Date.parse(latest.received_at) < STALE_MS;
  const waveLive = latestWaveAt !== null && now - Date.parse(latestWaveAt) < STALE_MS;
  const wave = waveLive && waveHistory.length ? analyzeWave(waveHistory) : null;

  if (wave && wave.segment_start !== null && wave.quality.level !== 'none') {
    beatTracker.add(wave.beats, wave.segment_start, waveHistory.at(-1)!.index);
  }
  const hrv = beatTracker.hrv();
  const temperature = temperatureTrend(
    history.map((h) => ({ at: Date.parse(h.received_at), temp: h.temperature_c })), now);
  const stm32Bpm = deviceLive ? latest!.bpm : null;
  const trusted = wave && (wave.quality.level === 'good' || wave.quality.level === 'fair');
  const bpm = trusted && wave.beat_bpm !== null ? wave.beat_bpm : stm32Bpm;

  const { active } = alertEngine.evaluate({
    now,
    hasData: latest !== null,
    deviceLive,
    finger: deviceLive ? latest!.finger_detected : null,
    quality: wave?.quality.level ?? 'none',
    qualityReason: wave?.quality.reasons[0] ?? null,
    bpm,
    temperature: deviceLive ? latest!.temperature_c : null,
    temperatureTrend: temperature,
    spo2: deviceLive ? latest!.spo2_demo : null,
  });

  analysisState = {
    computed_at: new Date(now).toISOString(),
    wave,
    stm32_bpm: stm32Bpm,
    bpm_difference: wave?.beat_bpm != null && stm32Bpm != null ? Math.round((wave.beat_bpm - stm32Bpm) * 10) / 10 : null,
    hrv,
    temperature,
    alerts: active,
  };
  broadcast({ type: 'analysis', data: analysisState });

  if (measurement?.active) {
    measurement.tick({
      now,
      deviceLive,
      finger: deviceLive ? latest!.finger_detected : null,
      quality: wave?.quality.level ?? 'none',
      qualityReasons: wave?.quality.reasons ?? [],
      beatBpm: wave?.beat_bpm ?? null,
      stm32Bpm,
      spo2: deviceLive ? latest!.spo2_demo : null,
      temperature: deviceLive ? latest!.temperature_c : null,
      temperatureState: temperature.state,
      respiration: wave?.respiration_rate ?? null,
      newestSampleIndex: waveHistory.at(-1)?.index ?? null,
    });
    if (measurement.phase === 'done') await finishMeasurement(measurement, now);
    else broadcast({ type: 'measurement', data: measurementPayload() });
  }
}


const analysisTimer = setInterval(() => {
  runAnalysis().catch((err) => console.warn('[analysis]', err));
}, 1000);

// ------------------------------------------------------------------ routes

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    latest_received_at: latest?.received_at ?? null,
    websocket_clients: wss.clients.size,
    waveform_last_received_at: latestWaveAt,
    waveform_buffered_samples: waveHistory.length,
    database: store.status(),
  });
});

app.post('/api/telemetry', (req, res) => {
  if (!isTelemetry(req.body)) {
    res.status(400).json({ error: 'Invalid telemetry payload' });
    return;
  }

  latest = { ...req.body, received_at: new Date().toISOString() };
  history.push(latest);
  if (history.length > HISTORY_LIMIT) history.shift();

  // Keep Stage 3's response shape for the existing ESP32-S3 uploader.
  // `buzzer` tells the ESP32 to sound the STM32 buzzer while a measurement is active and there is
  // no finger on the sensor: not placed yet after pressing Start, or lifted mid-measurement.
  // Checked against this reading so it stops the moment the finger returns.
  const buzzer = measurement?.active === true && (measurement.lifted || !latest.finger_detected);
  res.status(200).json({ received: true, sequence: latest.sequence, buzzer });
  broadcast({ type: 'telemetry', data: latest });

  console.log(`seq=${latest.sequence} temp=${latest.temperature_c ?? 'NA'}C ` +
    `IR=${latest.ir} RED=${latest.red} BPM=${latest.bpm ?? 'NA'} ` +
    `SpO2_demo=${latest.spo2_demo ?? 'NA'} finger=${latest.finger_detected} ` +
    `clients=${wss.clients.size}`);
});

// Stage 5: raw MAX30100 sample-pair batches, separate from 1 Hz telemetry.
app.post('/api/waveform', (req, res) => {
  if (!isWaveformUpload(req.body)) {
    res.status(400).json({ error: 'Invalid waveform payload' });
    return;
  }
  const upload = req.body;
  let reset = false;
  const lastIndex = waveHistory.at(-1)?.index;
  // The STM32 was reflashed/rebooted, so its sample counter starts over.
  if (waveDeviceId !== upload.device_id ||
      (lastIndex !== undefined && upload.first_sample_index < 100 && lastIndex >= 200 &&
       upload.first_sample_index + upload.samples.length <= lastIndex)) {
    waveHistory.length = 0;
    waveDeviceId = upload.device_id;
    reset = true;
    beatTracker.reset();
  }
  // HTTP retries can deliver previously accepted batches. Avoid duplicates.
  const latestIndex = waveHistory.at(-1)?.index ?? -1;
  const points: WavePoint[] = [];
  for (let i = 0; i < upload.samples.length; ++i) {
    const index = upload.first_sample_index + i;
    if (index <= latestIndex) continue;
    const [ir, red] = upload.samples[i];
    points.push({ index, ir, red });
  }
  if (points.length === 0) {
    res.json({ received: true, count: 0, duplicate: true });
    return;
  }
  waveHistory.push(...points);
  if (waveHistory.length > WAVE_HISTORY_LIMIT) {
    waveHistory.splice(0, waveHistory.length - WAVE_HISTORY_LIMIT);
  }
  latestWaveAt = new Date().toISOString();
  res.status(200).json({ received: true, count: points.length, first_sample_index: points[0].index });
  broadcast({ type: 'waveform', device_id: upload.device_id,
              sample_rate_hz: WAVE_RATE_HZ, received_at: latestWaveAt,
              reset, points });

  console.log(`wave first=${points[0].index} n=${points.length} buffered=${waveHistory.length} clients=${wss.clients.size}`);
});

app.get('/api/waveform', (req, res) => {
  const n = Number(req.query.limit ?? 500);
  const count = Number.isInteger(n) ? Math.max(1, Math.min(n, WAVE_HISTORY_LIMIT)) : 500;
  res.json({ device_id: waveDeviceId, sample_rate_hz: WAVE_RATE_HZ,
             last_received_at: latestWaveAt, points: waveHistory.slice(-count) });
});

app.get('/api/latest', (_req, res) => {
  if (!latest) {
    res.status(404).json({ error: 'No telemetry received yet' });
    return;
  }
  res.json(latest);
});

app.get('/api/history', (req, res) => {
  const requested = Number(req.query.limit ?? 120);
  const limit = Number.isInteger(requested) ? Math.min(Math.max(requested, 1), HISTORY_LIMIT) : 120;
  res.json({ readings: history.slice(-limit) });
});

app.get('/api/analysis', (_req, res) => {
  res.json(analysisState);
});

// ------------------------------------------------------- measurement routes

const isContext = (v: unknown): v is MeasurementContext => typeof v === 'string' && (CONTEXTS as readonly string[]).includes(v);
const isNote = (v: unknown): v is string => typeof v === 'string' && v.length <= 200;

app.get('/api/measurements/current', (_req, res) => {
  res.json(measurementPayload());
});

app.post('/api/measurements/start', (req, res) => {
  const context = req.body?.context;
  const note = req.body?.note ?? '';
  if (!isContext(context) || !isNote(note)) {
    res.status(400).json({ error: `context must be one of ${CONTEXTS.join(', ')}; note at most 200 characters` });
    return;
  }
  if (measurement?.active) {
    res.status(409).json({ error: 'A measurement is already running', status: measurement.status() });
    return;
  }
  measurement = new Measurement(latest?.device_id ?? waveDeviceId ?? 'stm32-01', context, note.trim(), Date.now());
  lastResult = null;
  broadcast({ type: 'measurement', data: measurementPayload() });
  res.status(201).json(measurementPayload());
});

app.post('/api/measurements/cancel', (_req, res) => {
  measurement?.cancel();
  broadcast({ type: 'measurement', data: measurementPayload() });
  res.json(measurementPayload());
});

app.get('/api/measurements', async (req, res) => {
  if (!store.ready) { res.status(503).json({ error: 'Database unavailable', db: store.status() }); return; }
  const days = req.query.days === undefined || req.query.days === 'all' ? null : Number(req.query.days);
  const context = req.query.context === undefined || req.query.context === 'all' ? null : req.query.context;
  if ((days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) || (context !== null && !isContext(context))) {
    res.status(400).json({ error: 'Invalid days or context' });
    return;
  }
  const rows = await store.list({ days, context, limit: 500 });
  if (!rows) { res.status(503).json({ error: 'Database unavailable', db: store.status() }); return; }
  res.json({ db: store.status(), measurements: rows });
});

app.patch('/api/measurements/:id', async (req, res) => {
  if (!store.ready) { res.status(503).json({ error: 'Database unavailable' }); return; }
  const id = Number(req.params.id);
  const { context, note } = req.body ?? {};
  if (!Number.isSafeInteger(id) || (context !== undefined && !isContext(context)) || (note !== undefined && !isNote(note))) {
    res.status(400).json({ error: 'Invalid id, context or note' });
    return;
  }
  const updated = await store.update(id, { context, note: typeof note === 'string' ? note.trim() : undefined });
  if (!updated) { res.status(404).json({ error: 'Measurement not found' }); return; }
  if (lastResult && 'id' in lastResult.result && lastResult.result.id === id) lastResult = { result: updated, saved: true };
  broadcast({ type: 'measurements_changed' });
  res.json(updated);
});

app.delete('/api/measurements/:id', async (req, res) => {
  if (!store.ready) { res.status(503).json({ error: 'Database unavailable' }); return; }
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id)) { res.status(400).json({ error: 'Invalid id' }); return; }
  if (!(await store.remove(id))) { res.status(404).json({ error: 'Measurement not found' }); return; }
  if (lastResult && 'id' in lastResult.result && lastResult.result.id === id) lastResult = null;
  broadcast({ type: 'measurements_changed' });
  broadcast({ type: 'measurement', data: measurementPayload() });
  res.status(204).end();
});

const publicDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
app.use(express.static(publicDirectory, { index: 'index.html', extensions: ['html'] }));

server.on('upgrade', (request, socket, head) => {
  let pathname: string;
  try {
    pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
  } catch {
    socket.destroy();
    return;
  }
  if (pathname !== '/ws') {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, (client) => {
    wss.emit('connection', client, request);
  });
});

wss.on('connection', (client: AliveWebSocket) => {
  client.isAlive = true;
  client.on('pong', () => { client.isAlive = true; });
  client.send(JSON.stringify({
    type: 'snapshot',
    latest,
    history: history.slice(-120),
    waveform: { device_id: waveDeviceId, sample_rate_hz: WAVE_RATE_HZ,
                last_received_at: latestWaveAt, points: waveHistory.slice(-800) },
    analysis: analysisState,
    measurement: measurementPayload(),
  }));
});

// Periodically detect browser connections that have disappeared abruptly.
const heartbeat = setInterval(() => {
  for (const client of wss.clients) {
    const connection = client as AliveWebSocket;
    if (connection.isAlive === false) {
      connection.terminate();
      continue;
    }
    connection.isAlive = false;
    connection.ping();
  }
}, 30000);
server.on('close', () => {
  clearInterval(heartbeat);
  clearInterval(analysisTimer);
});

void store.start(() => broadcast({ type: 'measurement', data: measurementPayload() }));

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? '0.0.0.0';
server.listen(port, host, () => {
  console.log(`Pulseboard listening at http://localhost:${port}`);
  console.log('GET /, /health, /api/latest, /api/history, /api/waveform, /api/analysis, /api/measurements');
  console.log('POST /api/telemetry, /api/waveform, /api/measurements/start, /api/measurements/cancel; WebSocket /ws');
});
