# Blinkut inventory

Blinkut currently includes inventory, checkout, and an event-driven catalog. The services use Node.js 22.16+ and SQLite in WAL mode. The publisher and catalog use Redis Streams. This version targets same-host development.

## Run the full stack

Install Node.js 22.16+, Redis 7+, and dependencies with `npm ci`. Copy `.env.example` to `.env` and set independent inventory and checkout service tokens and a payment webhook secret. The evaluator's designated webhook secret belongs in the deployment environment.

With Docker and Compose installed, run `docker compose up --build -d`. The gateway is at `http://127.0.0.1:8080`. With an existing local Redis server, start the processes directly with `node --env-file=.env app.js`. Set `BLINKUT_REDIS_URL` if Redis uses another address. The data directory defaults to `data/`.

- `/openapi.json` contains the public API contract.
- `/ops` displays request rate, error rate, status counts, and latency.
- `/ops/diagnose?from=<ISO timestamp>&to=<ISO timestamp>` reports checkout status and cause counts for an interval.
- Start `node ops-mcp.js` in an MCP client over stdio. Set `BLINKUT_OPS_URL` to the gateway URL and call `why_checkout_errors_spiked` with a dated interval and timezone. Diagnostics use the bounded recent gateway history. Structured per-service logs go to stdout when `BLINKUT_LOG_REQUESTS=1`.

## Evaluation and test users

On the evaluation deployment, set `BLINKUT_EVAL_ENABLED=1` and use a fresh store/product pair per run. `POST /api/eval/setup` accepts JSON `{"store_id":"demo-store","product_id":"festival-item","stock":10,"users":2}` and returns `{"users":[{"id":"…","token":"…"}]}`. Send an issued token as `Authorization: Bearer <token>` on reservation, checkout, and order lookup. These are the test logins. Send `Content-Type: application/json`, and use a new `Idempotency-Key` for each new checkout. Use the same key to retry. An optional `BLINKUT_EVAL_KEY` protects setup where the evaluator supports a setup bearer key. The setup route is disabled by default.

The built gateway exposes all five required application endpoints and the fixture endpoint. A bounded per-user rate limit, active-request limit, and FIFO waiting room apply to reservations and checkout. Requests beyond the limit receive `429` with `Retry-After`. Catalog reads bypass this waiting room and use their last local projection during upstream outages.

## Verification and hosting

- Run `npm test` with `BLINKUT_TEST_REDIS_URL` set to a disposable Redis instance for the complete suite.
- Run `k6 run load-test.k6.js` against an evaluation-enabled stack. Set `BLINKUT_BASE_URL` and, when configured, `BLINKUT_EVAL_KEY`. Defaults are 100 attempts, 50 virtual users and 10 units. The report includes request rate, p95, unexpected errors, sold-out responses, shed requests, and oversell count.
- For a public evaluation link, deploy Compose on a host with persistent volumes and put an HTTPS reverse proxy in front of gateway port 8080. Keep Redis and the internal service ports private. Configure health checks at `/health`, set the evaluation environment, rerun k6 against that URL, and retain the deployment through the portal's uptime deadline.
- Current boundaries include one host, mock payment and notification delivery, bounded in-memory admission counters and recent ops history. The shipping notes in `SUBMISSION.md` record what was exercised locally.


## Run the inventory service by itself

```powershell
$env:BLINKUT_INVENTORY_TOKEN = [guid]::NewGuid().ToString()
node seed.js store-1 flash-1 10
node server.js
```

Seed a store and product once. The command rejects duplicates so it cannot reset available stock while reservations exist. Set `BLINKUT_DB_PATH` to use a different database. The default reservation TTL is five minutes. Override it with `BLINKUT_TTL_MS`. The service listens on loopback, port 3000 by default.

From another shell with the same token, call the service.

```powershell
Invoke-RestMethod http://127.0.0.1:3000/api/cart/reserve -Method Post `
  -Headers @{ Authorization = "Bearer $env:BLINKUT_INVENTORY_TOKEN" } `
  -ContentType 'application/json' -Body '{"store_id":"store-1","product_id":"flash-1","qty":1}'
```

| Method and route | Behavior |
| --- | --- |
| GET `/health` | Process liveness |
| POST `/api/cart/reserve` | Takes `store_id`, `product_id` and `qty`. Returns 201 with `reservation_id`, or 409 when stock is unavailable. |
| POST `/internal/reservations/:id/confirm` | Confirms a live hold. |
| POST `/internal/reservations/:id/release` | Releases a live hold and restores stock. |

Write routes require a service bearer token. An exact repeat of a successful confirm or release returns 200. An incompatible terminal state returns 409 and an unknown reservation returns 404. Database write-lock exhaustion returns 429 with `Retry-After: 1`.

## Correctness and tests

```powershell
node --test
```

The concurrency test starts four independent HTTP processes against one database file and sends 100 requests for 10 units. It checks for 10 unique holds, 90 sold-out responses, zero remaining units and one outbox event per hold. It then races confirmation against release and checks that retrying the winning operation causes no additional stock movement or event. A second test verifies that a late confirmation expires a hold and restores its stock once.

An inventory transaction holds SQLite's write lock from `BEGIN IMMEDIATE` through commit. The guarded decrement succeeds only while a store and product have enough units. The reservation and corresponding outbox row commit with the decrement. Terminal transitions use the same write lock, so confirmation, release and expiry cannot each act on the same hold. The expiry sweep processes at most 100 due holds per transaction.

Outbox events use `inventory.reservation.held`, `confirmed`, `released`, and `expired` under the same `inventory.reservation.` prefix. Each row contains a monotonic `sequence`, UUID `event_id`, `type` and JSON `payload`. The payload is the reservation snapshot with `id`, `store_id`, `product_id`, `qty`, `status`, and `expires_at` in Unix milliseconds.

SQLite serializes writes across products, which makes this version suitable for local correctness testing. A multi-host deployment and festival-scale performance need their own database design and load test.

## Checkout and mock payments

Run checkout in a second terminal while inventory is running. Give both processes the same inventory token. The checkout token protects the order API and the webhook secret authenticates the mock provider.

```powershell
$env:BLINKUT_INVENTORY_TOKEN = '<same value as the inventory process>'
$env:BLINKUT_CHECKOUT_TOKEN = [guid]::NewGuid().ToString()
$env:BLINKUT_WEBHOOK_SECRET = [guid]::NewGuid().ToString()
node checkout-server.js
```

Checkout listens on loopback port 3001 and persists orders in `checkout.sqlite`. Override these defaults with `CHECKOUT_PORT` and `BLINKUT_CHECKOUT_DB_PATH`. Set `BLINKUT_INVENTORY_URL` if inventory uses a different loopback port.

| Method and route | Behavior |
| --- | --- |
| POST `/api/checkout` | Requires `Authorization: Bearer <checkout token>`, `Idempotency-Key`, and JSON `{"reservation_id":"..."}`. Returns 201 with `id` and `status` on creation. The same key and reservation return the same order with its current status and HTTP 200. Conflicting reuse of a key or reservation returns 409. |
| GET `/api/orders/:id` | Requires the checkout bearer token. Returns the order ID and status. |
| POST `/api/payments/webhook` | Accepts JSON `{"order_id":"...","status":"succeeded"}` or `"failed"` with a valid `X-Signature`. |

The mock outcome is selected when an order is created. Set `BLINKUT_MOCK_OUTCOME` to `succeeded` (default), `failed`, or `timeout`. The timeout option simulates a provider that sends no webhook. Set `BLINKUT_MOCK_DELAY_MS` to change the default 750 ms delay and `BLINKUT_CHECKOUT_TIMEOUT_MS` to change the default 30-second deadline. Checkout also caps the deadline at the reservation expiry.

The signature format is `t=<unix seconds>,v1=<hex HMAC-SHA256>` over the timestamp, a period, and the raw request body. The server rejects a mismatch or a timestamp outside a five-minute window. Supply the evaluator's designated secret through `BLINKUT_WEBHOOK_SECRET` when wiring an evaluation deployment.

The first accepted payment result before the deadline moves the order from `PENDING` into durable `CONFIRMING` or `RELEASING` work. Timeout also enters `RELEASING`. A worker retries the corresponding idempotent inventory operation and then records `CONFIRMED`, `FAILED`, or `TIMED_OUT`. Duplicate or late webhooks cannot reopen an order. The mock moves no funds. Checkout trusts the internal gateway credential and enforces ownership on public orders.

The checkout integration tests run both services on loopback and cover successful, failed, and timed-out payments, concurrent duplicate checkout, signature verification, late webhook delivery, and restart recovery.


## Event-driven catalog

The catalog serves `GET /api/stores/:storeId/products` with a JSON object containing a `products` array of `{ "product_id": "...", "available": 5 }` entries. It reads a local SQLite projection and caches serialized responses per store. It does not call inventory on the request path.

Install the Redis client with `npm ci` and run a Redis Streams server on localhost. Keep the stream untrimmed for full replay and enable Redis persistence for durable history. Redis 7+ is recommended for deployment. For a disposable local instance with Docker:

```powershell
docker run --rm -p 127.0.0.1:6379:6379 redis:7 redis-server --appendonly yes
```

Run the publisher and catalog in separate terminals. Set `BLINKUT_DB_PATH` in the publisher terminal if inventory uses a custom database path.

```powershell
node publisher.js
```

```powershell
node catalog-server.js
```

```powershell
Invoke-RestMethod http://127.0.0.1:3002/api/stores/store-1/products
```

Both processes accept `BLINKUT_REDIS_URL` and `BLINKUT_INVENTORY_STREAM`. The default stream is `blinkut:inventory:v1`. Use one stream per inventory database. The catalog defaults to `catalog.sqlite` and port 3002. Override them with `BLINKUT_CATALOG_DB_PATH` and `CATALOG_PORT`.

The publisher reads committed SQLite outbox rows in sequence and appends each as a Redis Stream entry with ID `<outbox sequence>-0`. The `event` field contains the JSON envelope `{sequence, event_id, type, payload}`, where `payload` is a JSON string. The stable stream ID permits verification after a lost publish acknowledgment. The publisher resumes from the stream tail and backfills a snapshot for legacy stock that predates the seeded event.

`inventory.stock.seeded` carries `store_id`, `product_id`, and `available`. Reservation events carry the reservation snapshot described above plus the same absolute `available` quantity. The catalog commits its inbox event IDs, projection changes, and stream checkpoint together. A sequence guard keeps an older snapshot from replacing a newer one. A changed product invalidates its store response. The catalog can serve its last committed data if Redis or inventory is unavailable.

To replay without touching the running projection, start a second catalog against the same stream with a fresh `BLINKUT_CATALOG_DB_PATH` and a different `CATALOG_PORT`. It reads from the beginning. Wait for it to catch up before switching traffic.

To run the broker integration test, set `BLINKUT_TEST_REDIS_URL` to a disposable Redis instance and run `npm test`. The test uses its own stream and verifies concurrent publication, duplicate delivery, cached availability changes, replay into an empty projection, and serving the projection after the broker connection closes.


## AI usage log

Codex implemented the inventory, checkout, catalog, evaluator gateway, notification worker, and operations tooling and authored and ran their integration tests. Public framework repositories were consulted as references. The implementation was written for Blinkut.
