import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCatalogServer } from './catalog-server.js';
import { connectBroker, publishOutbox } from './event-stream.js';
import { openInventory } from './inventory.js';

const brokerUrl = process.env.BLINKUT_TEST_REDIS_URL;
const connectTestBroker = () => connectBroker(brokerUrl, { connectTimeout: 2000, reconnectStrategy: false });

test('Redis Streams replay, duplicate delivery and cache invalidation', {
  skip: brokerUrl ? false : 'Set BLINKUT_TEST_REDIS_URL for Redis integration tests',
  timeout: 15_000
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'blinkut-catalog-'));
  const stream = 'blinkut:test:' + randomUUID();
  const servers = [];
  const catalogPath = join(directory, 'catalog.sqlite');
  const inventoryPath = join(directory, 'inventory.sqlite');
  const inventory = openInventory(inventoryPath, 60_000);
  let producer;
  let consumer;
  t.after(async () => {
    if (consumer?.isOpen) consumer.destroy();
    for (const server of servers) {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    if (producer?.isOpen) {
      await producer.del(stream);
      producer.destroy();
    }
    inventory.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  producer = await connectTestBroker();
  consumer = await connectTestBroker();

  async function serve(path) {
    const server = createCatalogServer({ path, broker: consumer, stream, pollMs: 15 });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
  }
  async function products(url) {
    const response = await fetch(url + '/api/stores/store/products', { signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 200);
    return (await response.json()).products;
  }
  async function waitFor(url, expected) {
    const deadline = Date.now() + 3000;
    let result;
    do {
      result = await products(url);
      if (JSON.stringify(result) === JSON.stringify(expected)) return;
      await delay(20);
    } while (Date.now() < deadline);
    assert.deepEqual(result, expected);
  }

  const url = await serve(catalogPath);
  const full = [{ product_id: 'product', available: 5 }];
  const reduced = [{ product_id: 'product', available: 3 }];
  assert.deepEqual(await products(url), []);

  inventory.seed('store', 'product', 5);
  const replicaPublisher = await connectTestBroker();
  try {
    await Promise.all([
      publishOutbox(inventory, producer, stream),
      publishOutbox(inventory, replicaPublisher, stream)
    ]);
  } finally {
    replicaPublisher.destroy();
  }
  assert.equal(await producer.xLen(stream), 1);
  await waitFor(url, full);

  const hold = inventory.reserve({ store_id: 'store', product_id: 'product', qty: 2 });
  await publishOutbox(inventory, producer, stream);
  await waitFor(url, reduced);
  inventory.finish(hold.id, 'RELEASED');
  await publishOutbox(inventory, producer, stream);
  await waitFor(url, full);

  const rows = inventory.outboxAfter(0);
  const held = rows.find(event => event.type === 'inventory.reservation.held');
  const duplicateOffset = rows.at(-1).sequence + '-1';
  await producer.sendCommand(['XADD', stream, duplicateOffset, 'event', JSON.stringify(held)]);
  const projection = new DatabaseSync(catalogPath);
  try {
    const deadline = Date.now() + 3000;
    while (projection.prepare('SELECT offset FROM catalog_checkpoint').get().offset !== duplicateOffset) {
      if (Date.now() >= deadline) assert.fail('Consumer did not checkpoint the duplicate');
      await delay(20);
    }
    assert.equal(projection.prepare('SELECT count(*) AS n FROM catalog_inbox').get().n, 3);
    assert.deepEqual(await products(url), full);
  } finally {
    projection.close();
  }

  // Replay with a fresh offset and an empty projection, using only Redis history.
  const replayUrl = await serve(join(directory, 'replay.sqlite'));
  await waitFor(replayUrl, full);
  assert.equal(await producer.xLen(stream), 4);
  assert.equal((await producer.sendCommand(['XRANGE', stream, '-', '+'])).length, 4);

  consumer.destroy();
  assert.deepEqual(await products(url), full);
});

test('backfill snapshots existing inventory once and seeds new stock atomically', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'blinkut-backfill-'));
  const path = join(directory, 'inventory.sqlite');
  const inventory = openInventory(path, 60_000);
  const db = new DatabaseSync(path);
  t.after(async () => {
    db.close();
    inventory.close();
    await rm(directory, { recursive: true, force: true });
  });
  db.exec("INSERT INTO stock VALUES ('legacy', 'product', 7)");
  inventory.reserve({ store_id: 'legacy', product_id: 'product', qty: 2 });
  // Simulate a reservation written before events carried availability.
  db.exec("UPDATE outbox SET payload = json_remove(payload, '$.available')");
  inventory.seed('new', 'product', 10);
  assert.throws(() => inventory.seed('new', 'product', 10), /UNIQUE/);
  inventory.backfillStock();
  inventory.backfillStock();
  const snapshots = inventory.outboxAfter(0).filter(event => event.type === 'inventory.stock.seeded');
  assert.deepEqual(snapshots.map(event => JSON.parse(event.payload)), [
    { store_id: 'new', product_id: 'product', available: 10 },
    { store_id: 'legacy', product_id: 'product', available: 5 }
  ]);
});
