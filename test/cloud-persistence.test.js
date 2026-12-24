const DEMO_PASSWORD = require('./support/demo-password');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const clone = value => JSON.parse(JSON.stringify(value));
const root = path.resolve(__dirname, '..');

function database() {
  const state = { documents: new Map(), events: [], writer: null, initialized: false,
    lastBatch: null, fail: false, loseResponse: false, batches: [] };
  state.rpc = async (name, body) => {
    if (name === 'agv_open_runtime') {
      state.writer = body.p_writer_id;
      return clone({ initialized: state.initialized, documents: [...state.documents.values()], events: state.events });
    }
    assert.equal(name, 'agv_commit_batch');
    if (state.fail) throw new Error('Simulated network outage');
    if (state.writer !== body.p_writer_id) throw Object.assign(new Error('Writer replaced'), { code: 'PT409' });
    if (state.lastBatch === body.p_batch_id) return { saved: true };
    for (const item of body.p_documents) {
      if (item.deleted) state.documents.delete(item.key);
      else state.documents.set(item.key, clone(item));
    }
    state.events.push(...clone(body.p_events));
    state.lastBatch = body.p_batch_id;
    state.initialized = true;
    state.batches.push(clone(body));
    if (state.loseResponse) { state.loseResponse = false; throw new Error('Response lost after commit'); }
    return { saved: true };
  };
  return state;
}
function cloudModules() {
  delete require.cache[require.resolve('../src/server/cloud-persistence')];
  delete require.cache[require.resolve('../src/server/persistent-fs')];
  return { cloud: require('../src/server/cloud-persistence'), disk: require('../src/server/persistent-fs') };
}
function tempDirectory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-cloud-test-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
const settings = () => ({ NODE_ENV: 'test', AGV_STORAGE: 'supabase', SUPABASE_URL: 'http://127.0.0.1:1',
  SUPABASE_SECRET_KEY: 'sb_secret_test_only', AGV_BOOTSTRAP_ADMIN_USERNAME: 'cloudadmin',
  AGV_BOOTSTRAP_ADMIN_PASSWORD: 'test-cloud-password-123' });

test('cloud configuration rejects incomplete, insecure and public-key setups', async () => {
  const { configuration, validKey, createRpc } = require('../src/server/cloud-persistence');
  assert.equal(configuration({}), null);
  assert.throws(() => configuration({ NODE_ENV: 'production' }), /SUPABASE/);
  assert.throws(() => configuration({ SUPABASE_URL: 'https://example.supabase.co' }), /Thiếu/);
  assert.throws(() => configuration({ ...settings(), NODE_ENV: 'production' }), /HTTPS/);
  assert.throws(() => configuration({ ...settings(), SUPABASE_SECRET_KEY: 'sb_publishable_test' }), /secret key/);
  for (const key of ['../accounts.json', 'accounts/../x.json', 'history//x.json', '/etc/passwd']) assert.equal(validKey(key), false);
  const rpc = await createRpc({ url: 'https://example.supabase.co', key: 'sb_secret_do_not_log' }, async (_url, request) => {
    assert.equal(request.headers.apikey, 'sb_secret_do_not_log');
    assert.equal(request.headers.Authorization, undefined);
    return { ok: false, status: 500, json: async () => ({ message: 'sb_secret_do_not_log' }) };
  });
  await assert.rejects(rpc('agv_open_runtime', {}), error => !error.message.includes('sb_secret_do_not_log'));
});

test('cloud stores restore JSON, fleet, photos and logs, and retry a committed batch without duplicates', async t => {
  const dir = tempDirectory(t), db = database(), env = settings();
  let { cloud, disk } = cloudModules();
  await cloud.initialize({ env, projectRoot: root, cache: path.join(dir, 'first'), rpc: db.rpc });
  assert.deepEqual([...db.documents.keys()].sort(), [
    'accounts/accounts.json', 'agv/agvs.xlsx', 'warehouse/current-map.json', 'warehouse/maps/warehouse-01.json'
  ]);
  const admin = db.documents.get('accounts/accounts.json').payload.accounts[0];
  assert.equal(admin.username, 'cloudadmin');
  assert.equal(admin.password, undefined);
  assert.ok(admin.hash && admin.salt);
  assert.equal(db.events.length, 0);
  const tasks = env.AGV_TASKS_FILE;
  disk.mkdirSync(path.dirname(tasks), { recursive: true });
  disk.writeFileSync(tasks + '.tmp', JSON.stringify([{ task_id: 'CLOUD-1', status: 'Hoàn thành' }]));
  disk.renameSync(tasks + '.tmp', tasks);
  const image = path.join(env.AGV_INCIDENT_PHOTO_DIR, 'test.png');
  disk.mkdirSync(path.dirname(image), { recursive: true });
  const bytes = Buffer.from([137, 80, 78, 71, 1, 2, 3]);
  disk.writeFileSync(image, bytes);
  disk.appendFileSync(env.AGV_ACTIVITY_FILE, JSON.stringify({ id: 'event-1', summary: 'saved' }) + '\n');
  db.loseResponse = true;
  await assert.rejects(cloud.flush(), /Response lost/);
  disk.writeFileSync(tasks, JSON.stringify([{ task_id: 'CLOUD-2' }]));
  disk.appendFileSync(env.AGV_ACTIVITY_FILE, JSON.stringify({ id: 'event-2' }) + '\n');
  await cloud.flush();
  assert.equal(db.events.length, 2);
  assert.deepEqual(db.documents.get('tasks/active/tasks.json').payload, [{ task_id: 'CLOUD-2' }]);
  assert.equal(db.batches.at(-1).p_events.length, 1);
  disk.rmSync(image);
  await cloud.flush();
  assert.equal(db.documents.has('history/incident-images/test.png'), false);
  disk.writeFileSync(image, bytes);
  await cloud.flush();
  const firstCloud = cloud;
  ({ cloud, disk } = cloudModules());
  const nextEnv = settings();
  await cloud.initialize({ env: nextEnv, projectRoot: root, cache: path.join(dir, 'second'), rpc: db.rpc });
  assert.deepEqual(JSON.parse(disk.readFileSync(nextEnv.AGV_TASKS_FILE)), [{ task_id: 'CLOUD-2' }]);
  assert.deepEqual(disk.readFileSync(path.join(nextEnv.AGV_INCIDENT_PHOTO_DIR, 'test.png')), bytes);
  assert.equal(disk.readFileSync(nextEnv.AGV_ACTIVITY_FILE, 'utf8').trim().split('\n').length, 2);
  assert.deepEqual(disk.readFileSync(nextEnv.AGV_FILE), fs.readFileSync(path.join(root, 'data/agv/agvs.xlsx')));
  // The new process fenced off the previous writer.
  firstCloud.mark(tasks);
  await assert.rejects(firstCloud.flush(), { code: 'PT409' });
});

async function freePort() {
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

test('server acknowledges cloud writes, survives restart, and returns 503 on persistence failure', async t => {
  const dir = tempDirectory(t), db = database();
  const backend = http.createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    try {
      assert.equal(req.headers.apikey, 'sb_secret_test_only');
      const result = await db.rpc(req.url.split('/').at(-1), JSON.parse(Buffer.concat(parts)));
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(result));
    } catch (error) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ message: error.message })); }
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => backend.close(resolve)));
  let child;
  async function stopChild() {
    if (child && child.exitCode === null) { child.kill(); await once(child, 'exit'); }
  }
  t.after(stopChild);
  async function startChild() {
    const port = await freePort();
    const base = 'http://127.0.0.1:' + port;
    let errors = '';
    child = spawn(process.execPath, ['src/server/start.js'], { cwd: root,
      env: { ...process.env, ...settings(), PORT: String(port), TEMP: dir, TMP: dir,
        SUPABASE_URL: 'http://127.0.0.1:' + backend.address().port }, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', data => { errors += data.toString(); });
    for (let i = 0; i < 150; i++) {
      if (child.exitCode !== null) throw new Error(errors || 'Server exited');
      try { if ((await fetch(base + '/healthz')).ok) return base; } catch {}
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error('Server did not start: ' + errors);
  }
  let base = await startChild();
  const api = async (route, method, body, token) => {
    const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
  };
  const login = () => api('/api/login', 'POST', { username: 'cloudadmin', password: 'test-cloud-password-123' });
  assert.equal((await api('/api/login', 'POST', { username: 'phuong', password: DEMO_PASSWORD })).status, 401);
  const first = await login();
  assert.equal(first.status, 200);
  const token = first.data.token;
  const member = { fullName: 'Cloud Member', username: 'cloudmember', phone: '1', email: 'cloud@test.invalid', password: 'member-password' };
  assert.equal((await api('/api/register', 'POST', member)).status, 201);
  assert.ok(db.documents.get('accounts/accounts.json').payload.pending.some(row => row.username === member.username));
  assert.equal((await api('/api/members/cloudmember/approve', 'POST', {}, token)).status, 200);
  const count = db.events.length;
  await stopChild();
  base = await startChild();
  assert.equal((await api('/api/session', 'GET', null, token)).status, 401);
  assert.equal((await api('/api/login', 'POST', { username: member.username, password: member.password })).status, 200);
  assert.ok(db.events.length > count);
  db.fail = true;
  const failed = await api('/api/register', 'POST', { ...member, username: 'retrymember', email: 'retry@test.invalid' });
  assert.equal(failed.status, 503);
  assert.equal((await fetch(base + '/healthz')).status, 503);
  assert.equal(db.documents.get('accounts/accounts.json').payload.pending.some(row => row.username === 'retrymember'), false);
  db.fail = false;
  assert.equal((await login()).status, 200);
  assert.equal((await fetch(base + '/healthz')).status, 200);
});
