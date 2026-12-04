import {
  ageText, canvas, drawGraticule, duration, el, format, INK, LABEL_FONT, prepareCanvas, setText, signed, type Quality,
} from './shared.js';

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
  received_at: string;
};
type WavePoint = { index: number; ir: number; red: number };
type WaveformSnapshot = {
  device_id: string | null;
  sample_rate_hz: number;
  last_received_at: string | null;
  points: WavePoint[];
};
type ActiveAlert = { code: string; severity: 'info' | 'warning' | 'critical'; message: string; since: string };
type AnalysisState = {
  computed_at: string;
  wave: {
    quality: { level: Quality; score: number; perfusion_ir: number | null; perfusion_red: number | null; reasons: string[] };
    beats: number[];
    beat_bpm: number | null;
    spectral_bpm: number | null;
    spectrum: { start_hz: number; step_hz: number; power: number[]; peak_hz: number | null } | null;
    respiration_rate: number | null;
    respiration_confidence: number | null;
  } | null;
  stm32_bpm: number | null;
  bpm_difference: number | null;
  hrv: { rmssd_ms: number | null; sdnn_ms: number | null; pnn50_pct: number | null; mean_nn_ms: number | null;
         intervals: number; needed: number; window_s: number; tachogram: { index: number; ibi_ms: number }[] };
  temperature: { state: 'unknown' | 'warming' | 'cooling' | 'stable'; slope_c_per_min: number | null };
  alerts: ActiveAlert[];
};
type SnapshotMessage = { type: 'snapshot'; latest: Telemetry | null; history: Telemetry[];
                         waveform?: WaveformSnapshot; analysis?: AnalysisState | null };
type AnalysisMessage = { type: 'analysis'; data: AnalysisState };
type TelemetryMessage = { type: 'telemetry'; data: Telemetry };
type WaveformMessage = {
  type: 'waveform'; device_id: string; sample_rate_hz: number;
  received_at: string; reset: boolean; points: WavePoint[];
};
type Incoming = SnapshotMessage | TelemetryMessage | WaveformMessage | AnalysisMessage;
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
let history: Telemetry[] = [];
let latest: Telemetry | null = null;
let waveHistory: WavePoint[] = [];
let lastWaveReceivedAt: string | null = null;
let waveRate = 100;
let socket: WebSocket | null = null;
let reconnectDelay = 1000;
let reconnectTimer: number | null = null;
let status: Status = 'connecting';
let analysis: AnalysisState | null = null;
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

function integer(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? '—' : Math.round(value).toLocaleString();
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
  banner.className = `health ${next}`;
  const title: Record<Status, string> = {
    connecting: 'Connecting to the dashboard server',
    waiting: 'Waiting for the first STM32 reading',
    live: 'Receiving readings',
    stale: 'No new sensor measurements',
    offline: 'WebSocket connection lost',
  };
  const description: Record<Status, string> = {
    connecting: 'Opening a WebSocket to the local backend',
    waiting: 'The server is reachable. Start the STM32 and ESP32-S3 to begin streaming',
    live: 'The ESP32-S3 is uploading and this page updates as data arrives',
    stale: 'The latest measurement is too old. Check the STM32, ESP32-S3 or Wi-Fi',
    offline: 'Reconnecting to the backend automatically',
  };
  setText('healthTitle', title[next]);
  setText('healthDescription', description[next]);
  setText('healthAge', latest ? ageText(latest.received_at) : '—');
  setText('lastUpdate', latest ? new Date(latest.received_at).toLocaleTimeString() : 'No data yet');
  setText('deviceId', latest ? `${latest.device_id} · seq ${latest.sequence}` : 'Device —');

  // Never show outdated measurements as if they are live.
  const current = next === 'live' ? latest : null;
  setText('temperature', format(current?.temperature_c));
  setText('bpm', format(current?.bpm));
  setText('spo2', format(current?.spo2_demo));
  setText('ir', integer(current?.ir));
  setText('red', integer(current?.red));
  setText('fingerTag', current ? (current.finger_detected ? 'Finger on sensor' : 'No finger') : 'Unavailable');
  updateWaveStatus();
}

function updateWaveStatus(): void {
  const age = lastWaveReceivedAt ? Date.now() - Date.parse(lastWaveReceivedAt) : Number.POSITIVE_INFINITY;
  const connected = socket?.readyState === WebSocket.OPEN;
  const streaming = connected && age >= -3000 && age < STALE_MS;
  setText('waveStreamStatus', streaming
    ? `Streaming at ${waveRate} Hz`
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
        analysis = message.analysis ?? null;
        renderAnalysis();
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
      } else if (message.type === 'analysis') {
        analysis = message.data;
        renderAnalysis();
        drawAnalysisCharts();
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

  const left = normalizeIndependently ? 0 : 48;
  const top = 4;
  const right = 4;
  const bottom = 24;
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

  drawGraticule(ctx, left, top, plotW, plotH, 4, 3, 0);
  ctx.font = LABEL_FONT;
  ctx.fillStyle = INK.label;
  if (!normalizeIndependently) {
    ctx.textAlign = 'right';
    for (let row = 0; row <= 3; row++) {
      const range = ranges[0];
      const labelValue = range.max - row * (range.max - range.min) / 3;
      ctx.fillText(niceValue(labelValue), left - 8, top + row * plotH / 3 + 4);
    }
  }
  ctx.textAlign = 'left';
  ctx.fillText('−2m', left, h - 4);
  ctx.textAlign = 'center';
  ctx.fillText('−1m', left + plotW / 2, h - 4);
  ctx.textAlign = 'right';
  ctx.fillText('Now', w - right, h - 4);

  for (let s = 0; s < series.length; s++) {
    const entry = series[s];
    const range = ranges[s];
    ctx.strokeStyle = entry.color;
    ctx.lineWidth = 1.5;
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
    // Readout dot on the newest value, like a monitor trace head.
    const lastItem = [...rows].reverse().find((r) => { const v = entry.get(r); return v != null && Number.isFinite(v); });
    if (lastItem && visibleCount > 0) {
      ctx.beginPath(); ctx.arc(x(lastItem), y(entry.get(lastItem)!, range), 3, 0, 2 * Math.PI);
      ctx.fillStyle = entry.color; ctx.fill();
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

function drawWaveChart(id: string, emptyId: string, all: WaveViewPoint[], series: WaveSeries[], markers: number[] = []): void {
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

  const left = 0;
  const top = 4;
  const right = 0;
  const bottom = 24;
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

  // 10 divisions of 0.5 s across, 4 down, minor ticks every 0.1 s.
  drawGraticule(ctx, left, top, plotW, plotH, 10, 4, 5);
  ctx.font = LABEL_FONT;
  ctx.fillStyle = INK.label;
  for (let sec = 5; sec >= 0; sec--) {
    const xx = left + (5 - sec) / 5 * plotW;
    ctx.textAlign = sec === 5 ? 'left' : sec === 0 ? 'right' : 'center';
    ctx.fillText(sec === 0 ? 'Now' : `−${sec}s`, xx, h - 4);
  }

  // Detected beats: a short tick at the top edge, like a monitor's beat marker.
  ctx.strokeStyle = '#a1a1a6';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (const beat of markers) {
    if (beat < firstIndex || beat > endIndex) continue;
    const xx = Math.round(x(beat)) + 0.5;
    ctx.moveTo(xx, top); ctx.lineTo(xx, top + 10);
  }
  ctx.stroke();

  series.forEach((item, seriesIndex) => {
    const range = ranges[seriesIndex];
    if (!range) return;
    ctx.strokeStyle = item.color;
    ctx.lineWidth = item.color === INK.ir ? 1.75 : 1.25;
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
    { get: (p) => p.red, color: INK.red },
    { get: (p) => p.ir, color: INK.ir },
  ]);
  drawWaveChart('acWaveChart', 'acWaveEmpty', view, [
    { get: (p) => p.redAC, color: INK.red },
    { get: (p) => p.irAC, color: INK.ir },
  ], analysis?.wave?.beats ?? []);
  setText('waveSamples', `${view.length.toLocaleString()} samples buffered`);
}

function drawCharts(): void {
  drawLineChart('tempChart', 'tempEmpty', [{ get: (r) => r.temperature_c, color: INK.ir }]);
  drawLineChart('bpmChart', 'bpmEmpty', [{ get: (r) => r.bpm, color: INK.ir }]);
  drawLineChart('opticalChart', 'opticalEmpty', [
    { get: (r) => r.finger_detected ? r.red : null, color: INK.red },
    { get: (r) => r.finger_detected ? r.ir : null, color: INK.ir },
  ], true);
  drawWaveCharts();
  drawAnalysisCharts();
}

function tick(): void {
  setText('clock', new Date().toLocaleTimeString());
  updateStatus();
  renderAlerts();
}

// ------------------------------------------------------------------ analysis

function renderAnalysis(): void {
  const a = analysis;
  const wave = a?.wave ?? null;
  const q = wave?.quality;
  const levelText: Record<Quality, string> = { none: 'No finger', poor: 'Poor', fair: 'Fair', good: 'Good' };
  const levelEl = el('qualityLevel');
  setText('qualityLevel', q ? levelText[q.level] : '—');
  levelEl.className = q && q.level !== 'none' ? `quality-${q.level}` : '';
  setText('qualityScore', q && q.level !== 'none' ? `${q.score}/100` : '');
  setText('qualityReason', q ? (q.reasons[0] ?? 'Clean pulse signal') : 'Waiting for waveform');
  setText('perfusion', q?.perfusion_ir != null ? `PI ${q.perfusion_ir.toFixed(2)}%` : 'PI —');

  setText('beatBpm', wave?.beat_bpm != null ? `${wave.beat_bpm.toFixed(1)} BPM` : '—');
  setText('spectralBpm', wave?.spectral_bpm != null ? `${wave.spectral_bpm.toFixed(1)} BPM` : '—');
  setText('stm32Bpm', a?.stm32_bpm != null ? `${a.stm32_bpm.toFixed(1)} BPM` : '—');
  setText('bpmDiff', a?.bpm_difference != null ? `${signed(a.bpm_difference)} BPM` : '—');

  setText('respRate', wave?.respiration_rate != null ? wave.respiration_rate.toFixed(1) : '—');
  setText('respConfidence', wave?.respiration_confidence != null
    ? `${Math.round(wave.respiration_confidence * 100)}% confidence` : '—');

  const tempText = { unknown: '—', warming: 'Warming', cooling: 'Cooling', stable: 'Stable' };
  setText('tempState', a ? tempText[a.temperature.state] : '—');
  setText('tempSlope', a?.temperature.slope_c_per_min != null ? `${signed(a.temperature.slope_c_per_min, 2)} °C/min` : '—');

  const h = a?.hrv;
  setText('rmssd', format(h?.rmssd_ms));
  setText('sdnn', format(h?.sdnn_ms));
  setText('pnn50', format(h?.pnn50_pct));
  setText('meanNn', h?.mean_nn_ms != null ? Math.round(h.mean_nn_ms).toString() : '—');
  setText('hrvCount', h ? (h.intervals < h.needed ? `${h.intervals} / ${h.needed} intervals` : `${h.intervals} intervals · ${duration(h.window_s)}`) : '—');
  const spectrum = wave?.spectrum;
  setText('spectrumPeak', spectrum?.peak_hz != null ? `${spectrum.peak_hz.toFixed(2)} Hz = ${(spectrum.peak_hz * 60).toFixed(0)} BPM` : '—');

  renderAlerts();
}

function renderAlerts(): void {
  const box = el('alerts');
  const list = analysis?.alerts ?? [];
  box.hidden = list.length === 0;
  const severityText = { critical: 'Critical', warning: 'Warning', info: 'Info' };
  const rows = list.map((alert) => {
    const row = document.createElement('div');
    row.className = `alert ${alert.severity}`;
    const sev = document.createElement('span');
    sev.className = 'alert-severity';
    sev.textContent = severityText[alert.severity];
    const msg = document.createElement('span');
    msg.textContent = alert.message;
    const since = document.createElement('span');
    since.className = 'alert-since';
    since.textContent = `for ${duration((Date.now() - Date.parse(alert.since)) / 1000)}`;
    row.append(sev, msg, since);
    return row;
  });
  box.replaceChildren(...rows);
}

/** Beat-to-beat intervals, one dot per interval. */
function drawTachogram(): void {
  const view = prepareCanvas('tachoChart');
  if (!view) return;
  const { ctx, w, h } = view;
  const points = analysis?.hrv.tachogram ?? [];
  el('tachoEmpty').hidden = points.length >= 2;
  if (points.length < 2) return;
  const left = 48, top = 8, right = 4, bottom = 8;
  const plotW = w - left - right;
  const plotH = h - top - bottom;
  const values = points.map((p) => p.ibi_ms);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const pad = Math.max(20, (max - min) * 0.2);
  const lo = min - pad;
  const hi = max + pad;
  drawGraticule(ctx, left, top, plotW, plotH, 6, 3, 0);
  ctx.font = LABEL_FONT;
  ctx.fillStyle = INK.label;
  ctx.textAlign = 'right';
  for (let r = 0; r <= 3; r++) ctx.fillText(String(Math.round(hi - (r * (hi - lo)) / 3)), left - 8, top + (r * plotH) / 3 + 4);
  const x = (i: number) => left + (i / (points.length - 1)) * plotW;
  const y = (v: number) => top + (1 - (v - lo) / (hi - lo)) * plotH;
  ctx.strokeStyle = INK.ir;
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  points.forEach((p, i) => (i ? ctx.lineTo(x(i), y(p.ibi_ms)) : ctx.moveTo(x(i), y(p.ibi_ms))));
  ctx.stroke();
  ctx.fillStyle = INK.ir;
  points.forEach((p, i) => { ctx.beginPath(); ctx.arc(x(i), y(p.ibi_ms), 2, 0, 2 * Math.PI); ctx.fill(); });
}

function drawSpectrum(): void {
  const view = prepareCanvas('spectrumChart');
  if (!view) return;
  const { ctx, w, h } = view;
  const spectrum = analysis?.wave?.spectrum ?? null;
  el('spectrumEmpty').hidden = spectrum !== null;
  if (!spectrum) return;
  const left = 0, top = 8, right = 0, bottom = 24;
  const plotW = w - left - right;
  const plotH = h - top - bottom;
  const startHz = spectrum.start_hz;
  const endHz = startHz + spectrum.step_hz * (spectrum.power.length - 1);
  const x = (f: number) => left + ((f - startHz) / (endHz - startHz)) * plotW;
  const y = (p: number) => top + (1 - p) * plotH;
  drawGraticule(ctx, left, top, plotW, plotH, 7, 4, 0);
  ctx.font = LABEL_FONT;
  ctx.fillStyle = INK.label;
  for (let f = 1; f <= 4; f++) {
    ctx.textAlign = f === 4 ? 'right' : 'center';
    ctx.fillText(`${f} Hz`, x(f), h - 4);
  }
  ctx.textAlign = 'left';
  ctx.fillText('0.5', x(startHz), h - 4);
  ctx.beginPath();
  spectrum.power.forEach((p, k) => {
    const f = startHz + k * spectrum.step_hz;
    if (k === 0) ctx.moveTo(x(f), y(p)); else ctx.lineTo(x(f), y(p));
  });
  ctx.strokeStyle = INK.ir;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.lineTo(x(endHz), y(0));
  ctx.lineTo(x(startHz), y(0));
  ctx.closePath();
  ctx.fillStyle = 'rgba(66,221,192,0.08)';
  ctx.fill();
  if (spectrum.peak_hz !== null) {
    const px = Math.round(x(spectrum.peak_hz)) + 0.5;
    ctx.strokeStyle = '#a1a1a6';
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(px, top); ctx.lineTo(px, top + plotH); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#ededed';
    ctx.textAlign = px > w - 140 ? 'right' : 'left';
    ctx.fillText(`${(spectrum.peak_hz * 60).toFixed(0)} BPM`, px + (px > w - 140 ? -8 : 8), top + 12);
  }
}

function drawAnalysisCharts(): void {
  drawTachogram();
  drawSpectrum();
}

const observer = new ResizeObserver(() => drawCharts());
for (const id of ['tempChart', 'bpmChart', 'opticalChart', 'rawWaveChart', 'acWaveChart', 'tachoChart', 'spectrumChart']) observer.observe(canvas(id));
void document.fonts?.ready.then(() => drawCharts());
setInterval(tick, 1000);
tick();
connect();
