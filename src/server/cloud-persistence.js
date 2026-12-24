const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { bootstrapAdmin } = require('./bootstrap-admin');

const STREAMS = new Set(['history/activity.jsonl', 'history/simulation-history.jsonl']);
let active = null;
let operations = Promise.resolve();
const timers = new Set();

function validKey(key) {
  return typeof key === 'string' && key.length <= 240
    && /^(accounts|agv|warehouse|tasks|history)\/[A-Za-z0-9._/-]+$/.test(key)
    && !/(^|\/)\.{1,2}(\/|$)|\/\/|\/$/.test(key);
}
function keyOf(filename) {
  if (!active || typeof filename !== 'string') return null;
  const key = path.relative(active.cache, path.resolve(filename)).split(path.sep).join('/');
  return validKey(key) ? key : null;
}
function trackedDocument(key) {
  return validKey(key) && /\.(json|transaction|xlsx|png|jpg|webp)$/.test(key);
}
function mark(filename) {
  const key = keyOf(filename);
  if (!trackedDocument(key)) return;
  let item = { key, deleted: true };
  if (fs.existsSync(filename)) {
    const bytes = fs.readFileSync(filename);
    const json = /\.(json|transaction)$/.test(key);
    item = { key, kind: json ? 'json' : 'binary', payload: json ? JSON.parse(bytes.toString('utf8')) : bytes.toString('base64') };
  }
  active.dirty.set(key, item);
}
function append(filename, content, options) {
  const key = keyOf(filename);
  if (!STREAMS.has(key)) return;
  const encoding = typeof options === 'string' ? options : options?.encoding || 'utf8';
  const text = Buffer.isBuffer(content) ? content.toString(encoding) : String(content);
  for (const line of text.split(/\r?\n/).filter(line => line.trim())) {
    active.events.push({ id: crypto.randomUUID(), stream: key, entry: JSON.parse(line) });
  }
}

function configuration(env) {
  const enabled = env.AGV_STORAGE === 'supabase' || Boolean(env.SUPABASE_URL || env.SUPABASE_SECRET_KEY);
  if (!enabled) {
    if (env.NODE_ENV === 'production') throw new Error('Production cần SUPABASE_URL và SUPABASE_SECRET_KEY.');
    return null;
  }
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Thiếu SUPABASE_URL hoặc SUPABASE_SECRET_KEY.');
  const url = new URL(env.SUPABASE_URL);
  if (url.protocol !== 'https:' && !(env.NODE_ENV === 'test' && ['localhost', '127.0.0.1'].includes(url.hostname))) {
    throw new Error('SUPABASE_URL phải dùng HTTPS.');
  }
  if (!env.SUPABASE_SECRET_KEY.startsWith('sb_secret_')) throw new Error('Dùng Supabase secret key (sb_secret_...), chỉ cấu hình ở backend.');
  return { url: url.origin, key: env.SUPABASE_SECRET_KEY };
}
async function createRpc(config, fetchImpl = fetch) {
  return async (name, body) => {
    let response;
    try {
      response = await fetchImpl(config.url + '/rest/v1/rpc/' + name, {
        method: 'POST', headers: { apikey: config.key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(15000)
      });
    } catch { throw new Error('Không kết nối được Supabase; dữ liệu chưa được xác nhận lưu.'); }
    let result;
    try { result = await response.json(); } catch { throw new Error('Supabase trả dữ liệu không hợp lệ.'); }
    if (!response.ok) {
      const error = new Error(result?.code === 'PT409'
        ? 'Server này đã được thay thế bởi phiên deploy mới.' : 'Không lưu được dữ liệu Supabase (' + response.status + ').');
      error.code = result?.code;
      throw error;
    }
    return result;
  };
}
function writeHydrated(cache, item) {
  if (!trackedDocument(item.key) || !['json', 'binary'].includes(item.kind)) throw new Error('Supabase chứa đường dẫn dữ liệu không hợp lệ.');
  const filename = path.join(cache, ...item.key.split('/'));
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, item.kind === 'json' ? JSON.stringify(item.payload, null, 2) : Buffer.from(item.payload, 'base64'));
}
async function initialize({ env = process.env, projectRoot = path.resolve(__dirname, '../..'), rpc, cache } = {}) {
  const config = configuration(env);
  if (!config) return false;
  if (active) throw new Error('Cloud persistence is already initialized.');
  const writer = crypto.randomUUID();
  const call = rpc || await createRpc(config);
  const snapshot = await call('agv_open_runtime', { p_writer_id: writer });
  if (!snapshot || !Array.isArray(snapshot.documents) || !Array.isArray(snapshot.events)) throw new Error('Snapshot Supabase không hợp lệ.');
  const directory = cache || fs.mkdtempSync(path.join(os.tmpdir(), 'agv-cloud-'));
  fs.mkdirSync(directory, { recursive: true });
  for (const item of snapshot.documents) writeHydrated(directory, item);
  const logs = new Map([...STREAMS].map(key => [key, []]));
  for (const event of snapshot.events) {
    if (!logs.has(event.stream) || !event.entry || typeof event.entry !== 'object') throw new Error('Nhật ký Supabase không hợp lệ.');
    logs.get(event.stream).push(JSON.stringify(event.entry));
  }
  for (const [key, entries] of logs) {
    const filename = path.join(directory, ...key.split('/'));
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, entries.length ? entries.join('\n') + '\n' : '');
  }
  active = { cache: directory, writer, rpc: call, dirty: new Map(), events: [], pending: null, flushing: null, error: null };
  const file = key => path.join(directory, ...key.split('/'));
  const vars = {
    AGV_ACCOUNTS_FILE: 'accounts/accounts.json', AGV_FILE: 'agv/agvs.xlsx', AGV_TASKS_FILE: 'tasks/active/tasks.json',
    AGV_ACTIVITY_FILE: 'history/activity.jsonl', AGV_SIMULATION_HISTORY_FILE: 'history/simulation-history.jsonl',
    AGV_INCIDENT_FILE: 'history/incidents.json', AGV_INCIDENT_TX_FILE: 'history/incidents.json.transaction',
    AGV_ALERTS_FILE: 'history/alerts.json', AGV_DISPATCH_FILE: 'agv/simulation/dispatches.json',
    AGV_WAREHOUSE_DIR: 'warehouse', AGV_INCIDENT_PHOTO_DIR: 'history/incident-images'
  };
  for (const [name, key] of Object.entries(vars)) env[name] = file(key);
  if (!snapshot.initialized) {
    // Seed only map/fleet configuration, never local accounts, logs or tasks.
    const seeds = ['agv/agvs.xlsx', 'warehouse/current-map.json'];
    for (const name of fs.readdirSync(path.join(projectRoot, 'data/warehouse/maps'))) {
      if (name.endsWith('.json')) seeds.push('warehouse/maps/' + name);
    }
    for (const key of seeds) {
      fs.mkdirSync(path.dirname(file(key)), { recursive: true });
      fs.copyFileSync(path.join(projectRoot, 'data', key), file(key));
      mark(file(key));
    }
    const { fullName, username, password } = bootstrapAdmin({ ...env, NODE_ENV: 'production' });
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    fs.mkdirSync(path.dirname(file('accounts/accounts.json')), { recursive: true });
    fs.writeFileSync(file('accounts/accounts.json'), JSON.stringify({ accounts: [{ fullName, username, role: 'admin', salt, hash }], pending: [] }));
    mark(file('accounts/accounts.json'));
  }
  for (const required of ['accounts/accounts.json', 'agv/agvs.xlsx', 'warehouse/current-map.json']) {
    if (!fs.existsSync(file(required))) throw new Error('Supabase thiếu dữ liệu bắt buộc: ' + required);
  }
  await flush();
  return true;
}

async function flush() {
  if (!active) return;
  const state = active;
  if (state.flushing) return state.flushing;
  state.flushing = (async () => {
    try {
      while (state.pending || state.dirty.size || state.events.length) {
        if (!state.pending) state.pending = {
          id: crypto.randomUUID(), documents: [...state.dirty.values()], events: state.events.slice()
        };
        const batch = state.pending;
        const result = await state.rpc('agv_commit_batch', {
          p_writer_id: state.writer, p_batch_id: batch.id, p_documents: batch.documents, p_events: batch.events
        });
        if (result?.saved !== true) throw new Error('Supabase chưa xác nhận lưu dữ liệu.');
        for (const item of batch.documents) if (state.dirty.get(item.key) === item) state.dirty.delete(item.key);
        state.events.splice(0, batch.events.length);
        state.pending = null;
      }
      state.error = null;
    } catch (error) { state.error = error; throw error; }
  })();
  try { await state.flushing; } finally { state.flushing = null; }
}
function serialized(operation) {
  const next = operations.then(async () => { await flush(); const result = await operation(); await flush(); return result; });
  operations = next.catch(() => {});
  return next;
}
function unavailable(res) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '5' });
  res.end(JSON.stringify({ error: 'Chưa thể xác nhận lưu dữ liệu. Vui lòng thử lại sau.' }));
}
function wrapHandler(handler) {
  return (req, res) => {
    if (!active || !req.url.startsWith('/api/')) return handler(req, res);
    return serialized(() => handler(req, res)).catch(error => { console.error('Supabase:', error.message); unavailable(res); });
  };
}
function schedule(operation, ms) {
  let running = false;
  const timer = setInterval(() => {
    if (!active) { operation(); return; }
    if (running) return;
    running = true;
    serialized(operation).catch(error => console.error('Supabase:', error.message)).finally(() => { running = false; });
  }, ms);
  timers.add(timer);
  return timer;
}
async function stop() {
  for (const timer of timers) clearInterval(timer);
  timers.clear();
  await operations;
  await flush();
}
function status() { return { storage: active ? 'supabase' : 'local', ready: !active?.error }; }

module.exports = { initialize, flush, mark, append, wrapHandler, schedule, stop, status, unavailable,
  configuration, validKey, createRpc, get enabled() { return Boolean(active); } };
