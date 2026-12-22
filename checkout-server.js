import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { openCheckout } from './checkout-store.js';
import { deliverMockPayment, verifyPayment } from './payment-mock.js';
import { bearerMatches, parseJson, readBody, RequestError, send, sendError } from './http.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const publicOrder = ({ id, status }) => ({ id, status });

export function createCheckoutServer({
  path, token, inventoryUrl, inventoryToken, webhookSecret,
  outcome = 'succeeded', delayMs = 750, timeoutMs = 30_000, pollMs = 100
}) {
  if (!token || !inventoryToken || !webhookSecret) {
    throw new Error('Checkout requires service tokens and a webhook secret');
  }
  if (!['succeeded', 'failed', 'timeout'].includes(outcome)
      || ![delayMs, timeoutMs, pollMs].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('Invalid payment mock configuration');
  }

  const inventoryBase = new URL(inventoryUrl);
  const expected = Buffer.from('Bearer ' + token);
  const orders = openCheckout(path);

  async function inventoryRequest(id, operation) {
    const path = '/internal/reservations/' + id + (operation ? '/' + operation : '');
    try {
      const response = await fetch(new URL(path, inventoryBase), {
        method: operation ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + inventoryToken },
        signal: AbortSignal.timeout(2000)
      });
      const body = await response.json();
      if (response.ok || response.status === 404 || response.status === 409) {
        return { code: response.status, status: body.status, expiresAt: body.expires_at };
      }
    } catch {
      // The persisted action is retried if the downstream reply is missing.
    }
    throw new RequestError(503, 'Inventory temporarily unavailable');
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'POST' && req.url === '/api/payments/webhook') {
        const raw = await readBody(req);
        if (!verifyPayment(webhookSecret, raw, req.headers['x-signature'])) {
          throw new RequestError(401, 'Invalid webhook signature');
        }
        const { order_id, status } = parseJson(raw) ?? {};
        if (typeof order_id !== 'string' || !uuid.test(order_id)
            || !['succeeded', 'failed'].includes(status)) {
          throw new RequestError(400, 'Invalid payment event');
        }
        if (!orders.get(order_id)) throw new RequestError(404, 'Unknown order');
        orders.payment(order_id, status);
        return send(res, 200, { received: true });
      }

      if (!bearerMatches(req, expected)) throw new RequestError(401, 'Unauthorized');
      if (req.method === 'POST' && req.url === '/api/checkout') {
        const key = req.headers['idempotency-key'];
        const { reservation_id: reservationId } = parseJson(await readBody(req)) ?? {};
        if (typeof key !== 'string' || !key.trim() || key.length > 200
            || typeof reservationId !== 'string' || !uuid.test(reservationId)) {
          throw new RequestError(400, 'Provide Idempotency-Key and a valid reservation_id');
        }

        let existing = orders.findKey(key);
        if (!existing) {
          const hold = await inventoryRequest(reservationId);
          // Recheck after contacting inventory in case a concurrent retry created the order.
          existing = orders.findKey(key);
          if (!existing) {
            const holdTime = hold.expiresAt - Date.now();
            if (hold.status !== 'HELD' || !(holdTime > 0)) {
              throw new RequestError(409, 'Reservation is unavailable');
            }
            const result = orders.create(key, reservationId, {
              deadline: Math.min(Date.now() + timeoutMs, hold.expiresAt), delayMs, outcome
            });
            if (result.created) return send(res, 201, publicOrder(result.created));
            existing = result.existing;
          }
        }

        if (existing.checkout_key !== key || existing.reservation_id !== reservationId) {
          throw new RequestError(409, 'Checkout key or reservation already used');
        }
        return send(res, 200, publicOrder(existing));
      }

      const match = /^\/api\/orders\/([^/]+)$/.exec(req.url);
      if (req.method === 'GET' && match) {
        const order = orders.get(match[1]);
        if (!order) throw new RequestError(404, 'Unknown order');
        return send(res, 200, publicOrder(order));
      }
      return send(res, 404, { error: 'Not found' });
    } catch (error) {
      return sendError(res, error);
    }
  });

  async function reconcile(order) {
    const confirming = order.status === 'CONFIRMING';
    try {
      const result = await inventoryRequest(order.reservation_id, confirming ? 'confirm' : 'release');
      if (result.code === 200) {
        return orders.finish(order, confirming ? 'CONFIRMED' : order.failure_status);
      } else if (result.status === 'EXPIRED' || result.status === 'RELEASED' || result.code === 404) {
        return orders.finish(order, confirming ? 'FAILED' : order.failure_status);
      }
    } catch (error) {
      if (error.status !== 503) console.error('Checkout reconciliation failed', error);
    }
    orders.defer(order);
  }

  let closing = false;
  let active;
  async function tick() {
    orders.expire();
    const url = 'http://127.0.0.1:' + server.address().port;
    await Promise.allSettled(orders.mockDue().map(async payment => {
      const response = await deliverMockPayment(url, webhookSecret, payment, AbortSignal.timeout(2000));
      await response.arrayBuffer();
    }));
    await Promise.all(orders.actions().map(reconcile));
  }

  const sweep = setInterval(() => {
    if (!closing && !active && server.listening) {
      active = tick().catch(error => console.error('Checkout polling failed', error))
        .finally(() => { active = undefined; });
    }
  }, pollMs);
  sweep.unref();
  server.once('close', () => {
    closing = true;
    clearInterval(sweep);
    if (active) void active.finally(() => orders.close());
    else orders.close();
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createCheckoutServer({
    path: process.env.BLINKUT_CHECKOUT_DB_PATH ?? 'checkout.sqlite',
    token: process.env.BLINKUT_CHECKOUT_TOKEN,
    inventoryUrl: process.env.BLINKUT_INVENTORY_URL ?? 'http://127.0.0.1:3000',
    inventoryToken: process.env.BLINKUT_INVENTORY_TOKEN,
    webhookSecret: process.env.BLINKUT_WEBHOOK_SECRET,
    outcome: process.env.BLINKUT_MOCK_OUTCOME ?? 'succeeded',
    delayMs: Number(process.env.BLINKUT_MOCK_DELAY_MS ?? 750),
    timeoutMs: Number(process.env.BLINKUT_CHECKOUT_TIMEOUT_MS ?? 30_000)
  });
  server.listen(Number(process.env.CHECKOUT_PORT ?? 3001), '127.0.0.1', () => {
    console.log('Blinkut checkout listening on port', server.address().port);
  });
}
