import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { openInventory } from './inventory.js';

import { bearerMatches, parseJson, readBody, RequestError, send, sendError } from './http.js';

async function readReservation(req) {
  const input = parseJson(await readBody(req));
  const { store_id, product_id, qty } = input ?? {};
  const validId = value => typeof value === 'string' && value.trim() && value.length <= 128;
  if (!validId(store_id) || !validId(product_id) || !Number.isSafeInteger(qty) || qty < 1) {
    throw new RequestError(400, 'Provide store_id, product_id and a positive integer qty');
  }
  return { store_id, product_id, qty };
}

export function createInventoryServer({ path, token, ttlMs = 300_000, sweepMs = 1000 }) {
  if (!token) throw new Error('Set BLINKUT_INVENTORY_TOKEN');
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) throw new Error('Invalid reservation TTL');

  const expected = Buffer.from('Bearer ' + token);
  const inventory = openInventory(path, ttlMs);
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/health') return send(res, 200, { status: 'ok' });

      if (!bearerMatches(req, expected)) {
        return send(res, 401, { error: 'Unauthorized' }, { 'www-authenticate': 'Bearer' });
      }

      if (req.method === 'POST' && req.url === '/api/cart/reserve') {
        const reservation = inventory.reserve(await readReservation(req));
        if (!reservation) return send(res, 409, { error: 'Sold out' });
        return send(res, 201, { reservation_id: reservation.id });
      }

      const lookup = /^\/internal\/reservations\/([0-9a-f-]{36})$/.exec(req.url);
      if (req.method === 'GET' && lookup) {
        const reservation = inventory.get(lookup[1]);
        if (!reservation) return send(res, 404, { error: 'Unknown reservation' });
        return send(res, 200, { status: reservation.status, expires_at: reservation.expires_at });
      }

      const action = /^\/internal\/reservations\/([0-9a-f-]{36})\/(confirm|release)$/.exec(req.url);
      if (req.method === 'POST' && action) {
        const [, id, operation] = action;
        const target = operation === 'confirm' ? 'CONFIRMED' : 'RELEASED';
        const reservation = inventory.finish(id, target);
        if (!reservation) return send(res, 404, { error: 'Unknown reservation' });
        const { status } = reservation;
        return send(res, status === target ? 200 : 409, { reservation_id: id, status });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (error) {
      return sendError(res, error);
    }
  });

  const sweep = setInterval(() => {
    try {
      inventory.expire();
    } catch (error) {
      console.error('Reservation expiry failed', error);
    }
  }, sweepMs);
  sweep.unref();
  server.once('close', () => {
    clearInterval(sweep);
    inventory.close();
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createInventoryServer({
    path: process.env.BLINKUT_DB_PATH ?? 'blinkut.sqlite',
    token: process.env.BLINKUT_INVENTORY_TOKEN,
    ttlMs: Number(process.env.BLINKUT_TTL_MS ?? 300_000)
  });
  server.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', () => {
    console.log('Blinkut inventory listening on port', server.address().port);
  });
}
