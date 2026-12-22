import { DatabaseSync } from 'node:sqlite';
import { openInventory } from './inventory.js';

const [store, product, rawQuantity] = process.argv.slice(2);
const quantity = Number(rawQuantity);
if (!store || !product || !rawQuantity || !Number.isSafeInteger(quantity) || quantity < 0) {
  throw new Error('Usage: node seed.js STORE PRODUCT QUANTITY');
}

const path = process.env.BLINKUT_DB_PATH ?? 'blinkut.sqlite';
openInventory(path, 300_000).close();
const db = new DatabaseSync(path);
try {
  db.prepare('INSERT INTO stock (store_id, product_id, available) VALUES (?, ?, ?)')
    .run(store, product, quantity);
} finally {
  db.close();
}
