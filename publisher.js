import { setTimeout as delay } from 'node:timers/promises';
import { connectBroker, inventoryStream, publishOutbox } from './event-stream.js';
import { openInventory } from './inventory.js';

const inventory = openInventory(process.env.BLINKUT_DB_PATH ?? 'blinkut.sqlite', 300_000);
const broker = await connectBroker();
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopping = true; });

try {
  inventory.backfillStock();
  while (!stopping) {
    try {
      if (await publishOutbox(inventory, broker, inventoryStream) === 0) await delay(200);
    } catch (error) {
      console.error('Outbox publish failed:', error.message);
      await delay(1000);
    }
  }
} finally {
  broker.destroy();
  inventory.close();
}
