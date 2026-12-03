import express from 'express';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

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
  // Added by STM32 frame version 2; absent when an older uploader sends.
  signal_status?: SignalStatus | null;
  ratio_r?: number | null;
  perfusion_index?: number | null;
};

const SIGNAL_STATUSES = ['no_finger', 'settling', 'low_signal', 'motion', 'saturated', 'ok'] as const;
type SignalStatus = (typeof SIGNAL_STATUSES)[number];

type ReceivedTelemetry = Telemetry & { received_at: string };

type AliveWebSocket = WebSocket & { isAlive?: boolean };

type WaveformUpload = {
  device_id: string;
  first_sample_index: number;
  sample_rate_hz: number;
  samples: [number, number][];
};
type WavePoint = { index: number; ir: number; red: number };
const WAVE_RATE_HZ = 100;
const WAVE_HISTORY_LIMIT = 1200; // 12 seconds at 100 Hz
const WAVE_POST_MAX = 100;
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
// For fields that older uploaders omit entirely.
const isAbsentOrNumber = (x: unknown): boolean => x === undefined || isOptionalNumber(x);
const isAbsentOrStatus = (x: unknown): boolean =>
  x === undefined || x === null || (typeof x === 'string' && (SIGNAL_STATUSES as readonly string[]).includes(x));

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
    typeof x.finger_detected === 'boolean' &&
    isAbsentOrStatus(x.signal_status) &&
    isAbsentOrNumber(x.ratio_r) &&
    isAbsentOrNumber(x.perfusion_index)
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

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    latest_received_at: latest?.received_at ?? null,
    websocket_clients: wss.clients.size,
    waveform_last_received_at: latestWaveAt,
    waveform_buffered_samples: waveHistory.length,
  });
});

app.post('/api/telemetry', (req, res) => {
  if (!isTelemetry(req.body)) {
    res.status(400).json({ error: 'Invalid telemetry payload' });
    return;
  }

  // Copy known fields only, so unexpected keys are not stored or broadcast.
  const body = req.body as Telemetry;
  latest = {
    device_id: body.device_id,
    sequence: body.sequence,
    stm32_ms: body.stm32_ms,
    temperature_c: body.temperature_c,
    ir: body.ir,
    red: body.red,
    bpm: body.bpm,
    spo2_demo: body.spo2_demo,
    finger_detected: body.finger_detected,
    signal_status: body.signal_status ?? null,
    ratio_r: body.ratio_r ?? null,
    perfusion_index: body.perfusion_index ?? null,
    received_at: new Date().toISOString(),
  };
  history.push(latest);
  if (history.length > HISTORY_LIMIT) history.shift();

  // Keep Stage 3's response shape; a pending command rides along with it,
  // because the ESP32-S3 only talks to the server when it POSTs.
  const command = takePendingBuzzer();
  res.status(200).json({
    received: true,
    sequence: latest.sequence,
    command: command ? { type: 'buzzer', duration_ms: command.duration_ms } : null,
  });
  broadcast({ type: 'telemetry', data: latest });
  if (command) {
    broadcast({ type: 'buzzer', status: 'sent', id: command.id });
    console.log(`buzzer #${command.id} ${command.duration_ms} ms -> ESP32-S3`);
  }

  console.log(`seq=${latest.sequence} temp=${latest.temperature_c ?? 'NA'}C ` +
    `IR=${latest.ir} RED=${latest.red} BPM=${latest.bpm ?? 'NA'} ` +
    `SpO2_demo=${latest.spo2_demo ?? 'NA'} R=${latest.ratio_r ?? 'NA'} ` +
    `PI=${latest.perfusion_index ?? 'NA'} status=${latest.signal_status ?? 'NA'} ` +
    `finger=${latest.finger_detected} ` +
    `clients=${wss.clients.size}`);
});

// ---- Manual buzzer test: browser -> server -> (telemetry reply) -> ESP32 -> STM32
type BuzzerCommand = { id: number; duration_ms: number; requested_at: number };
const BUZZER_DEFAULT_MS = 500;
const BUZZER_MAX_MS = 2000;
const BUZZER_EXPIRE_MS = 10000;  // the device POSTs about once per second
let pendingBuzzer: BuzzerCommand | null = null;
let nextBuzzerId = 1;

function takePendingBuzzer(): BuzzerCommand | null {
  const command = pendingBuzzer;
  pendingBuzzer = null;
  return command;
}

app.post('/api/buzzer', (req, res) => {
  const requested = (req.body as { duration_ms?: unknown } | undefined)?.duration_ms;
  const duration = requested === undefined ? BUZZER_DEFAULT_MS : requested;
  if (!Number.isInteger(duration) || (duration as number) < 50 || (duration as number) > BUZZER_MAX_MS) {
    res.status(400).json({ error: `duration_ms must be an integer from 50 to ${BUZZER_MAX_MS}` });
    return;
  }
  pendingBuzzer = { id: nextBuzzerId++, duration_ms: duration as number, requested_at: Date.now() };
  res.status(202).json({ queued: true, id: pendingBuzzer.id, duration_ms: pendingBuzzer.duration_ms });
  broadcast({ type: 'buzzer', status: 'queued', id: pendingBuzzer.id });
});

const buzzerExpiry = setInterval(() => {
  if (pendingBuzzer && Date.now() - pendingBuzzer.requested_at > BUZZER_EXPIRE_MS) {
    broadcast({ type: 'buzzer', status: 'expired', id: pendingBuzzer.id });
    pendingBuzzer = null;
  }
}, 1000);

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

const publicDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
app.use(express.static(publicDirectory, { index: 'index.html' }));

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
  clearInterval(buzzerExpiry);
});

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? '0.0.0.0';
server.listen(port, host, () => {
  console.log(`Stage 5 dashboard listening at http://localhost:${port}`);
  console.log('GET /, /health, /api/latest, /api/history, /api/waveform');
  console.log('POST /api/telemetry, POST /api/waveform, POST /api/buzzer, WebSocket /ws');
});
