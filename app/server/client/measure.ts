// The measurement page: spot-check measurements and their history.
import {
  canvas, drawGraticule, el, format, INK, LABEL_FONT, prepareCanvas, setText, type Quality,
} from './shared.js';

type Context = 'rest' | 'after_exercise' | 'woke_up' | 'unwell' | 'other';
type DbStatus = { state: 'connected' | 'connecting' | 'unavailable'; error: string | null };
type MeasurementStatus = {
  phase: 'waiting' | 'settling' | 'measuring' | 'done' | 'failed' | 'cancelled';
  context: Context; note: string; started_at: string; progress: number; seconds_left: number | null;
  coach: string; live: { bpm: number | null; spo2: number | null; quality: Quality }; error: string | null;
};
type Baseline = { n: number; from: string | null; to: string | null; bpm: number | null; spo2: number | null; temperature_c: number | null };
type MeasurementRecord = {
  id?: number; context: Context; note: string; started_at: string; ended_at: string; duration_s: number;
  bpm: number | null; bpm_min: number | null; bpm_max: number | null; bpm_source: 'beat_detection' | 'stm32' | null;
  spo2: number | null; temperature_c: number | null; temperature_stable: boolean;
  respiration_rate: number | null; rmssd_ms: number | null;
  quality: 'good' | 'fair' | 'poor'; quality_good_pct: number; quality_notes: string[];
  baseline?: Baseline;
};
type MeasurementPayload = { db: DbStatus; status: MeasurementStatus | null; result: MeasurementRecord | null; saved: boolean };
type MeasurementMessage = { type: 'measurement'; data: MeasurementPayload };
type MeasurementsChangedMessage = { type: 'measurements_changed' };
type Incoming = { type: 'snapshot'; latest: { received_at: string } | null; measurement?: MeasurementPayload }
  | { type: 'telemetry'; data: { received_at: string } }
  | MeasurementMessage | MeasurementsChangedMessage
  | { type: 'waveform' | 'analysis' };

let measurementState: MeasurementPayload | null = null;
let showMeasureForm = false;
let records: MeasurementRecord[] = [];
let historyContext: Context | 'all' = 'all';
let historyRange = '30';
const pendingDelete = new Set<number>();

// ---------------------------------------------------------------- connection

const STALE_MS = 5000;
let socket: WebSocket | null = null;
let reconnectDelay = 1000;
let lastTelemetryAt: string | null = null;

function updateConnection(): void {
  const open = socket?.readyState === WebSocket.OPEN;
  const age = lastTelemetryAt ? Date.now() - Date.parse(lastTelemetryAt) : Infinity;
  const state = !socket || socket.readyState === WebSocket.CONNECTING ? 'connecting'
    : !open ? 'offline' : !lastTelemetryAt ? 'waiting' : age < STALE_MS ? 'live' : 'stale';
  const text = { connecting: 'Connecting', offline: 'Disconnected', waiting: 'Waiting for data', live: 'Live', stale: 'Sensor data stale' }[state];
  setText('connectionText', text);
  setText('sideStatus', text);
  const cls = `status-dot ${state === 'live' ? 'live' : state === 'stale' ? 'stale' : state === 'offline' ? 'offline' : ''}`;
  el('sidebarDot').className = cls;
  const pillDot = el('connectionPill').querySelector('.status-dot');
  if (pillDot) pillDot.className = cls;
}

function connect(): void {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const active = new WebSocket(`${scheme}//${location.host}/ws`);
  socket = active;
  updateConnection();
  active.addEventListener('open', () => { reconnectDelay = 1000; updateConnection(); });
  active.addEventListener('message', (event) => {
    try {
      const message = JSON.parse(String(event.data)) as Incoming;
      if (message.type === 'snapshot') {
        lastTelemetryAt = message.latest?.received_at ?? null;
        if (message.measurement) setMeasurement(message.measurement);
      } else if (message.type === 'telemetry') {
        lastTelemetryAt = message.data.received_at;
      } else if (message.type === 'measurement') {
        setMeasurement(message.data);
      } else if (message.type === 'measurements_changed') {
        void loadHistory();
      }
      updateConnection();
    } catch (error) {
      console.warn('Ignored malformed WebSocket message:', error);
    }
  });
  active.addEventListener('close', () => {
    if (socket !== active) return;
    updateConnection();
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 1.7, 12000);
  });
  active.addEventListener('error', () => active.close());
}

// --------------------------------------------------------------- measuring

const CONTEXT_LABEL: Record<Context, string> = {
  rest: 'At rest', after_exercise: 'After exercise', woke_up: 'Just woke up', unwell: 'Feeling unwell', other: 'Other',
};
// Used inside sentences: "your usual at rest".
const CONTEXT_PHRASE: Record<Context, string> = {
  rest: 'at rest', after_exercise: 'after exercise', woke_up: 'just after waking', unwell: 'when feeling unwell', other: 'in other situations',
};
const QUALITY_TEXT = { good: 'Clear signal', fair: 'Some movement in the signal', poor: 'Unsteady signal, measure again' };
const LIVE_QUALITY: Record<Quality, string> = { none: 'No finger', poor: 'Unsteady', fair: 'Fair', good: 'Clear' };
const PHASE_TEXT = { waiting: 'Waiting for a finger', settling: 'Settling', measuring: 'Measuring', done: 'Done', failed: 'Stopped', cancelled: 'Cancelled' };

function setMeasurement(payload: MeasurementPayload): void {
  const prevPhase = measurementState?.status?.phase;
  measurementState = payload;
  if (payload.status && payload.status.phase !== prevPhase && ['waiting', 'settling', 'measuring'].includes(payload.status.phase)) {
    showMeasureForm = false;
  }
  renderMeasurement();
  setDbStatus(payload.db);
}

function renderMeasurement(): void {
  const st = measurementState?.status ?? null;
  const result = measurementState?.result ?? null;
  const running = st !== null && ['waiting', 'settling', 'measuring'].includes(st.phase);
  const showResult = !running && !showMeasureForm && result !== null && st?.phase !== 'cancelled' && st?.phase !== 'failed';
  el('measureIdle').hidden = running || showResult;
  el('measureRunning').hidden = !running;
  el('measureResult').hidden = !showResult;

  const db = measurementState?.db;
  const message = st?.phase === 'failed' ? st.coach
    : st?.phase === 'cancelled' && !showMeasureForm ? 'Measurement cancelled'
    : db && db.state !== 'connected' ? 'Results will not be saved: the database is not running. Start it with npm run db:up'
    : '';
  setText('measureMessage', message);

  if (running && st) {
    setText('measurePhase', PHASE_TEXT[st.phase]);
    setText('measureContextLabel', CONTEXT_LABEL[st.context]);
    setText('measureCoach', st.coach);
    const pct = Math.round(st.progress * 100);
    (el('measureBar') as HTMLElement).style.width = `${pct}%`;
    el('measureProgress').setAttribute('aria-valuenow', String(pct));
    setText('measureLiveBpm', st.live.bpm != null ? st.live.bpm.toFixed(0) : '—');
    setText('measureLiveSpo2', st.live.spo2 != null ? `${st.live.spo2.toFixed(0)}%` : '—');
    setText('measureLiveQuality', LIVE_QUALITY[st.live.quality]);
    setText('measureLeft', st.seconds_left != null ? `${st.seconds_left}s left` : st.phase === 'settling' ? 'starting soon' : '');
  }
  if (showResult && result) renderResult(result, measurementState!.saved);
}

/** One sentence comparing a value with the person's own earlier measurements. */
function compareText(value: number | null, usual: number | null, baseline: Baseline | undefined, context: Context,
                     unit: string, digits: number, closeWithin: number): string {
  if (value == null) return '';
  if (!baseline || baseline.n < 3 || usual == null) {
    const have = baseline?.n ?? 0;
    return `Measure ${3 - have} more time${3 - have === 1 ? '' : 's'} ${CONTEXT_PHRASE[context]} to compare with your usual`;
  }
  const diff = value - usual;
  const basis = `median of your last ${baseline.n} ${CONTEXT_PHRASE[context]}`;
  if (Math.abs(diff) < closeWithin) return `Close to your usual (${basis})`;
  return `${Math.abs(diff).toFixed(digits)}${unit} ${diff > 0 ? 'higher' : 'lower'} than your usual (${basis})`;
}

function renderResult(r: MeasurementRecord, saved: boolean): void {
  const when = new Date(r.started_at);
  setText('resultWhen', `${when.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} ${when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${CONTEXT_LABEL[r.context]}${r.note ? ` · ${r.note}` : ''}`);
  setText('resultTitle', 'Your measurement');
  const tag = el('resultQuality');
  tag.className = `quality-tag ${r.quality}`;
  setText('resultQuality', QUALITY_TEXT[r.quality]);
  setText('resultBpm', format(r.bpm, 0));
  setText('resultBpmRange', r.bpm_min != null && r.bpm_max != null
    ? `Range ${r.bpm_min.toFixed(0)}–${r.bpm_max.toFixed(0)} over ${r.duration_s}s${r.bpm_source === 'stm32' ? ' · from STM32' : ''}` : '');
  setText('resultBpmCompare', r.quality === 'poor' ? '' : compareText(r.bpm, r.baseline?.bpm ?? null, r.baseline, r.context, ' BPM', 0, 3));
  setText('resultSpo2', format(r.spo2, 0));
  setText('resultSpo2Compare', r.quality === 'poor' ? '' : compareText(r.spo2, r.baseline?.spo2 ?? null, r.baseline, r.context, '%', 1, 1));
  setText('resultTemp', format(r.temperature_c, 1));
  setText('resultTempNote', r.temperature_c == null ? '' : r.temperature_stable ? 'Reading had settled' : 'Still warming up, may read low');
  setText('resultTempCompare', r.quality === 'poor' || !r.temperature_stable ? ''
    : compareText(r.temperature_c, r.baseline?.temperature_c ?? null, r.baseline, r.context, ' °C', 1, 0.3));
  setText('resultResp', r.respiration_rate != null ? `${r.respiration_rate.toFixed(0)} /min` : '—');
  setText('resultRmssd', r.rmssd_ms != null ? `${r.rmssd_ms.toFixed(0)} ms` : '—');
  const advice = r.quality === 'poor'
    ? `The signal was unsteady${r.quality_notes[0] ? ` (${r.quality_notes[0].toLowerCase()})` : ''}. Rest your hand on the table, keep still and measure again. This result is not used for comparisons`
    : r.quality === 'fair' && r.quality_notes[0] ? `Part of the signal was unsteady (${r.quality_notes[0].toLowerCase()})` : '';
  setText('resultAdvice', advice);
  setText('resultSaved', saved ? `Saved as #${r.id}` : 'Not saved, the database is not running');
}

function bindMeasure(): void {
  el('measureForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = el('measureForm') as HTMLFormElement;
    const context = (form.querySelector('input[name=context]:checked') as HTMLInputElement | null)?.value ?? 'rest';
    const note = (el('measureNote') as HTMLInputElement).value;
    const res = await fetch('/api/measurements/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ context, note }),
    });
    if (res.ok) {
      (el('measureNote') as HTMLInputElement).value = '';
      showMeasureForm = false;
      setMeasurement(await res.json());
    } else {
      setText('measureMessage', (await res.json().catch(() => ({}))).error ?? 'Could not start the measurement');
    }
  });
  el('measureCancel').addEventListener('click', async () => {
    const res = await fetch('/api/measurements/cancel', { method: 'POST' });
    if (res.ok) { showMeasureForm = true; setMeasurement(await res.json()); }
  });
  el('measureAgain').addEventListener('click', () => {
    showMeasureForm = true;
    renderMeasurement();
    el('measure').scrollIntoView({ block: 'nearest' });
  });
}

// ----------------------------------------------------------------- history

function setDbStatus(db: DbStatus): void {
  setText('dbStatus', db.state === 'connected' ? 'Database connected' : db.state === 'connecting' ? 'Database connecting' : 'Database not running');
  el('dbStatus').title = db.error ?? '';
  el('dbDot').className = `status-dot ${db.state === 'connected' ? 'live' : db.state === 'connecting' ? 'stale' : 'offline'}`;
}

async function loadHistory(): Promise<void> {
  try {
    const params = new URLSearchParams({ days: historyRange, context: historyContext });
    const res = await fetch(`/api/measurements?${params}`);
    const body = await res.json();
    if (body.db) setDbStatus(body.db);
    records = res.ok ? body.measurements : [];
  } catch {
    records = [];
  }
  renderHistory();
}

/** The person's usual: median of non-poor measurements in one context. */
function usual(pick: (r: MeasurementRecord) => number | null): { value: number; n: number } | null {
  if (historyContext === 'all') return null;
  const values = records.filter((r) => r.quality !== 'poor').map(pick).filter((v): v is number => v != null);
  if (values.length < 3) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return { value: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2, n: values.length };
}

type DotPoint = { t: number; v: number; poor: boolean; id: number | undefined; label: string };

function drawDots(id: string, emptyId: string, points: DotPoint[], usualLine: number | null, digits: number): void {
  const view = prepareCanvas(id);
  if (!view) return;
  const { ctx, w, h } = view;
  const target = canvas(id);
  el(emptyId).hidden = points.length > 0;
  (target as HTMLCanvasElement & { dots?: { x: number; y: number; p: DotPoint }[] }).dots = [];
  if (points.length === 0) return;
  const left = 48, top = 8, right = 8, bottom = 24;
  const plotW = w - left - right;
  const plotH = h - top - bottom;
  const now = Date.now();
  const span = historyRange === 'all' ? Math.max(now - Math.min(...points.map((p) => p.t)), 86400000) : Number(historyRange) * 86400000;
  const start = now - span;
  const values = points.map((p) => p.v).concat(usualLine != null ? [usualLine] : []);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const pad = Math.max((max - min) * 0.2, digits === 0 ? 3 : 0.3);
  const lo = min - pad;
  const hi = max + pad;
  const x = (t: number) => left + ((t - start) / span) * plotW;
  const y = (v: number) => top + (1 - (v - lo) / (hi - lo)) * plotH;
  drawGraticule(ctx, left, top, plotW, plotH, 6, 3, 0);
  ctx.font = LABEL_FONT;
  ctx.fillStyle = INK.label;
  ctx.textAlign = 'right';
  for (let r = 0; r <= 3; r++) ctx.fillText((hi - (r * (hi - lo)) / 3).toFixed(digits), left - 8, top + (r * plotH) / 3 + 4);
  const fmt = (t: number) => new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' });
  ctx.textAlign = 'left'; ctx.fillText(fmt(start), left, h - 4);
  ctx.textAlign = 'right'; ctx.fillText('Today', w - right, h - 4);
  if (usualLine != null) {
    ctx.strokeStyle = '#a1a1a6';
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(left, Math.round(y(usualLine)) + 0.5); ctx.lineTo(left + plotW, Math.round(y(usualLine)) + 0.5); ctx.stroke();
    ctx.setLineDash([]);
  }
  const hits: { x: number; y: number; p: DotPoint }[] = [];
  for (const p of points) {
    const px = x(p.t);
    const py = y(p.v);
    ctx.beginPath();
    ctx.arc(px, py, 4, 0, 2 * Math.PI);
    if (p.poor) { ctx.strokeStyle = INK.ir; ctx.lineWidth = 1.5; ctx.stroke(); }
    else { ctx.fillStyle = INK.ir; ctx.fill(); }
    hits.push({ x: px, y: py, p });
  }
  (target as HTMLCanvasElement & { dots?: typeof hits }).dots = hits;
}

function renderHistory(): void {
  const toPoints = (pick: (r: MeasurementRecord) => number | null, unit: string, digits: number): DotPoint[] =>
    records.flatMap((r) => {
      const v = pick(r);
      if (v == null) return [];
      const when = new Date(r.started_at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      return [{ t: Date.parse(r.started_at), v, poor: r.quality === 'poor', id: r.id,
                label: `${v.toFixed(digits)}${unit} · ${when} · ${CONTEXT_LABEL[r.context]} · ${QUALITY_TEXT[r.quality]}` }];
    });
  const uBpm = usual((r) => r.bpm);
  const uSpo2 = usual((r) => r.spo2);
  const uTemp = usual((r) => (r.temperature_stable ? r.temperature_c : null));
  const usualLabel = (u: { value: number; n: number } | null, unit: string, digits: number, fallback: string) =>
    u ? `${unit}. Dashed line: your usual ${CONTEXT_PHRASE[historyContext as Context]}, ${u.value.toFixed(digits)} (median of ${u.n})` : fallback;
  setText('usualBpm', usualLabel(uBpm, 'BPM', 0, historyContext === 'all' ? 'BPM. Pick one context to see your usual' : 'BPM'));
  setText('usualSpo2', usualLabel(uSpo2, '%, uncalibrated', 1, '%, uncalibrated'));
  setText('usualTemp', usualLabel(uTemp, '°C, fingertip', 1, '°C, fingertip'));
  drawDots('historyBpm', 'historyBpmEmpty', toPoints((r) => r.bpm, ' BPM', 0), uBpm?.value ?? null, 0);
  drawDots('historySpo2', 'historySpo2Empty', toPoints((r) => r.spo2, '%', 1), uSpo2?.value ?? null, 0);
  drawDots('historyTemp', 'historyTempEmpty', toPoints((r) => r.temperature_c, ' °C', 1), uTemp?.value ?? null, 1);

  const body = el('historyRows');
  if (records.length === 0) {
    const row = document.createElement('tr');
    const td = cell(measurementState?.db.state === 'connected' ? 'No measurements in this range' : 'Database not running', 'table-empty');
    td.colSpan = 9;
    row.append(td);
    body.replaceChildren(row);
    return;
  }
  body.replaceChildren(...records.map((r) => {
    const row = document.createElement('tr');
    row.dataset.id = String(r.id);
    const when = new Date(r.started_at);
    const contextCell = document.createElement('td');
    const select = document.createElement('select');
    select.ariaLabel = 'Context';
    for (const [value, label] of Object.entries(CONTEXT_LABEL)) select.add(new Option(label, value, false, value === r.context));
    select.addEventListener('change', () => void patchRecord(r.id!, { context: select.value }));
    contextCell.append(select);
    const signal = document.createElement('td');
    const tag = document.createElement('span');
    tag.className = `signal ${r.quality}`;
    tag.textContent = { good: 'Clear', fair: 'Some movement', poor: 'Unsteady' }[r.quality];
    signal.append(tag);
    const compare = r.quality === 'poor' ? 'Not compared, unsteady signal'
      : compareText(r.bpm, r.baseline?.bpm ?? null, r.baseline, r.context, ' BPM', 0, 3);
    const actions = document.createElement('td');
    const del = document.createElement('button');
    del.type = 'button';
    del.className = `button${pendingDelete.has(r.id!) ? ' button-danger' : ''}`;
    del.textContent = pendingDelete.has(r.id!) ? 'Confirm delete' : 'Delete';
    del.addEventListener('click', () => void deleteRecord(r.id!));
    actions.append(del);
    row.append(
      cell(`${when.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`, 'when'),
      contextCell,
      cell(r.bpm != null ? `${r.bpm.toFixed(0)} BPM` : '—', 'num'),
      cell(r.spo2 != null ? `${r.spo2.toFixed(0)}%` : '—', 'num'),
      cell(r.temperature_c != null ? `${r.temperature_c.toFixed(1)} °C${r.temperature_stable ? '' : '*'}` : '—', 'num'),
      signal,
      cell(compare, 'vs-usual'),
      cell(r.note, 'note'),
      actions,
    );
    return row;
  }));
}

function cell(text: string, className = ''): HTMLTableCellElement {
  const td = document.createElement('td');
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

async function patchRecord(id: number, patch: { context?: string; note?: string }): Promise<void> {
  await fetch(`/api/measurements/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
  void loadHistory();
}

async function deleteRecord(id: number): Promise<void> {
  // Two clicks: the first arms the button, the second deletes.
  if (!pendingDelete.has(id)) {
    pendingDelete.add(id);
    renderHistory();
    setTimeout(() => { if (pendingDelete.delete(id)) renderHistory(); }, 4000);
    return;
  }
  pendingDelete.delete(id);
  await fetch(`/api/measurements/${id}`, { method: 'DELETE' });
  void loadHistory();
}

function bindHistory(): void {
  const chips = (groupId: string, onPick: (value: string) => void) => {
    const group = el(groupId);
    group.addEventListener('click', (event) => {
      const button = (event.target as HTMLElement).closest('button');
      if (!button) return;
      group.querySelectorAll('button').forEach((b) => b.classList.toggle('is-on', b === button));
      onPick(button.dataset.value ?? 'all');
      void loadHistory();
    });
  };
  chips('historyContext', (v) => { historyContext = v as Context | 'all'; });
  chips('historyRange', (v) => { historyRange = v; });
  // Hover a dot for its details; click it to find the row in the table.
  for (const id of ['historyBpm', 'historySpo2', 'historyTemp']) {
    const c = canvas(id) as HTMLCanvasElement & { dots?: { x: number; y: number; p: DotPoint }[] };
    const nearest = (event: MouseEvent) => {
      const rect = c.getBoundingClientRect();
      const mx = event.clientX - rect.left;
      const my = event.clientY - rect.top;
      let best: { x: number; y: number; p: DotPoint } | null = null;
      for (const d of c.dots ?? []) if (Math.hypot(d.x - mx, d.y - my) < 10 && (!best || Math.hypot(d.x - mx, d.y - my) < Math.hypot(best.x - mx, best.y - my))) best = d;
      return best;
    };
    c.addEventListener('mousemove', (event) => { const d = nearest(event); c.title = d ? d.p.label : ''; c.style.cursor = d ? 'pointer' : ''; });
    c.addEventListener('click', (event) => {
      const d = nearest(event);
      if (!d) return;
      const row = el('historyRows').querySelector<HTMLTableRowElement>(`tr[data-id="${d.p.id}"]`);
      if (!row) return;
      row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      row.classList.add('is-highlighted');
      setTimeout(() => row.classList.remove('is-highlighted'), 1600);
    });
  }
}

const historyObserver = new ResizeObserver(() => renderHistory());
for (const id of ['historyBpm', 'historySpo2', 'historyTemp']) historyObserver.observe(canvas(id));
void document.fonts?.ready.then(() => renderHistory());
setInterval(() => { setText('clock', new Date().toLocaleTimeString()); updateConnection(); }, 1000);
bindMeasure();
bindHistory();
connect();
void loadHistory();
