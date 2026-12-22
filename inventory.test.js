import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openInventory } from './inventory.js';

const token = 'local-integration-test';
const workerPath = fileURLToPath(new URL('./inventory-worker-fixture.js', import.meta.url));

test('100 requests across four processes reserve exactly 10 units', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'blinkut-'));
  const path = join(dir, 'test.sqlite');
  const children = [];
  let db;
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exited = once(child, 'exit');
      if (child.connected) child.send('stop');
      else child.kill();
      await exited;
    }
    db?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  openInventory(path, 300_000).close();
  db = new DatabaseSync(path);
  db.exec("INSERT INTO stock VALUES ('store-1', 'flash-1', 10)");

  const ports = await Promise.all(Array.from({ length: 4 }, async () => {
    const child = fork(workerPath, [], {
      env: { ...process.env, BLINKUT_DB_PATH: path, BLINKUT_INVENTORY_TOKEN: token }
    });
    children.push(child);
    const [port] = await Promise.race([
      once(child, 'message'),
      once(child, 'exit').then(([code]) => { throw new Error('Worker exited with ' + code); })
    ]);
    return port;
  }));

  async function post(port, route, body) {
    const response = await fetch('http://127.0.0.1:' + port + route, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    return { code: response.status, body: await response.json() };
  }

  const input = { store_id: 'store-1', product_id: 'flash-1', qty: 1 };
  const results = await Promise.all(Array.from({ length: 100 },
    (_, index) => post(ports[index % ports.length], '/api/cart/reserve', input)));
  const accepted = results.filter(result => result.code === 201);
  assert.equal(accepted.length, 10);
  assert.equal(results.filter(result => result.code === 409).length, 90);
  assert.equal(new Set(accepted.map(result => result.body.reservation_id)).size, 10);
  assert.equal(db.prepare('SELECT available FROM stock').get().available, 0);
  assert.equal(db.prepare('SELECT SUM(qty) AS total FROM reservations').get().total, 10);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM outbox').get().total, 10);

  const id = accepted[0].body.reservation_id;
  const route = '/internal/reservations/' + id;
  const race = await Promise.all([
    post(ports[0], route + '/confirm'),
    post(ports[1], route + '/release')
  ]);
  assert.deepEqual(race.map(result => result.code).sort(), [200, 409]);
  const state = race.find(result => result.code === 200).body.status;
  const retry = await post(ports[2], route + (state === 'CONFIRMED' ? '/confirm' : '/release'));
  assert.equal(retry.code, 200);
  assert.equal(db.prepare('SELECT available FROM stock').get().available, state === 'RELEASED' ? 1 : 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM outbox').get().total, 11);
});

test('expired hold cannot be confirmed and restocks only once', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'blinkut-expiry-'));
  const path = join(dir, 'test.sqlite');
  const inventory = openInventory(path, 300_000);
  const db = new DatabaseSync(path);
  t.after(async () => {
    db.close();
    inventory.close();
    await rm(dir, { recursive: true, force: true });
  });
  db.exec("INSERT INTO stock VALUES ('store-1', 'flash-1', 2)");
  const hold = inventory.reserve({ store_id: 'store-1', product_id: 'flash-1', qty: 2 });
  db.prepare('UPDATE reservations SET expires_at = 0 WHERE id = ?').run(hold.id);

  assert.equal(inventory.finish(hold.id, 'CONFIRMED').status, 'EXPIRED');
  inventory.expire();
  assert.equal(inventory.finish(hold.id, 'RELEASED').status, 'EXPIRED');
  assert.equal(db.prepare('SELECT available FROM stock').get().available, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM outbox').get().total, 2);
});
