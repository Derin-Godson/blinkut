import { openInventory } from './inventory.js';

const [store, product, rawQuantity] = process.argv.slice(2);
const quantity = Number(rawQuantity);
if (!store || !product || !rawQuantity || !Number.isSafeInteger(quantity) || quantity < 0) {
  throw new Error('Usage: node seed.js STORE PRODUCT QUANTITY');
}

const inventory = openInventory(process.env.BLINKUT_DB_PATH ?? 'blinkut.sqlite', 300_000);
try {
  inventory.seed(store, product, quantity);
} finally {
  inventory.close();
}
