import WebSocket from 'ws';

const base = process.env.TEST_URL ?? 'http://127.0.0.1:8080';
const wsUrl = base.replace(/^http/, 'ws') + '/ws';
const reading = {
  device_id: 'smoke-test', sequence: 101, stm32_ms: 104000,
  temperature_c: 29.875, ir: 15120, red: 22140,
  bpm: 74.1, spo2_demo: null, finger_detected: true,
  signal_status: 'ok', ratio_r: 0.52, perfusion_index: 1.25,
};

const controller = new AbortController();
const timeout = setTimeout(() => controller.abort(), 7000);
let client;
try {
  const received = new Promise((resolve, reject) => {
    client = new WebSocket(wsUrl);
    client.on('error', reject);
    client.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'telemetry' && msg.data.sequence === reading.sequence && msg.data.device_id === reading.device_id) resolve(msg);
    });
  });
  await new Promise((resolve, reject) => {
    client.once('open', resolve);
    client.once('error', reject);
  });
  const res = await fetch(base + '/api/telemetry', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(reading), signal: controller.signal,
  });
  if (!res.ok) throw new Error(`POST returned ${res.status}`);
  const message = await Promise.race([received, new Promise((_, reject) => setTimeout(() => reject(new Error('WebSocket notification timeout')), 5000))]);
  const latest = await (await fetch(base + '/api/latest')).json();
  const history = await (await fetch(base + '/api/history?limit=10')).json();
  if (latest.sequence !== reading.sequence || history.readings.length < 1 || message.data.temperature_c !== reading.temperature_c ||
      message.data.signal_status !== reading.signal_status || message.data.ratio_r !== reading.ratio_r) {
    throw new Error('Telemetry data mismatch');
  }
  // A version-1 uploader (no signal fields) must still be accepted.
  const { signal_status, ratio_r, perfusion_index, ...v1 } = reading;
  const v1Res = await fetch(base + '/api/telemetry', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...v1, sequence: 102 }),
  });
  if (!v1Res.ok) throw new Error(`version-1 POST returned ${v1Res.status}`);
  // An unknown status string must be rejected.
  const badRes = await fetch(base + '/api/telemetry', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...reading, sequence: 103, signal_status: 'bogus' }),
  });
  if (badRes.status !== 400) throw new Error(`invalid status POST returned ${badRes.status}, expected 400`);

  // Buzzer test: queued command is delivered once, in the next telemetry reply.
  const post = (path, body) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const queued = await post('/api/buzzer', { duration_ms: 500 });
  if (queued.status !== 202) throw new Error(`buzzer POST returned ${queued.status}`);
  const first = await (await post('/api/telemetry', { ...reading, sequence: 104 })).json();
  if (first.command?.type !== 'buzzer' || first.command.duration_ms !== 500) {
    throw new Error(`buzzer command not delivered: ${JSON.stringify(first)}`);
  }
  const second = await (await post('/api/telemetry', { ...reading, sequence: 105 })).json();
  if (second.command !== null) throw new Error('buzzer command delivered twice');
  const tooLong = await post('/api/buzzer', { duration_ms: 60000 });
  if (tooLong.status !== 400) throw new Error(`oversized buzzer POST returned ${tooLong.status}`);
  console.log('PASS: buzzer command queued -> delivered once in telemetry reply');
  console.log('PASS: HTTP POST -> TypeScript backend -> WebSocket -> browser payload');
  console.log('Latest:', latest);
} catch (error) {
  console.error('Smoke test failed:', error);
  process.exitCode = 1;
} finally {
  clearTimeout(timeout);
  client?.close();
}
