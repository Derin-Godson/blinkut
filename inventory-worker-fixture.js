import { createInventoryServer } from './server.js';

const server = createInventoryServer({
  path: process.env.BLINKUT_DB_PATH,
  token: process.env.BLINKUT_INVENTORY_TOKEN,
  sweepMs: 50
});
server.listen(0, '127.0.0.1', () => process.send(server.address().port));
process.on('message', () => server.close(() => process.disconnect()));
