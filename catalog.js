import { DatabaseSync } from 'node:sqlite';
import { readStream } from './event-stream.js';

const stockEvents = new Set([
  'inventory.stock.seeded',
  'inventory.reservation.held',
  'inventory.reservation.confirmed',
  'inventory.reservation.released',
  'inventory.reservation.expired'
]);

export function openCatalog(path, stream) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS catalog_checkpoint (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      stream TEXT NOT NULL,
      offset TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS catalog_products (
      store_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      available INTEGER NOT NULL CHECK (available >= 0),
      sequence INTEGER NOT NULL,
      PRIMARY KEY (store_id, product_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS catalog_inbox (event_id TEXT PRIMARY KEY NOT NULL) STRICT;
  `);
  db.prepare("INSERT OR IGNORE INTO catalog_checkpoint VALUES (1, ?, '0-0')").run(stream);
  const checkpoint = db.prepare('SELECT stream, offset FROM catalog_checkpoint WHERE singleton = 1');
  if (checkpoint.get().stream !== stream) {
    db.close();
    throw new Error('Use a separate catalog database for each inventory stream');
  }

  const advance = db.prepare('UPDATE catalog_checkpoint SET offset = ? WHERE singleton = 1');
  const seen = db.prepare('INSERT OR IGNORE INTO catalog_inbox VALUES (?)');
  const project = db.prepare(`
    INSERT INTO catalog_products VALUES (?, ?, ?, ?)
    ON CONFLICT (store_id, product_id) DO UPDATE SET
      available = excluded.available, sequence = excluded.sequence
    WHERE excluded.sequence > catalog_products.sequence
  `);
  const list = db.prepare(`
    SELECT product_id, available FROM catalog_products WHERE store_id = ? ORDER BY product_id
  `);
  const dataVersion = db.prepare('PRAGMA data_version');
  let version = dataVersion.get().data_version;
  const cache = new Map();

  return {
    offset: () => checkpoint.get().offset,

    apply(previousOffset, entries) {
      if (entries.length === 0) return;
      const changedStores = new Set();
      db.exec('BEGIN IMMEDIATE');
      try {
        // A second consumer using this database may have already committed this batch.
        if (checkpoint.get().offset === previousOffset) {
          for (const { event } of entries) {
            if (!stockEvents.has(event.type) || typeof event.event_id !== 'string'
                || !Number.isSafeInteger(event.sequence) || event.sequence < 1) {
              throw new Error('Invalid inventory event envelope');
            }
            if (seen.run(event.event_id).changes === 0) continue;
            const { store_id, product_id, available } = JSON.parse(event.payload);
            // A seeded snapshot supersedes reservation events written before availability was included.
            if (available === undefined && event.type !== 'inventory.stock.seeded') continue;
            if (typeof store_id !== 'string' || typeof product_id !== 'string'
                || !Number.isSafeInteger(available) || available < 0) {
              throw new Error('Invalid inventory availability snapshot');
            }
            if (project.run(store_id, product_id, available, event.sequence).changes) {
              changedStores.add(store_id);
            }
          }
          advance.run(entries.at(-1).offset);
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      for (const store of changedStores) cache.delete(store);
    },

    products(storeId) {
      const current = dataVersion.get().data_version;
      if (version !== current) cache.clear();
      version = current;
      if (!cache.has(storeId)) {
        if (cache.size >= 1000) cache.delete(cache.keys().next().value);
        cache.set(storeId, JSON.stringify({ products: list.all(storeId) }));
      }
      return cache.get(storeId);
    },

    close: () => db.close()
  };
}

export async function consumeCatalog(catalog, broker, stream) {
  const offset = catalog.offset();
  const entries = await readStream(broker, stream, offset);
  catalog.apply(offset, entries);
  return entries.length;
}
