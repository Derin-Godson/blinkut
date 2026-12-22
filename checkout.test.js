import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCheckoutServer } from './checkout-server.js';
import { createInventoryServer } from './server.js';
import { signPayment } from './payment-mock.js';

const secret = 'checkout-integration-webhook';
const token = 'checkout-integration-client';
const inventoryToken = 'checkout-integration-inventory';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t, outcome, timeoutMs = 3000, delayMs = 100) {
  const dir = await mkdtemp(join(tmpdir(), 'blinkut-checkout-'));
  const servers = new Set();
  const inventoryPath = join(dir, 'inventory.sqlite');
  const inventory = createInventoryServer({ path: inventoryPath, token: inventoryToken });
  servers.add(inventory);
  const db = new DatabaseSync(inventoryPath);
  t.after(async () => {
    for (const server of servers) {
      await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
    db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  db.exec("INSERT INTO stock VALUES ('store', 'product', 2)");
  const inventoryUrl = await listen(inventory);

  let url;
  let checkout;
  async function startCheckout() {
    checkout = createCheckoutServer({
      path: join(dir, 'checkout.sqlite'), token, inventoryUrl, inventoryToken,
      webhookSecret: secret, outcome, delayMs, timeoutMs, pollMs: 15
    });
    servers.add(checkout);
    url = await listen(checkout);
  }

  await startCheckout();
  async function request(base, path, options) {
    const response = await fetch(base + path, { ...options, signal: AbortSignal.timeout(3000) });
    return { code: response.status, body: await response.json() };
  }
  const checkoutHeaders = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  return {
    db,
    reserve: () => request(inventoryUrl, '/api/cart/reserve', {
      method: 'POST', headers: { authorization: 'Bearer ' + inventoryToken },
      body: JSON.stringify({ store_id: 'store', product_id: 'product', qty: 1 })
    }),
    submit: (id, key = 'checkout-1') => request(url, '/api/checkout', {
      method: 'POST', headers: { ...checkoutHeaders, 'idempotency-key': key },
      body: JSON.stringify({ reservation_id: id })
    }),
    async waitFor(id, expected) {
      const deadline = Date.now() + 4000;
      let response;
      do {
        response = await request(url, '/api/orders/' + id, { headers: checkoutHeaders });
        if (response.body.status === expected) return;
        await delay(20);
      } while (Date.now() < deadline);
      assert.equal(response.body.status, expected);
    },
    webhook(id, status, sign = raw => signPayment(secret, raw)) {
      const body = JSON.stringify({ order_id: id, status });
      return request(url, '/api/payments/webhook', {
        method: 'POST', headers: { 'x-signature': sign(body) }, body
      });
    },
    async restartCheckout() {
      await new Promise((resolve, reject) => checkout.close(err => err ? reject(err) : resolve()));
      servers.delete(checkout);
      await startCheckout();
    }
  };
}

function assertInventory(db, id, status, available, events) {
  const row = db.prepare('SELECT status FROM reservations WHERE id = ?').get(id);
  assert.equal(row.status, status);
  assert.equal(db.prepare('SELECT available FROM stock').get().available, available);
  const actual = db.prepare('SELECT type FROM outbox ORDER BY sequence').all().map(row => row.type);
  assert.deepEqual(actual, events.map(event => 'inventory.reservation.' + event));
}

test('duplicate checkout and webhook deliveries confirm exactly once', async t => {
  const app = await fixture(t, 'succeeded');
  const hold = await app.reserve();
  assert.equal(hold.code, 201);
  const reservation = hold.body.reservation_id;
  const responses = await Promise.all(Array.from({ length: 12 }, () => app.submit(reservation)));
  assert.equal(responses.filter(r => r.code === 201).length, 1);
  assert.equal(responses.filter(r => r.code === 200).length, 11);
  const id = responses[0].body.id;
  assert.ok(responses.every(r => r.body.id === id));
  assert.equal((await app.submit(reservation, 'another-key')).code, 409);
  assert.equal((await app.submit(randomUUID())).code, 409);
  await app.waitFor(id, 'CONFIRMED');
  assert.equal((await app.webhook(id, 'succeeded')).code, 200);
  assert.equal((await app.webhook(id, 'failed')).code, 200);
  await app.waitFor(id, 'CONFIRMED');
  assertInventory(app.db, reservation, 'CONFIRMED', 1, ['held', 'confirmed']);
});

test('mock payment failure releases inventory once', async t => {
  const app = await fixture(t, 'failed');
  const { body: { reservation_id: reservation } } = await app.reserve();
  const { body: { id } } = await app.submit(reservation);
  await app.waitFor(id, 'FAILED');
  assert.equal((await app.webhook(id, 'failed')).code, 200);
  assertInventory(app.db, reservation, 'RELEASED', 2, ['held', 'released']);
});

test('timeout releases inventory and ignores a late successful webhook', async t => {
  const app = await fixture(t, 'timeout', 400);
  const { body: { reservation_id: reservation } } = await app.reserve();
  const { body: { id } } = await app.submit(reservation);
  assert.equal((await app.webhook(id, 'succeeded', () => 'bad')).code, 401);
  const stale = Math.floor(Date.now() / 1000) - 600;
  assert.equal((await app.webhook(id, 'succeeded', raw => signPayment(secret, raw, stale))).code, 401);
  const tampered = () => signPayment(secret, JSON.stringify({ order_id: id, status: 'failed' }));
  assert.equal((await app.webhook(id, 'succeeded', tampered)).code, 401);
  await app.waitFor(id, 'TIMED_OUT');
  assert.equal((await app.webhook(id, 'succeeded')).code, 200);
  await app.waitFor(id, 'TIMED_OUT');
  assertInventory(app.db, reservation, 'RELEASED', 2, ['held', 'released']);
});

test('pending payment resumes after a checkout restart', async t => {
  const app = await fixture(t, 'succeeded', 3000, 300);
  const { body: { reservation_id: reservation } } = await app.reserve();
  const { body: { id, status } } = await app.submit(reservation);
  assert.equal(status, 'PENDING');
  await app.restartCheckout();
  const replay = await app.submit(reservation);
  assert.equal(replay.code, 200);
  assert.equal(replay.body.id, id);
  await app.waitFor(id, 'CONFIRMED');
  assertInventory(app.db, reservation, 'CONFIRMED', 1, ['held', 'confirmed']);
});
