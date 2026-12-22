# Blinkut inventory

This first slice covers inventory reservation, confirmation, release, and expiry. The HTTP service uses Node.js 22.16+ and SQLite in WAL mode. It has no package dependencies. It runs locally with a database file shared by processes on the same host. The project-wide evaluator setup endpoint, client auth, deployment and published events belong to later slices.

## Run on Windows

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

## AI usage log

Codex implemented this first inventory slice and authored and ran its integration tests. Public framework repositories were consulted as references. The implementation was written for Blinkut.
