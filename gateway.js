import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createAdmission } from './admission.js';
import { openUsers } from './eval-users.js';
import { bearerMatches, parseJson, readBody, RequestError, send, sendError } from './http.js';
import { createTelemetry, trace } from './telemetry.js';

const dashboard = readFileSync(new URL('./dashboard.html', import.meta.url));
const openapi = readFileSync(new URL('./openapi.json', import.meta.url));
const normalizeId = value => typeof value === 'string' && value.trim() && value.length <= 128
  ? value : Number.isSafeInteger(value) ? String(value) : null;

export function createGateway({
  inventory, checkout, catalog, inventoryToken, checkoutToken, path, evalEnabled = false,
  evalKey, concurrency = 24, waiting = 100, perMinute = 120
}) {
  if (!inventoryToken || !checkoutToken) throw new Error('Gateway requires service tokens');
  if (![concurrency, perMinute].every(n => Number.isSafeInteger(n) && n > 0)
      || !Number.isSafeInteger(waiting) || waiting < 0) throw new Error('Invalid admission settings');

  const users = openUsers(path);
  const admit = createAdmission({ concurrency, waiting, perMinute });
  const ops = createTelemetry();
  const evaluationAuth = evalKey ? Buffer.from('Bearer ' + evalKey) : null;
  let settingUp = false;

  async function forward(base, route, { req, body, token, user, signal, method = req.method }) {
    const headers = { 'x-request-id': req.traceId };
    if (token) headers.authorization = 'Bearer ' + token;
    if (user) headers['x-blinkut-user'] = user;
    for (const name of ['idempotency-key', 'x-signature', 'content-type']) {
      if (req.headers[name]) headers[name] = req.headers[name];
    }
    try {
      const timeout = AbortSignal.timeout(3000);
      const response = await fetch(new URL(route, base), {
        method, headers, body,
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout
      });
      return {
        status: response.status,
        retry: response.headers.get('retry-after'),
        raw: Buffer.from(await response.arrayBuffer())
      };
    } catch {
      throw new RequestError(503, 'Upstream service unavailable');
    }
  }

  async function setup(req, res) {
    if (!evalEnabled) throw new RequestError(404, 'Not found');
    if (evaluationAuth && !bearerMatches(req, evaluationAuth)) {
      throw new RequestError(401, 'Invalid evaluation key');
    }
    const input = parseJson(await readBody(req)) ?? {};
    const store_id = normalizeId(input.store_id);
    const product_id = normalizeId(input.product_id);
    const { stock } = input;
    const count = Array.isArray(input.users) ? input.users.length : input.users;
    if (!store_id || !product_id || !Number.isSafeInteger(stock) || stock < 0
        || !Number.isSafeInteger(count) || count < 1 || count > 10_000) {
      throw new RequestError(400, 'Provide store_id, product_id, stock and up to 10000 users');
    }
    if (settingUp) throw new RequestError(429, 'Evaluation setup in progress');
    settingUp = true;
    try {
      const reply = await forward(inventory, '/internal/stock', {
        req, token: inventoryToken, body: JSON.stringify({ store_id, product_id, stock })
      });
      if (reply.status !== 201) {
        return send(res, reply.status, { error: reply.status === 409
          ? 'This store and product already exist. Use a fresh fixture ID.'
          : 'Inventory setup failed' });
      }
      return send(res, 200, { users: users.issue(count) });
    } finally {
      settingUp = false;
    }
  }

  const server = createServer(async (req, res) => {
    let release;
    const disconnect = new AbortController();
    res.once('close', () => disconnect.abort());
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = url.pathname;
      const isCatalog = req.method === 'GET' && /^\/api\/stores\/[^/]+\/products$/.test(pathname);
      const isOrder = req.method === 'GET' && /^\/api\/orders\/[^/]+$/.test(pathname);
      const isReserve = req.method === 'POST' && pathname === '/api/cart/reserve';
      const isCheckout = req.method === 'POST' && pathname === '/api/checkout';
      const isWebhook = req.method === 'POST' && pathname === '/api/payments/webhook';
      const route = isCatalog ? 'GET /api/stores/:storeId/products' : isOrder ? 'GET /api/orders/:id'
        : isReserve || isCheckout || isWebhook ? req.method + ' ' + pathname : 'other';
      res.recordTelemetry = ops.record;
      trace(req, res, 'gateway', route);

      if (req.method === 'GET' && pathname === '/health') return send(res, 200, { status: 'ok' });
      if (req.method === 'GET' && pathname === '/ops/metrics') return send(res, 200, ops.metrics());
      if (req.method === 'GET' && pathname === '/ops/diagnose') {
        const now = Date.now();
        const from = url.searchParams.has('from') ? Date.parse(url.searchParams.get('from')) : now - 300_000;
        const to = url.searchParams.has('to') ? Date.parse(url.searchParams.get('to')) : now;
        if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
          throw new RequestError(400, 'Use ISO 8601 from and to timestamps');
        }
        return send(res, 200, ops.diagnose({
          from: new Date(from).toISOString(), to: new Date(to).toISOString()
        }));
      }
      if (req.method === 'GET' && ['/', '/ops', '/openapi.json'].includes(pathname)) {
        const schema = pathname === '/openapi.json';
        res.writeHead(200, { 'content-type': schema ? 'application/json' : 'text/html; charset=utf-8' });
        return res.end(schema ? openapi : dashboard);
      }
      if (req.method === 'POST' && pathname === '/api/eval/setup') return await setup(req, res);
      if (!(isCatalog || isOrder || isReserve || isCheckout || isWebhook)) {
        return send(res, 404, { error: 'Not found' });
      }

      const user = isOrder || isReserve || isCheckout ? users.identify(req.headers.authorization) : undefined;
      if ((isOrder || isReserve || isCheckout) && !user) throw new RequestError(401, 'Invalid user token');
      let body = req.method === 'POST' ? await readBody(req) : undefined;
      if (isReserve) {
        const input = parseJson(body) ?? {};
        const store_id = normalizeId(input.store_id);
        const product_id = normalizeId(input.product_id);
        if (!store_id || !product_id) throw new RequestError(400, 'Invalid store or product');
        body = JSON.stringify({ store_id, product_id, qty: input.qty });
      }
      if (isReserve || isCheckout) release = await admit(user, disconnect.signal);

      const base = isCatalog ? catalog : isReserve ? inventory : checkout;
      const token = isReserve ? inventoryToken : isOrder || isCheckout ? checkoutToken : undefined;
      const reply = await forward(base, pathname, { req, body, token, user, signal: disconnect.signal });
      if (reply.status >= 400) {
        // Retain only known classifications, never user content or request bodies.
        res.failureCause = reply.status === 503 ? 'downstream-unavailable'
          : reply.status === 409 ? 'state-conflict' : 'downstream-rejected';
      }
      res.writeHead(reply.status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        ...(reply.retry ? { 'retry-after': reply.retry } : {})
      });
      res.end(reply.raw);
    } catch (error) {
      res.failureCause = error.status === 429 ? 'admission-limited'
        : error.status === 503 ? 'service-unavailable' : error.status === 401 ? 'auth-rejected' : 'request-error';
      if (!res.destroyed) {
        if (error.status === 429) res.setHeader('retry-after', '1');
        sendError(res, error);
      }
    } finally {
      release?.();
    }
  });
  server.once('close', () => users.close());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createGateway({
    inventory: process.env.BLINKUT_INVENTORY_URL ?? 'http://127.0.0.1:3000',
    checkout: process.env.BLINKUT_CHECKOUT_URL ?? 'http://127.0.0.1:3001',
    catalog: process.env.BLINKUT_CATALOG_URL ?? 'http://127.0.0.1:3002',
    inventoryToken: process.env.BLINKUT_INVENTORY_TOKEN,
    checkoutToken: process.env.BLINKUT_CHECKOUT_TOKEN,
    path: process.env.BLINKUT_USERS_DB_PATH ?? 'users.sqlite',
    evalEnabled: process.env.BLINKUT_EVAL_ENABLED === '1',
    evalKey: process.env.BLINKUT_EVAL_KEY,
    concurrency: Number(process.env.BLINKUT_FLASH_CONCURRENCY ?? 24),
    waiting: Number(process.env.BLINKUT_FLASH_WAITING ?? 100),
    perMinute: Number(process.env.BLINKUT_FLASH_PER_MINUTE ?? 120)
  });
  server.listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
}
