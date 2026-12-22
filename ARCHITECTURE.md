# Blinkut architecture

```mermaid
flowchart LR
  User --> Gateway
  Gateway -->|Token auth and flash admission| Inventory
  Gateway --> Checkout
  Gateway --> Catalog
  Checkout -->|Confirm or release| Inventory
  Mock[Mock provider] -->|Signed payment webhook| Checkout
  Inventory -->|Same transaction| Outbox[(Inventory outbox)]
  Outbox --> Publisher --> Redis[(Redis Streams)]
  Redis --> Catalog
  Redis --> Notifications[Mock notification worker]
  Gateway --> Ops[Dashboard and MCP diagnostics]
```

## Data model

| Owner | Records |
| --- | --- |
| Inventory | Stock keyed by store and product, reservations with expiry, reservation ownership, sequential outbox |
| Checkout | Orders keyed by order ID with globally unique reservation ID and user-scoped idempotency key, payment deadlines and persisted next action |
| Catalog | Store/product availability snapshot and sequence, event inbox, Redis offset |
| Notifications | Event ID and reservation outcome recorded in a mock delivery sink, with independent stream offset |
| Gateway | Hashed evaluator bearer tokens, fixed-window counters, waiting room, recent request telemetry |

## Consistency and recovery

Inventory changes are strongly consistent per database. A guarded decrement, reservation and outbox write occur in one transaction. Confirmation, release and expiration compete for the same held reservation. The first terminal transition wins. Availability reaches catalog and notifications asynchronously.

Checkout stores the next action before calling inventory. If confirmation or release succeeds and its reply is lost, the worker repeats it and inventory returns its existing terminal state. The checkout row advances after the inventory reply. Payment handlers verify the HMAC over the raw body, reject signatures outside the timestamp window, and use a single guarded state update to settle the race with timeout. The mock provider persists the delivery schedule in the order row. A callback after deadline cannot reopen an order.

The publisher uses ordered Redis IDs derived from the immutable outbox sequence. Consumers commit business state and their offset together. The catalog also records event IDs and per-product versions, so duplicates and older snapshots cannot regress availability. The publisher appends a baseline for stock that existed before availability snapshots were introduced. A new projection can replay the retained stream without reading inventory.

## Contracts and trade-offs

The public HTTP contract is documented in `openapi.json`. Redis messages carry an event ID, event type, inventory sequence, and JSON payload. Seed events carry store, product, and available count. Hold and terminal events include the reservation ID, quantity, status, expiry, store, product, and resulting available count.

Separate Node processes and SQLite WAL simplify a single-host deployment. SQLite serializes writers, so a heavily contested flash item and then the host-wide write lock limit throughput. The gateway caps flash work before it reaches that lock and keeps reads on the catalog path. A multi-host version would need a networked transactional store, coordinated admission, and monitoring that persists beyond a process restart. Redis history is retained to enable complete replay, so disk usage grows over time. Payments and notifications use local mocks.
