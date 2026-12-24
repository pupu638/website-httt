const test = require('node:test');
const assert = require('node:assert/strict');
const { bootstrapAdmin } = require('../src/server/bootstrap-admin');

test('production cannot fall back to the shared demo admin password', () => {
  assert.throws(() => bootstrapAdmin({ NODE_ENV: 'production' }), /AGV_BOOTSTRAP_ADMIN/);
  assert.throws(() => bootstrapAdmin({ NODE_ENV: 'production',
    AGV_BOOTSTRAP_ADMIN_USERNAME: 'admin', AGV_BOOTSTRAP_ADMIN_PASSWORD: 'short' }), /AGV_BOOTSTRAP_ADMIN/);
});

test('configured credentials bootstrap production, and local demo still works', () => {
  assert.deepEqual(bootstrapAdmin({ NODE_ENV: 'production', AGV_BOOTSTRAP_ADMIN_USERNAME: ' admin ',
    AGV_BOOTSTRAP_ADMIN_PASSWORD: 'example-long-password' }), {
    fullName: 'Administrator', username: 'admin', password: 'example-long-password'
  });
  assert.equal(bootstrapAdmin({}).username, 'phuong');
  assert.notEqual(bootstrapAdmin({}).password, bootstrapAdmin({}).password);
  assert.equal(bootstrapAdmin({ AGV_DEMO_ADMIN_PASSWORD: 'chosen' }).password, 'chosen');
  assert.throws(() => bootstrapAdmin({ AGV_BOOTSTRAP_ADMIN_USERNAME: 'admin' }), /AGV_BOOTSTRAP_ADMIN/);
});
