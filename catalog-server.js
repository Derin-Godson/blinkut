import { trace } from './telemetry.js';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { consumeCatalog, openCatalog } from './catalog.js';
import { createBroker, inventoryStream } from './event-stream.js';
import { send, sendError } from './http.js';

export function createCatalogServer({ path, broker, stream = inventoryStream, pollMs = 200 }) {
  const catalog = openCatalog(path, stream);
  const server = createServer((req, res) => {
    trace(req, res, 'catalog', 'GET /api/stores/:storeId/products');
    try {
      const match = /^\/api\/stores\/([^/?]+)\/products(?:\?.*)?$/.exec(req.url);
      if (req.method !== 'GET' || !match) return send(res, 404, { error: 'Not found' });
      let storeId;
      try {
        storeId = decodeURIComponent(match[1]);
      } catch {
        return send(res, 400, { error: 'Invalid store ID' });
      }
      if (!storeId || storeId.length > 128) return send(res, 400, { error: 'Invalid store ID' });
      const products = catalog.products(storeId);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(products);
    } catch (error) {
      return sendError(res, error);
    }
  });

  let active;
  const poll = setInterval(() => {
    if (!active && broker.isReady) {
      active = consumeCatalog(catalog, broker, stream)
        .catch(error => console.error('Catalog projection failed:', error.message))
        .finally(() => { active = undefined; });
    }
  }, pollMs);
  poll.unref();
  server.once('close', () => {
    clearInterval(poll);
    if (active) void active.finally(() => catalog.close());
    else catalog.close();
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const broker = createBroker();
  const server = createCatalogServer({
    broker,
    path: process.env.BLINKUT_CATALOG_DB_PATH ?? 'catalog.sqlite'
  });
  server.listen(Number(process.env.CATALOG_PORT ?? 3002), '127.0.0.1', () => {
    console.log('Blinkut catalog listening on port', server.address().port);
  });
  void broker.connect().catch(error => console.error('Catalog broker connection ended:', error.message));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      if (broker.isOpen) broker.destroy();
      server.close();
    });
  }
}
