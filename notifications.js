import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { connectBroker, inventoryStream, readStream } from './event-stream.js';

const broker = await connectBroker();
const db = new DatabaseSync(process.env.BLINKUT_NOTIFICATIONS_DB_PATH ?? 'notifications.sqlite');
db.exec(`
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS notification_cursor (
    stream TEXT PRIMARY KEY NOT NULL, offset TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS mock_notifications (
    event_id TEXT PRIMARY KEY NOT NULL, reservation_id TEXT NOT NULL,
    outcome TEXT NOT NULL, delivered_at TEXT NOT NULL
  ) STRICT;
`);
db.prepare("INSERT OR IGNORE INTO notification_cursor VALUES (?, '0-0')").run(inventoryStream);
const cursor = db.prepare('SELECT offset FROM notification_cursor WHERE stream = ?');
const advance = db.prepare('UPDATE notification_cursor SET offset = ? WHERE stream = ?');
const deliver = db.prepare('INSERT OR IGNORE INTO mock_notifications VALUES (?, ?, ?, ?)');
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopping = true; });

try {
  while (!stopping) {
    try {
      const { offset } = cursor.get(inventoryStream);
      const batch = await readStream(broker, inventoryStream, offset);
      if (!batch.length) {
        await delay(200);
        continue;
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        if (cursor.get(inventoryStream).offset === offset) {
          for (const { event } of batch) {
            const outcome = event.type.slice('inventory.reservation.'.length);
            if (['confirmed', 'released', 'expired'].includes(outcome)
                && event.type === 'inventory.reservation.' + outcome) {
              deliver.run(event.event_id, JSON.parse(event.payload).id, outcome, new Date().toISOString());
            }
          }
          advance.run(batch.at(-1).offset, inventoryStream);
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } catch (error) {
      console.error('Notification cycle failed:', error.message);
      await delay(1000);
    }
  }
} finally {
  db.close();
  broker.destroy();
}
