const test = require('node:test');
const assert = require('node:assert/strict');
const resetMail = require('../src/server/reset-mail');

function configure(t) {
  const values = { AGV_PUBLIC_URL: 'http://127.0.0.1:4173', AGV_RESET_MAIL_MODE: 'resend',
    AGV_RESEND_API_KEY: 're_test_dummy_not_a_real_key', AGV_MAIL_FROM: 'AGV Fleet <onboarding@resend.dev>' };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

test('Resend mail sends the one-time local link to the requested email using server credentials', async t => {
  configure(t);
  let sent;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.resend.com/emails');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer re_test_dummy_not_a_real_key');
    assert.ok(options.signal instanceof AbortSignal);
    sent = JSON.parse(options.body);
    return { ok: true, status: 200 };
  });
  const token = 'a'.repeat(64);
  await resetMail.sendResetEmail('member@test.invalid', token);
  assert.deepEqual(sent.to, ['member@test.invalid']);
  assert.equal(sent.from, 'AGV Fleet <onboarding@resend.dev>');
  assert.match(sent.text, /15 phút/);
  assert.match(sent.text, /một lần/);
  assert.ok(sent.text.includes(`http://127.0.0.1:4173/?screen=reset#token=${token}`));
  assert.equal(JSON.stringify(sent).includes(process.env.AGV_RESEND_API_KEY), false);
});

test('provider rejections are reported as failures without including the API key', async t => {
  configure(t);
  let status;
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status }));
  for (status of [401, 403, 429, 503]) {
    await assert.rejects(resetMail.sendResetEmail('member@test.invalid', 'a'.repeat(64)), error => {
      assert.ok(error.message.includes(String(status)));
      assert.equal(error.message.includes(process.env.AGV_RESEND_API_KEY), false);
      return true;
    });
  }
});

test('real delivery requires credentials while the outbox remains limited to local URLs', t => {
  configure(t);
  delete process.env.AGV_RESEND_API_KEY;
  assert.throws(() => resetMail.configuration(), /AGV_RESEND_API_KEY/);
  process.env.AGV_RESET_MAIL_MODE = 'outbox';
  assert.equal(resetMail.configuration().mode, 'outbox');
  process.env.AGV_PUBLIC_URL = 'https://example.com';
  assert.throws(() => resetMail.configuration(), /localhost/);
});
