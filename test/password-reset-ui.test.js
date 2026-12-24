const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/client/scripts/app.js'), 'utf8');
const resetUrl = 'http://127.0.0.1:4173/?screen=reset#token=' + 'a'.repeat(64);
const reply = (status, data) => ({ ok: status >= 200 && status < 300, json: async () => data });
const settle = () => new Promise(resolve => setImmediate(resolve));

async function page(url = resetUrl, responder = () => reply(200, { valid: true })) {
  const nodes = new Map(), stored = new Map(), requests = [], location = new URL(url);
  function node(selector) {
    if (!nodes.has(selector)) {
      const classes = new Set(), handlers = new Map();
      nodes.set(selector, {
        value: '', textContent: '', disabled: false, handlers,
        classList: { add: name => classes.add(name), remove: name => classes.delete(name),
          contains: name => classes.has(name), toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); } },
        addEventListener(type, handler) { const list = handlers.get(type) || []; list.push(handler); handlers.set(type, list); },
        querySelector: child => node(selector + ' ' + child), focus() {},
        reset() { for (const id of selector === '#resetForm' ? ['#resetPassword', '#resetConfirm'] : selector === '#forgotForm' ? ['#forgotEmail'] : []) node(id).value = ''; }
      });
    }
    return nodes.get(selector);
  }
  const history = { state: null,
    replaceState(state, title, href) { this.state = state; location.href = new URL(href, location).href; },
    pushState(state, title, href) { this.replaceState(state, title, href); }
  };
  const context = { document: { querySelector: node, querySelectorAll: () => [] }, location, history,
    window: { scrollTo() {}, addEventListener() {} }, URLSearchParams,
    sessionStorage: { getItem: key => stored.get(key) || null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) },
    setInterval() {},
    fetch: async (endpoint, options = {}) => {
      const request = { endpoint, body: options.body ? JSON.parse(options.body) : undefined };
      requests.push(request); return responder(request);
    }
  };
  vm.runInNewContext(source, context);
  await settle();
  async function fire(selector, type) {
    for (const handler of node(selector).handlers.get(type) || []) await handler({ preventDefault() {}, currentTarget: node(selector) });
  }
  return { node, location, history, stored, requests, fire };
}

test('reset page preserves its link on refresh and checks it again', async () => {
  const first = await page();
  assert.equal(first.location.href, resetUrl);
  assert.equal(first.node('#resetForm button[type="submit"]').disabled, false);
  const refreshed = await page(first.location.href);
  assert.equal(refreshed.requests[0].body.token, 'a'.repeat(64));
  assert.equal(refreshed.node('#resetForm button[type="submit"]').disabled, false);
});

test('invalid or missing links disable reset and offer a fresh request', async () => {
  for (const url of [resetUrl, 'http://127.0.0.1:4173/?screen=reset']) {
    const p = await page(url, () => reply(400, { error: 'Liên kết đã hết hạn.' }));
    assert.equal(p.node('#resetForm button[type="submit"]').disabled, true);
    assert.match(p.node('#resetMessage').textContent, /hết hạn|không hợp lệ/);
    await p.fire('#requestNewReset', 'click');
    assert.equal(p.location.search, '?screen=forgot');
    assert.equal(p.location.hash, '');
    assert.equal(p.node('#forgotPage').classList.contains('hidden'), false);
  }
});

test('reset validates confirmation, prevents duplicate sends and returns to login with old session removed', async () => {
  let finish;
  const p = await page(resetUrl, request => request.endpoint.endsWith('/check') ? reply(200, { valid: true }) :
    new Promise(resolve => { finish = resolve; }));
  p.node('#resetPassword').value = 'short';
  await p.fire('#resetForm', 'submit');
  assert.match(p.node('#resetMessage').textContent, /ít nhất 8/);
  p.node('#resetPassword').value = 'new-password';
  p.node('#resetConfirm').value = 'different-password';
  await p.fire('#resetForm', 'submit');
  assert.match(p.node('#resetMessage').textContent, /chưa khớp/);
  assert.equal(p.requests.length, 1);
  p.stored.set('agvSessionToken', 'old-session'); p.stored.set('agvSessionUser', 'old-user');
  p.node('#resetConfirm').value = 'new-password';
  const submitting = p.fire('#resetForm', 'submit');
  await p.fire('#resetForm', 'submit');
  assert.equal(p.requests.length, 2);
  assert.equal(p.requests[1].body.password, 'new-password');
  assert.equal(p.requests[1].body.confirmPassword, 'new-password');
  finish(reply(200, { message: 'Mật khẩu đã được cập nhật.' }));
  await submitting;
  assert.equal(p.stored.size, 0);
  assert.equal(p.location.search, '?screen=login');
  assert.equal(p.location.hash, '');
  assert.equal(p.node('#resetPassword').value, '');
  assert.equal(p.node('#loginError').classList.contains('success'), true);
});

test('connection failure keeps the form available for retry', async () => {
  const p = await page(resetUrl, request => {
    if (request.endpoint.endsWith('/check')) return reply(200, { valid: true });
    throw Error('Failed to fetch');
  });
  p.node('#resetPassword').value = p.node('#resetConfirm').value = 'new-password';
  await p.fire('#resetForm', 'submit');
  assert.match(p.node('#resetMessage').textContent, /Không kết nối/);
  assert.equal(p.node('#resetForm button[type="submit"]').disabled, false);
  assert.equal(p.node('#resetPassword').value, 'new-password');
  assert.equal(p.location.href, resetUrl);
});

test('forgot form prevents duplicate requests and displays local delivery feedback', async () => {
  let finish;
  const p = await page('http://127.0.0.1:4173/?screen=forgot', () => new Promise(resolve => { finish = resolve; }));
  p.node('#forgotEmail').value = ' member@test.invalid ';
  const sending = p.fire('#forgotForm', 'submit');
  await p.fire('#forgotForm', 'submit');
  assert.equal(p.requests.length, 1);
  assert.equal(p.requests[0].body.email, 'member@test.invalid');
  finish(reply(200, { message: 'Liên kết được lưu trong hộp thư thử nghiệm trên máy.' }));
  await sending;
  assert.match(p.node('#forgotMessage').textContent, /hộp thư thử nghiệm/);
  assert.equal(p.node('#forgotEmail').value, '');
  assert.equal(p.node('#forgotForm [type="submit"]').disabled, false);
});
