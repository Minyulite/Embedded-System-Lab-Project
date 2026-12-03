import WebSocket from 'ws';

// Stage 5 hardware-independent test of HTTP waveform -> WS broadcast -> GET API.
// Pause the STM32/ESP32 uploads before running: this injects artificial samples.
const base = process.env.TEST_URL ?? 'http://127.0.0.1:8080';
const wsUrl = base.replace(/^http/, 'ws') + '/ws';
const timeout = setTimeout(() => { console.error('TIMEOUT'); process.exit(1); }, 8000);
const client = new WebSocket(wsUrl);
try {
  await new Promise((resolve, reject) => {
    client.once('open', resolve);
    client.once('error', reject);
  });
  const last = await (await fetch(base + '/api/waveform?limit=1')).json();
  const first = (last.points.at(-1)?.index ?? -1) + 1;
  const samples = Array.from({ length: 60 }, (_, i) => {
    const t = i / 100;
    return [Math.round(15400 + 180 * Math.sin(2 * Math.PI * 1.2 * t)),
            Math.round(25300 + 290 * Math.sin(2 * Math.PI * 1.2 * t + 0.17))];
  });
  const delivered = new Promise((resolve, reject) => {
    client.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'waveform' && msg.points[0]?.index === first) resolve(msg);
      } catch (error) { reject(error); }
    });
  });
  const response = await fetch(base + '/api/waveform', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id: 'stm32-01', first_sample_index: first,
                          sample_rate_hz: 100, samples }),
  });
  if (!response.ok) throw new Error(`POST returned ${response.status}`);
  const received = await delivered;
  const latest = await (await fetch(base + '/api/waveform?limit=60')).json();
  if (received.points.length !== 60 || latest.points.length !== 60 ||
      latest.points.at(-1).index !== first + 59) {
    throw new Error('The posted waveform was not retained/broadcast correctly');
  }
  const duplicate = await fetch(base + '/api/waveform', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id: 'stm32-01', first_sample_index: first,
                          sample_rate_hz: 100, samples }),
  });
  const duplicateResult = await duplicate.json();
  if (!duplicate.ok || duplicateResult.count !== 0) throw new Error('Duplicate elimination failed');
  const invalid = await fetch(base + '/api/waveform', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id: 'stm32-01', first_sample_index: first+60,
                          sample_rate_hz: 100, samples: [[-1, 99999]] }),
  });
  if (invalid.status !== 400) throw new Error(`Invalid samples were accepted (${invalid.status})`);
  console.log(`PASS: 60 synthetic 100 Hz IR/RED pairs, starting index=${first}`);
  console.log('PASS: HTTP POST -> WebSocket -> in-memory history');
  console.log('PASS: duplicate POST ignored and invalid data rejected');
} catch (error) {
  console.error('Stage 5 waveform test failed:', error);
  process.exitCode = 1;
} finally {
  clearTimeout(timeout);
  client.close();
}
