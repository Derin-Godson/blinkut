import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAdmission } from './admission.js';
import { createGateway } from './gateway.js';
import { createCheckoutServer } from './checkout-server.js';
import { signPayment } from './payment-mock.js';
import { createInventoryServer } from './server.js';

async function listen(server, servers) {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

test('public API enforces ownership, preserves webhook signatures and reports checkout errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'blinkut-gateway-'));
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.reverse().map(server => new Promise(resolve => server.close(resolve))));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const inventoryToken = 'integration-inventory';
  const checkoutToken = 'integration-checkout';
  const webhookSecret = 'integration-webhook';
  const inventory = await listen(createInventoryServer({ path: join(dir, 'inventory.sqlite'),
    token: inventoryToken }), servers);
  const checkout = await listen(createCheckoutServer({
    path: join(dir, 'checkout.sqlite'), token: checkoutToken, inventoryUrl: inventory,
    inventoryToken, webhookSecret, outcome: 'timeout', pollMs: 10
  }), servers);
  const catalog = await listen(createServer((req, res) => res.end('{"products":[]}')), servers);
  const gateway = await listen(createGateway({
    path: join(dir, 'users.sqlite'), inventory, checkout, catalog, inventoryToken, checkoutToken,
    evalEnabled: true
  }), servers);

  async function request(path, { token, data, raw, headers = {} } = {}) {
    const response = await fetch(gateway + path, {
      method: data || raw ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...headers },
      body: raw ?? (data ? JSON.stringify(data) : undefined)
    });
    return { status: response.status, data: await response.json(), trace: response.headers.get('x-request-id') };
  }

  const setup = await request('/api/eval/setup', {
    data: { store_id: 'test', product_id: 'p', stock: 1, users: 2 }
  });
  assert.equal(setup.status, 200);
  const [one, two] = setup.data.users.map(user => user.token);
  const cart = { store_id: 'test', product_id: 'p', qty: 1 };
  assert.equal((await request('/api/cart/reserve', { data: cart })).status, 401);
  const hold = await request('/api/cart/reserve', { token: one, data: cart });
  assert.equal(hold.status, 201);
  assert.ok(hold.trace);
  const input = { data: hold.data, headers: { 'idempotency-key': 'same-key' } };
  assert.equal((await request('/api/checkout', { ...input, token: two })).status, 409);
  const order = await request('/api/checkout', { ...input, token: one });
  assert.equal(order.status, 201);
  const orderUrl = '/api/orders/' + order.data.id;
  assert.equal((await request(orderUrl, { token: two })).status, 404);
  const raw = '{ "order_id": "' + order.data.id + '", "status": "succeeded" }\n';
  const signature = signPayment(webhookSecret, raw);
  assert.equal((await request('/api/payments/webhook', {
    raw, headers: { 'x-signature': signature }
  })).status, 200);

  const until = Date.now() + 2500;
  let confirmed;
  do {
    confirmed = await request(orderUrl, { token: one });
    if (confirmed.data.status === 'CONFIRMED') break;
    await delay(20);
  } while (Date.now() < until);
  assert.equal(confirmed.data.status, 'CONFIRMED');
  const diagnosis = await request('/ops/diagnose');
  assert.equal(diagnosis.data.requests, 2);
  assert.equal(diagnosis.data.errors, 1);
  assert.equal(diagnosis.data.causes['409 state-conflict'], 1);
  assert.equal((await request('/api/stores/test/products')).status, 200);
});

test('flash admission queues callers, sheds overflow and rate-limits a user', async () => {
  const admit = createAdmission({ concurrency: 1, waiting: 1, perMinute: 2, waitMs: 500 });
  const signal = new AbortController().signal;
  const active = await admit('one', signal);
  const queued = admit('two', signal);
  await assert.rejects(admit('three', signal), { status: 429, message: 'Flash sale waiting room full' });
  active();
  (await queued)();
  const second = await admit('one', signal);
  second();
  await assert.rejects(admit('one', signal), { status: 429, message: 'Per-user flash sale rate limit' });
});
