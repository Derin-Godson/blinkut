import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export function openInventory(path, ttlMs) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS stock (
      store_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      available INTEGER NOT NULL CHECK (available >= 0),
      PRIMARY KEY (store_id, product_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS reservations (
      id TEXT PRIMARY KEY NOT NULL,
      store_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      qty INTEGER NOT NULL CHECK (qty > 0),
      status TEXT NOT NULL CHECK (status IN ('HELD', 'CONFIRMED', 'RELEASED', 'EXPIRED')),
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (store_id, product_id) REFERENCES stock (store_id, product_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS reservation_owners (
      reservation_id TEXT PRIMARY KEY REFERENCES reservations(id),
      user_id TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS reservation_expiry
      ON reservations (expires_at, id) WHERE status = 'HELD';

    CREATE TABLE IF NOT EXISTS outbox (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL,
      payload TEXT NOT NULL
    ) STRICT;
  `);

  const decrement = db.prepare(`
    UPDATE stock SET available = available - ?
    WHERE store_id = ? AND product_id = ? AND available >= ?
  `);
  const restore = db.prepare(`
    UPDATE stock SET available = available + ? WHERE store_id = ? AND product_id = ?
  `);
  const insert = db.prepare(`
    INSERT INTO reservations VALUES (?, ?, ?, ?, 'HELD', ?) RETURNING *
  `);
  const find = db.prepare('SELECT * FROM reservations WHERE id = ?');
  const owner = db.prepare('SELECT user_id FROM reservation_owners WHERE reservation_id = ?');
  const assignOwner = db.prepare('INSERT INTO reservation_owners VALUES (?, ?)');
  const update = db.prepare('UPDATE reservations SET status = ? WHERE id = ?');
  const due = db.prepare(`
    SELECT * FROM reservations WHERE status = 'HELD' AND expires_at <= ?
    ORDER BY expires_at, id LIMIT 100
  `);
  const available = db.prepare('SELECT available FROM stock WHERE store_id = ? AND product_id = ?');
  const addStock = db.prepare('INSERT INTO stock (store_id, product_id, available) VALUES (?, ?, ?)');
  const unseeded = db.prepare(`
    SELECT s.* FROM stock s WHERE NOT EXISTS (
      SELECT 1 FROM outbox o WHERE o.type = 'inventory.stock.seeded'
        AND json_extract(o.payload, '$.store_id') = s.store_id
        AND json_extract(o.payload, '$.product_id') = s.product_id
    )
  `);
  const outboxRows = db.prepare('SELECT * FROM outbox WHERE sequence > ? ORDER BY sequence LIMIT 100');
  const outboxEntry = db.prepare('SELECT event_id FROM outbox WHERE sequence = ?');
  const outbox = db.prepare('INSERT INTO outbox (event_id, type, payload) VALUES (?, ?, ?)');

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function record(reservation) {
    outbox.run(randomUUID(), 'inventory.reservation.' + reservation.status.toLowerCase(),
      JSON.stringify({
        ...reservation,
        available: available.get(reservation.store_id, reservation.product_id).available
      }));
  }

  function transition(reservation, status) {
    update.run(status, reservation.id);
    if (status === 'EXPIRED' || status === 'RELEASED') {
      restore.run(reservation.qty, reservation.store_id, reservation.product_id);
    }
    const updated = { ...reservation, status };
    record(updated);
    return updated;
  }

  return {
    get: id => find.get(id),
    owner: id => owner.get(id)?.user_id,
    outboxAfter: sequence => outboxRows.all(sequence),
    outboxEventId: sequence => outboxEntry.get(sequence)?.event_id,

    seed(store_id, product_id, quantity) {
      transaction(() => {
        addStock.run(store_id, product_id, quantity);
        outbox.run(randomUUID(), 'inventory.stock.seeded',
          JSON.stringify({ store_id, product_id, available: quantity }));
      });
    },

    backfillStock() {
      transaction(() => {
        for (const row of unseeded.all()) {
          outbox.run(randomUUID(), 'inventory.stock.seeded', JSON.stringify(row));
        }
      });
    },

    reserve({ store_id, product_id, qty }, userId) {
      return transaction(() => {
        if (decrement.run(qty, store_id, product_id, qty).changes === 0) return null;
        const reservation = insert.get(randomUUID(), store_id, product_id, qty, Date.now() + ttlMs);
        if (userId) assignOwner.run(reservation.id, userId);
        record(reservation);
        return reservation;
      });
    },

    finish(id, target) {
      return transaction(() => {
        const reservation = find.get(id);
        if (!reservation || reservation.status !== 'HELD') return reservation;
        const status = reservation.expires_at <= Date.now() ? 'EXPIRED' : target;
        return transition(reservation, status);
      });
    },

    expire() {
      transaction(() => {
        for (const reservation of due.all(Date.now())) transition(reservation, 'EXPIRED');
      });
    },

    close() {
      db.close();
    }
  };
}
