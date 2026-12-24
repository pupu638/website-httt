const DEMO_PASSWORD = require('./support/demo-password');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

test('a proximity alert is visible, acknowledgeable, and separate from incidents', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-alert-api-'));
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['src/server/server.js'], {
    cwd: path.resolve(__dirname, '..'), stdio: 'ignore', env: { ...process.env, PORT: String(port),
      AGV_ACCOUNTS_FILE: path.join(dir, 'accounts.json'), AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl'),
      AGV_INCIDENT_FILE: path.join(dir, 'incidents.json'), AGV_ALERTS_FILE: path.join(dir, 'alerts.json') }
  });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await fetch(base)).ok) break; } catch {}
    if (child.exitCode !== null || attempt === 99) throw Error('Server did not start');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const api = async (url, token, method = 'GET', body) => {
    const response = await fetch(base + url, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
  };
  assert.equal((await api('/api/alerts')).status, 401);
  const admin = (await api('/api/login', null, 'POST', { username: 'phuong', password: DEMO_PASSWORD })).data.token;
  const before = (await api('/api/incidents', admin)).data.incidents.length;
  const message = { agv_id: 'AGV-01', epoch: 1000000, seq: 1000000, timestamp: new Date().toISOString(),
    x_m: 20, y_m: 55, heading_deg: 0, speed_mps: 0, battery_soc_pct: 80,
    operating_state: 'idle' };
  const ingested = await api('/api/agv/telemetry', admin, 'POST', message);
  assert.equal(ingested.status, 202, JSON.stringify(ingested.data));
  const realtime = await api('/api/agv/realtime', admin);
  assert.equal(realtime.status, 200);
  const alert = realtime.data.alerts.find(item => item.type === 'rack_proximity' && item.agv_ids[0] === 'AGV-01');
  assert.ok(alert, JSON.stringify({ feed: realtime.data.feed, agv: realtime.data.agvs.find(item => item.agv_id === 'AGV-01'), alerts: realtime.data.alerts }));
  assert.equal(alert.severity, 'critical');
  assert.equal((await api('/api/alerts', admin)).data.active.some(item => item.id === alert.id), true);
  const acknowledged = await api(`/api/alerts/${alert.id}/ack`, admin, 'POST');
  assert.equal(acknowledged.status, 200);
  assert.equal(acknowledged.data.alert.acknowledged_by, 'phuong');
  assert.equal(acknowledged.data.alert.status, 'active');
  const invalid = await api('/api/agv/telemetry', admin, 'POST',
    { ...message, seq: message.seq + 1, timestamp: new Date(Date.now() + 2000).toISOString(), x_m: 300 });
  assert.equal(invalid.status, 202);
  const next = await api('/api/agv/realtime', admin);
  assert.ok(next.data.alerts.some(item => item.type === 'position_anomaly' && item.agv_ids[0] === 'AGV-01'));
  assert.equal(next.data.alerts.some(item => item.id === alert.id), false,
    'unverified coordinates must not keep a collision risk active');
  const vehicle = (await api('/api/agvs', admin)).data.agvs.find(item => item.agv_id === 'AGV-01');
  const returning = await api('/api/agv/telemetry', admin, 'POST',
    { ...message, seq: message.seq + 2, timestamp: new Date(Date.now() + 4000).toISOString(),
      x_m: vehicle.initial_x_m, y_m: vehicle.initial_y_m,
      heading_deg: vehicle.initial_heading_deg, current_node_id: vehicle.initial_node_id,
      battery_soc_pct: 5, operating_state: 'working', task_phase: 'to_charger', task_id: null });
  assert.equal(returning.status, 202);
  assert.ok((await api('/api/agv/realtime', admin)).data.alerts.some(item =>
    item.type === 'battery_reserve' && item.agv_ids[0] === 'AGV-01'));
  assert.equal((await api('/api/incidents', admin)).data.incidents.length, before);
  assert.ok(fs.existsSync(path.join(dir, 'alerts.json')));
});
