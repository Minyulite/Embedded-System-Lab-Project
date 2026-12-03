export {};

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
  signal_status?: string | null;
  ratio_r?: number | null;
  perfusion_index?: number | null;
  received_at: string;
};

const SIGNAL_LABELS: Record<string, string> = {
  no_finger: 'No finger',
  settling: 'Settling…',
  low_signal: 'Weak signal',
  motion: 'Motion — hold still',
  saturated: 'Saturated — press lighter',
  ok: 'Signal OK',
};

function signalLabel(reading: Telemetry): string {
  const label = reading.signal_status ? SIGNAL_LABELS[reading.signal_status] : undefined;
  return label ?? (reading.finger_detected ? 'Finger detected' : 'No finger');
}
type WavePoint = { index: number; ir: number; red: number };
type WaveformSnapshot = {
  device_id: string | null;
  sample_rate_hz: number;
  last_received_at: string | null;
  points: WavePoint[];
};
type SnapshotMessage = { type: 'snapshot'; latest: Telemetry | null; history: Telemetry[];
                         waveform?: WaveformSnapshot };
type TelemetryMessage = { type: 'telemetry'; data: Telemetry };
type WaveformMessage = {
  type: 'waveform'; device_id: string; sample_rate_hz: number;
  received_at: string; reset: boolean; points: WavePoint[];
};
type BuzzerMessage = { type: 'buzzer'; status: 'queued' | 'sent' | 'expired'; id: number };
type Incoming = SnapshotMessage | TelemetryMessage | WaveformMessage | BuzzerMessage;
type WaveViewPoint = { index: number; ir: number; red: number; irAC: number | null; redAC: number | null };
type WaveSeries = { get: (p: WaveViewPoint) => number | null; color: string };
type Status = 'connecting' | 'waiting' | 'live' | 'stale' | 'offline';
type PlotSeries = { get: (reading: Telemetry) => number | null; color: string };

const STALE_MS = 5000;
const MAX_HISTORY = 300;
const CHART_WINDOW_MS = 120000;
const WAVE_WINDOW_SAMPLES = 500;   // 5 sec at nominal 100 Hz
const MAX_WAVE_HISTORY = 1200;     // preserve filter warmup before plot
const BASELINE_ALPHA = 0.01;       // EMA DC tracking at 100 Hz (visualization only)
const FINGER_THRESHOLD = 1000;
const el = (id: string): HTMLElement => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element: ${id}`);
  return element;
};
const canvas = (id: string): HTMLCanvasElement => {
  const element = el(id);
  if (!(element instanceof HTMLCanvasElement)) throw new Error(`Not a canvas: ${id}`);
  return element;
};

let history: Telemetry[] = [];
let latest: Telemetry | null = null;
let waveHistory: WavePoint[] = [];
let lastWaveReceivedAt: string | null = null;
let waveRate = 100;
let socket: WebSocket | null = null;
let reconnectDelay = 1000;
let reconnectTimer: number | null = null;
let status: Status = 'connecting';

const COLORS = { teal: '#42ddc0', violet: '#ab96fa', amber: '#ffc26e', pink: '#fa88aa' };

function isCurrent(): boolean {
  if (!latest || !socket || socket.readyState !== WebSocket.OPEN) return false;
  const age = Date.now() - Date.parse(latest.received_at);
  return Number.isFinite(age) && age < STALE_MS && age >= -3000;
}

function getStatus(): Status {
  if (!socket) return 'connecting';
  if (socket.readyState === WebSocket.CONNECTING) return 'connecting';
  if (socket.readyState !== WebSocket.OPEN) return 'offline';
  if (!latest) return 'waiting';
  return isCurrent() ? 'live' : 'stale';
}

function ageText(iso: string): string {
  const elapsed = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (elapsed < 2) return 'Just now';
  if (elapsed < 60) return `${elapsed}s ago`;
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)}m ago`;
  return `${Math.floor(elapsed / 3600)}h ago`;
}
function format(value: number | null | undefined, digits = 1): string {
  return value == null || !Number.isFinite(value) ? '—' : value.toFixed(digits);
}
function integer(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? '—' : Math.round(value).toLocaleString();
}

function setText(id: string, text: string): void {
  const target = el(id);
  if (target.textContent !== text) target.textContent = text;
}

function updateStatus(): void {
  const next = getStatus();
  status = next;
  const labels: Record<Status, string> = {
    connecting: 'Connecting', waiting: 'Waiting for data', live: 'Live', stale: 'Sensor data stale', offline: 'Disconnected',
  };
  setText('connectionText', labels[next]);
  setText('sideStatus', labels[next]);
  const dotSidebar = el('sidebarDot');
  dotSidebar.className = `status-dot ${next === 'live' ? 'live' : next === 'stale' ? 'stale' : next === 'offline' ? 'offline' : ''}`;
  const pillDot = el('connectionPill').querySelector('.status-dot');
  if (pillDot) pillDot.className = dotSidebar.className;
  const banner = el('healthBanner');
  banner.className = `health-banner ${next}`;
  const title: Record<Status, string> = {
    connecting: 'Connecting to the dashboard server',
    waiting: 'Waiting for the first STM32 reading',
    live: 'Live telemetry is flowing normally',
    stale: 'No new sensor measurements',
    offline: 'WebSocket connection lost',
  };
  const description: Record<Status, string> = {
    connecting: 'Opening a WebSocket to the local TypeScript backend.',
    waiting: 'The server is reachable. Start STM32 and ESP32-S3 to begin streaming.',
    live: 'The ESP32-S3 is uploading data and your browser is receiving updates.',
    stale: 'The latest measurement is too old. Check STM32, ESP32-S3 or Wi-Fi.',
    offline: 'The browser will automatically try reconnecting to the backend.',
  };
  setText('healthTitle', title[next]);
  setText('healthDescription', description[next]);
  setText('healthAge', latest ? ageText(latest.received_at) : '—');
  setText('lastUpdate', latest ? new Date(latest.received_at).toLocaleTimeString() : 'No data yet');
  setText('deviceId', latest ? `Device ${latest.device_id} · Seq ${latest.sequence}` : 'Device —');

  // Never show outdated measurements as if they are live.
  const current = next === 'live' ? latest : null;
  setText('temperature', format(current?.temperature_c));
  setText('bpm', format(current?.bpm));
  setText('spo2', format(current?.spo2_demo));
  setText('ir', integer(current?.ir));
  setText('red', integer(current?.red));
  setText('fingerTag', current ? signalLabel(current) : 'Unavailable');
  updateWaveStatus();
}

function updateWaveStatus(): void {
  const age = lastWaveReceivedAt ? Date.now() - Date.parse(lastWaveReceivedAt) : Number.POSITIVE_INFINITY;
  const connected = socket?.readyState === WebSocket.OPEN;
  const streaming = connected && age >= -3000 && age < STALE_MS;
  setText('waveStreamStatus', streaming
    ? `Streaming · ${waveRate} Hz nominal`
    : !lastWaveReceivedAt ? 'Waiting for waveform packets' : 'Waveform stream stale');
  setText('waveStreamAge', lastWaveReceivedAt ? ageText(lastWaveReceivedAt) : 'No packets yet');
  const dot = el('waveDot');
  dot.className = `status-dot ${streaming ? 'live' : !connected ? 'offline' : 'stale'}`;
}

function updateWaveHistory(points: WavePoint[], reset: boolean): void {
  if (reset) waveHistory = [];
  for (const point of points) {
    if (!Number.isSafeInteger(point.index) || point.index < 0) continue;
    if (!Number.isInteger(point.ir) || !Number.isInteger(point.red)) continue;
    if (waveHistory.length && point.index <= waveHistory[waveHistory.length - 1].index) continue;
    waveHistory.push(point);
  }
  if (waveHistory.length > MAX_WAVE_HISTORY) waveHistory = waveHistory.slice(-MAX_WAVE_HISTORY);
}

function updateHistory(reading: Telemetry): void {
  if (history.length > 0) {
    const previous = history[history.length - 1];
    if (reading.received_at === previous.received_at && reading.sequence === previous.sequence && reading.device_id === previous.device_id) return;
  }
  history.push(reading);
  if (history.length > MAX_HISTORY) history = history.slice(-MAX_HISTORY);
}

function connect(): void {
  if (reconnectTimer != null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${scheme}//${location.host}/ws`;
  socket = new WebSocket(url);
  const active = socket;
  status = 'connecting';
  updateStatus();

  active.addEventListener('open', () => {
    if (socket !== active) return;
    reconnectDelay = 1000;
    updateStatus();
  });
  active.addEventListener('message', (event) => {
    if (socket !== active) return;
    try {
      const message = JSON.parse(String(event.data)) as Incoming;
      if (message.type === 'snapshot') {
        history = Array.isArray(message.history) ? message.history.slice(-MAX_HISTORY) : [];
        latest = message.latest;
        waveHistory = [];
        if (message.waveform) {
          updateWaveHistory(message.waveform.points ?? [], true);
          lastWaveReceivedAt = message.waveform.last_received_at;
          waveRate = message.waveform.sample_rate_hz;
        }
        drawCharts();
      } else if (message.type === 'telemetry') {
        latest = message.data;
        updateHistory(message.data);
        drawCharts();
      } else if (message.type === 'waveform') {
        waveRate = message.sample_rate_hz;
        lastWaveReceivedAt = message.received_at;
        updateWaveHistory(message.points, message.reset);
        drawWaveCharts();
      } else if (message.type === 'buzzer') {
        onBuzzerMessage(message);
      }
      updateStatus();
    } catch (error) {
      console.warn('Ignored malformed WebSocket message:', error);
    }
  });
  active.addEventListener('close', () => {
    if (socket !== active) return;
    updateStatus();
    reconnectTimer = window.setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 1.7, 12000);
  });
  active.addEventListener('error', () => active.close());
}

function niceValue(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1000) return Math.round(value).toLocaleString();
  if (abs >= 10) return value.toFixed(1);
  return value.toFixed(2);
}

function drawLineChart(id: string, emptyId: string, series: PlotSeries[], normalizeIndependently = false): void {
  const target = canvas(id);
  const ctx = target.getContext('2d');
  if (!ctx) return;
  const rect = target.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  target.width = Math.round(rect.width * dpr);
  target.height = Math.round(rect.height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = rect.width;
  const h = rect.height;
  ctx.clearRect(0, 0, w, h);

  const end = latest ? Date.parse(latest.received_at) : Date.now();
  const start = end - CHART_WINDOW_MS;
  const rows = history.filter((item) => {
    const t = Date.parse(item.received_at);
    return Number.isFinite(t) && t >= start && t <= end;
  });
  const available = series.some((entry) => rows.some((item) => {
    const v = entry.get(item);
    return v != null && Number.isFinite(v);
  }));
  el(emptyId).hidden = available;
  if (!available) return;

  const left = normalizeIndependently ? 16 : 45;
  const top = 10;
  const right = 8;
  const bottom = 23;
  const plotW = w - left - right;
  const plotH = h - top - bottom;
  if (plotW <= 0 || plotH <= 0) return;

  const numbers = series.flatMap((entry) => rows.map(entry.get).filter((v): v is number => v != null && Number.isFinite(v)));
  const ranges: { min: number; max: number }[] = [];
  const sharedMin = Math.min(...numbers);
  const sharedMax = Math.max(...numbers);
  for (const entry of series) {
    const own = rows.map(entry.get).filter((v): v is number => v != null && Number.isFinite(v));
    const min = normalizeIndependently ? Math.min(...own) : sharedMin;
    const max = normalizeIndependently ? Math.max(...own) : sharedMax;
    const spread = Math.max(1, max - min);
    const padding = spread * .15;
    ranges.push({ min: min - padding, max: max + padding });
  }

  const x = (item: Telemetry) => left + (Date.parse(item.received_at) - start) / CHART_WINDOW_MS * plotW;
  const y = (value: number, range: { min: number; max: number }) => top + (1 - (value - range.min) / (range.max - range.min)) * plotH;

  ctx.font = '10px ui-sans-serif, system-ui';
  ctx.textAlign = 'left';
  for (let row = 0; row <= 3; row++) {
    const lineY = top + row * plotH / 3;
    ctx.strokeStyle = '#2a3a50';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(left, lineY); ctx.lineTo(w - right, lineY); ctx.stroke();
    if (!normalizeIndependently) {
      ctx.fillStyle = '#7388a1';
      const range = ranges[0];
      const labelValue = range.max - row * (range.max - range.min) / 3;
      ctx.fillText(niceValue(labelValue), 1, lineY + 3);
    }
  }

  ctx.fillStyle = '#7388a1';
  ctx.textAlign = 'left';
  ctx.fillText('−2m', left, h - 5);
  ctx.textAlign = 'center';
  ctx.fillText('−1m', left + plotW / 2, h - 5);
  ctx.textAlign = 'right';
  ctx.fillText('Now', w - right, h - 5);

  for (let s = 0; s < series.length; s++) {
    const entry = series[s];
    const range = ranges[s];
    ctx.strokeStyle = entry.color;
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    let drawing = false;
    let lastTime: number | null = null;
    let visibleCount = 0;
    for (const item of rows) {
      const val = entry.get(item);
      const time = Date.parse(item.received_at);
      if (val == null || !Number.isFinite(val)) {
        drawing = false;
        continue;
      }
      const px = x(item);
      const py = y(val, range);
      if (!drawing || (lastTime != null && time - lastTime > STALE_MS)) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
      lastTime = time;
      drawing = true;
      visibleCount++;
    }
    ctx.stroke();
    if (visibleCount === 1) {
      const item = rows.find((r) => entry.get(r) != null);
      if (item) {
        const val = entry.get(item)!;
        ctx.beginPath(); ctx.arc(x(item), y(val, range), 3, 0, 2 * Math.PI); ctx.fillStyle = entry.color; ctx.fill();
      }
    }
  }
}

/* Estimate a slowly varying DC baseline from EACH raw sample. Keep the
 * original samples unchanged; the AC display is raw-minus-EMA-DC, not the
 * same filter as the STM32's experimental BPM algorithm.
 * Warm up from more history than shown, then plot only the latest 5 seconds.
 */
function buildWaveView(): WaveViewPoint[] {
  let dcIR: number | null = null;
  let dcRed: number | null = null;
  let previousIndex: number | null = null;
  const view: WaveViewPoint[] = [];
  for (const raw of waveHistory) {
    const validFinger = raw.ir >= FINGER_THRESHOLD && raw.red >= FINGER_THRESHOLD &&
                        raw.ir < 65000 && raw.red < 65000;
    if (!validFinger || (previousIndex !== null && raw.index !== previousIndex + 1)) {
      dcIR = null;
      dcRed = null;
    }
    let irAC: number | null = null;
    let redAC: number | null = null;
    if (validFinger) {
      if (dcIR === null || dcRed === null) {
        dcIR = raw.ir;
        dcRed = raw.red;
      }
      irAC = raw.ir - dcIR;
      redAC = raw.red - dcRed;
      dcIR += BASELINE_ALPHA * irAC;
      dcRed += BASELINE_ALPHA * redAC;
    }
    view.push({ ...raw, irAC, redAC });
    previousIndex = raw.index;
  }
  return view;
}

function drawWaveChart(id: string, emptyId: string, all: WaveViewPoint[], series: WaveSeries[]): void {
  const target = canvas(id);
  const ctx = target.getContext('2d');
  if (!ctx) return;
  const rect = target.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  target.width = Math.round(rect.width * dpr);
  target.height = Math.round(rect.height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = rect.width;
  const h = rect.height;
  ctx.clearRect(0, 0, w, h);

  const endIndex = all.at(-1)?.index ?? 0;
  const firstIndex = endIndex - WAVE_WINDOW_SAMPLES;
  const rows = all.filter((p) => p.index >= firstIndex);
  const available = series.some((seriesItem) => rows.some((p) => seriesItem.get(p) !== null));
  el(emptyId).hidden = available;
  if (!available) return;

  const left = 16;
  const top = 9;
  const right = 10;
  const bottom = 25;
  const plotW = w - left - right;
  const plotH = h - top - bottom;
  if (plotW < 20 || plotH < 20) return;
  const ranges = series.map((item) => {
    const vals = rows.map(item.get).filter((v): v is number => v != null && Number.isFinite(v));
    if (vals.length === 0) return null;
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const p = Math.max(5, (max - min) * .2);
    return { min: min - p, max: max + p };
  });
  const x = (index: number) => left + (index - firstIndex) / WAVE_WINDOW_SAMPLES * plotW;
  const y = (v: number, range: { min: number; max: number }) =>
    top + (1 - (v - range.min) / (range.max - range.min)) * plotH;

  for (let i = 0; i <= 4; ++i) {
    const yy = top + i * plotH / 4;
    ctx.strokeStyle = '#29394f';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(left, yy); ctx.lineTo(w - right, yy); ctx.stroke();
  }
  ctx.font = '11px ui-sans-serif, system-ui';
  ctx.fillStyle = '#91a6bf';
  ctx.textAlign = 'left'; ctx.fillText('−5s', left, h - 6);
  ctx.textAlign = 'center'; ctx.fillText('−2.5s', left + plotW / 2, h - 6);
  ctx.textAlign = 'right'; ctx.fillText('Now', w - right, h - 6);

  series.forEach((item, seriesIndex) => {
    const range = ranges[seriesIndex];
    if (!range) return;
    ctx.strokeStyle = item.color;
    ctx.lineWidth = 1.7;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    let prev: number | null = null;
    for (const p of rows) {
      const value = item.get(p);
      if (value == null || !Number.isFinite(value)) {
        prev = null;
        continue;
      }
      if (prev === null || p.index !== prev + 1) ctx.moveTo(x(p.index), y(value, range));
      else ctx.lineTo(x(p.index), y(value, range));
      prev = p.index;
    }
    ctx.stroke();
  });
}

function drawWaveCharts(): void {
  const view = buildWaveView();
  drawWaveChart('rawWaveChart', 'rawWaveEmpty', view, [
    { get: (p) => p.ir, color: COLORS.amber },
    { get: (p) => p.red, color: COLORS.pink },
  ]);
  drawWaveChart('acWaveChart', 'acWaveEmpty', view, [
    { get: (p) => p.irAC, color: COLORS.amber },
    { get: (p) => p.redAC, color: COLORS.pink },
  ]);
  setText('waveSamples', `${view.length.toLocaleString()} received in browser buffer`);
}

function drawCharts(): void {
  drawLineChart('tempChart', 'tempEmpty', [{ get: (r) => r.temperature_c, color: COLORS.teal }]);
  drawLineChart('bpmChart', 'bpmEmpty', [{ get: (r) => r.bpm, color: COLORS.violet }]);
  drawLineChart('opticalChart', 'opticalEmpty', [
    { get: (r) => r.finger_detected ? r.ir : null, color: COLORS.amber },
    { get: (r) => r.finger_detected ? r.red : null, color: COLORS.pink },
  ], true);
  drawWaveCharts();
}

// ---- Manual buzzer test ----
let buzzerRequestId: number | null = null;
let buzzerResetTimer: number | null = null;

function setBuzzerUi(text: string, busy: boolean): void {
  setText('buzzerStatus', text);
  (el('buzzerButton') as HTMLButtonElement).disabled = busy;
}

function resetBuzzerUiLater(): void {
  if (buzzerResetTimer != null) clearTimeout(buzzerResetTimer);
  buzzerResetTimer = window.setTimeout(() => {
    buzzerRequestId = null;
    setBuzzerUi('Sends a 0.5 s beep', false);
  }, 4000);
}

function onBuzzerMessage(message: BuzzerMessage): void {
  if (buzzerRequestId == null || message.id !== buzzerRequestId) return;
  if (message.status === 'sent') {
    setBuzzerUi('Sent to device — listen for the beep', true);
    resetBuzzerUiLater();
  } else if (message.status === 'expired') {
    setBuzzerUi('Device did not pick it up (offline?)', false);
    resetBuzzerUiLater();
  }
}

async function requestBuzzer(): Promise<void> {
  setBuzzerUi('Queued, waiting for the device…', true);
  try {
    const res = await fetch('/api/buzzer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ duration_ms: 500 }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json() as { id: number };
    buzzerRequestId = body.id;
  } catch (error) {
    console.warn('Buzzer request failed:', error);
    setBuzzerUi('Could not reach the server', false);
    resetBuzzerUiLater();
  }
}

el('buzzerButton').addEventListener('click', () => { void requestBuzzer(); });

function tick(): void {
  setText('clock', new Date().toLocaleTimeString());
  updateStatus();
}

const observer = new ResizeObserver(() => drawCharts());
for (const id of ['tempChart', 'bpmChart', 'opticalChart', 'rawWaveChart', 'acWaveChart']) observer.observe(canvas(id));
setInterval(tick, 1000);
tick();
connect();
