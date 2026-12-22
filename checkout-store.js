import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export function openCheckout(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY NOT NULL,
      checkout_key TEXT NOT NULL UNIQUE,
      reservation_id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK (status IN (
        'PENDING', 'CONFIRMING', 'RELEASING', 'CONFIRMED', 'FAILED', 'TIMED_OUT'
      )),
      failure_status TEXT CHECK (failure_status IN ('FAILED', 'TIMED_OUT')),
      deadline INTEGER NOT NULL,
      retry_at INTEGER NOT NULL DEFAULT 0,
      mock_due INTEGER,
      mock_result TEXT CHECK (mock_result IN ('succeeded', 'failed'))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS checkout_pending ON orders (deadline) WHERE status = 'PENDING';
    CREATE INDEX IF NOT EXISTS checkout_actions ON orders (status)
      WHERE status IN ('CONFIRMING', 'RELEASING');
  `);

  const byId = db.prepare('SELECT * FROM orders WHERE id = ?');
  const byKey = db.prepare('SELECT * FROM orders WHERE checkout_key = ?');
  const byReservation = db.prepare('SELECT * FROM orders WHERE reservation_id = ?');
  const insert = db.prepare(`
    INSERT INTO orders (id, checkout_key, reservation_id, status, deadline, mock_due, mock_result)
    VALUES (?, ?, ?, 'PENDING', ?, ?, ?) ON CONFLICT DO NOTHING RETURNING *
  `);
  const applyPayment = db.prepare(`
    UPDATE orders
    SET status = CASE WHEN deadline > ? AND ? = 'succeeded' THEN 'CONFIRMING' ELSE 'RELEASING' END,
        failure_status = CASE
          WHEN deadline <= ? THEN 'TIMED_OUT' WHEN ? = 'failed' THEN 'FAILED' ELSE NULL
        END
    WHERE id = ? AND status = 'PENDING'
  `);
  const expire = db.prepare(`
    UPDATE orders SET status = 'RELEASING', failure_status = 'TIMED_OUT'
    WHERE status = 'PENDING' AND deadline <= ?
  `);
  const mockDue = db.prepare(`
    SELECT id, mock_result FROM orders
    WHERE status = 'PENDING' AND mock_due <= ? ORDER BY mock_due LIMIT 25
  `);
  const actions = db.prepare(`
    SELECT * FROM orders WHERE status IN ('CONFIRMING', 'RELEASING') AND retry_at <= ?
    ORDER BY retry_at, rowid LIMIT 25
  `);
  const defer = db.prepare('UPDATE orders SET retry_at = ? WHERE id = ? AND status = ?');
  const finish = db.prepare('UPDATE orders SET status = ? WHERE id = ? AND status = ?');

  return {
    get: id => byId.get(id),
    findKey: key => byKey.get(key),
    create(key, reservationId, { deadline, delayMs, outcome }) {
      const now = Date.now();
      const created = insert.get(randomUUID(), key, reservationId, deadline,
        outcome === 'timeout' ? null : now + delayMs, outcome === 'timeout' ? null : outcome);
      return { created, existing: created ? null : byKey.get(key) ?? byReservation.get(reservationId) };
    },
    payment(id, outcome) {
      const now = Date.now();
      applyPayment.run(now, outcome, now, outcome, id);
    },
    expire: () => expire.run(Date.now()),
    mockDue: () => mockDue.all(Date.now()),
    actions: () => actions.all(Date.now()),
    defer: order => defer.run(Date.now() + 1000, order.id, order.status),
    finish: (order, status) => finish.run(status, order.id, order.status),
    close: () => db.close()
  };
}
