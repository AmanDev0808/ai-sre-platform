# AI SRE Platform — Autonomous Incident Triage & Remediation

A microservices-based simulated e-commerce platform built with Node.js, Express, MongoDB, Prometheus metrics, and structured Pino logging as the monitored production foundation for an Autonomous Incident Triage & Remediation (AI SRE) system.

---

## Architecture

![AI SRE Platform Implemented Architecture](docs/architecture.jpg)

### Implemented Services

| Service | Port | Default MongoDB | Responsibilities |
| --- | --- | --- | --- |
| **User Service** (`services/user-service`) | `3001` | `ai_sre_users` | User CRUD, email normalization, duplicate email detection (`409`), Zod validation, `/health`, `/metrics` |
| **Product Service** (`services/product-service`) | `3002` | `products_db` | Product catalog CRUD, filtering/pagination, atomic conditional stock updates (`increment`, `decrement`, `set`), `/health`, `/metrics` |
| **Order Service** (`services/order-service`) | `5003` | `orders_db` | Idempotent order creation (`Idempotency-Key` + SHA-256 payload hash), authoritative pricing via `product-service`, sequential stock reservation with compensating rollback, order state machine, `/health`, `/metrics` |

---

## What Has Been Implemented

### 1. Microservices & API Contracts (Phase 1.1 – 1.3)

- **Clean Layered Structure**: Each service separates Express wiring (`src/app.js`), process lifecycle (`src/server.js`), environment validation (`src/config/env.js`), MongoDB connection (`src/config/db.js`), middleware (`src/middleware/`), Mongoose models (`src/models/`), and routes (`src/routes/`). `order-service` additionally separates business orchestration (`src/services/order.service.js`) and HTTP integration (`src/clients/productClient.js`).
- **Health & Readiness Endpoints**: `GET /health` returns `200` (`status: "ok"`) when Mongoose reports `connected`, or `503` (`status: "degraded"`) otherwise.
- **Request Validation & Uniform Error Envelope**: Zod middleware (`src/middleware/validate.js`) validates `params`, `query`, `body`, and `headers`. Centralized error handling (`src/middleware/errorHandler.js`) maps operational, validation, malformed JSON, duplicate key (`11000`), and `CastError` failures to:
  ```json
  {
    "error": {
      "code": "ERROR_CODE",
      "message": "Human-readable message",
      "requestId": "uuid-or-forwarded-id"
    }
  }
  ```
- **Inter-Service Reliability (`order-service` → `product-service`)**:
  - `productClient.js` uses native `fetch` with `AbortSignal.timeout(PRODUCT_SERVICE_TIMEOUT_MS)`, forwards `X-Request-Id`, validates upstream JSON responses with Zod, and maps failures to `404`, `409`, `502` (`UPSTREAM_UNAVAILABLE` / `UPSTREAM_INVALID_RESPONSE` / `UPSTREAM_BAD_REQUEST`), or `504` (`UPSTREAM_TIMEOUT`).
  - `order.service.js` executes compensating stock increments in reverse reservation order if partial reservation or MongoDB persistence fails.

#### API Endpoints

- **User Service (`:3001`)**: `GET /health`, `GET /metrics`, `POST /api/users`, `GET /api/users`, `GET /api/users/:id`, `PATCH /api/users/:id`, `DELETE /api/users/:id`
- **Product Service (`:3002`)**: `GET /health`, `GET /metrics`, `POST /api/products`, `GET /api/products`, `GET /api/products/:id`, `PATCH /api/products/:id`, `PATCH /api/products/:id/stock`
- **Order Service (`:5003`)**: `GET /health`, `GET /metrics`, `POST /api/orders` (requires `Idempotency-Key`), `GET /api/orders`, `GET /api/orders/user/:userId`, `GET /api/orders/:id`, `PATCH /api/orders/:id/status`

---

### 2. Prometheus Metrics Foundation (Phase 2 — Milestone 2.2)

Each service exposes `GET /metrics` using an isolated `prom-client` `Registry` (`src/config/metrics.js`) with default `{ service }` labels and Node.js runtime metrics (`collectDefaultMetrics`).

#### Shared HTTP & Database Metrics
- `http_requests_total` (`Counter` — `method`, `route`, `status_code`)
- `http_request_duration_seconds` (`Histogram` — `method`, `route`, `status_code`, buckets `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]`)
- `http_in_flight_requests` (`Gauge` — decremented reliably via `finish` and `close` handlers)
- `http_errors_total` (`Counter` — `method`, `route`, `status_code` for `statusCode >= 400`)
- `db_connection_state` (`Gauge` — `0` disconnected, `1` connected, `2` connecting, `3` disconnecting via `bindDbMetrics`)

> **Cardinality & Probe Controls**: Route labels are normalized to Express templates (e.g. `/api/users/:id`, `/api/products/:id/stock`, `/api/orders/user/:userId`) using `resolveRouteLabel` + `captureMatchedBaseUrl`, and unmatched routes map to `"unmatched"`. Raw IDs, URLs, and `Idempotency-Key` values are never used as labels. Both `/metrics` and `/health` are excluded from HTTP request/latency/error/in-flight metrics.

#### Business Metrics
- **User Service**: `user_operations_total` (`operation`: `create|update|delete`, `outcome`: `success|duplicate|not_found|error`)
- **Product Service**: `product_stock_operations_total` (`operation`: `increment|decrement|set`, `outcome`: `success|not_found|insufficient_stock|error`), `product_insufficient_stock_conflicts_total`
- **Order Service**:
  - `order_creation_total` (`outcome`)
  - `order_idempotency_events_total` (`outcome`: `replay|conflict`)
  - `order_status_transitions_total` (`from_status`, `to_status`, `outcome`)
  - `order_stock_rollbacks_total` (`outcome`: `success|failure`)
  - `product_client_requests_total` (`operation`, `outcome`, `status_code`)
  - `product_client_request_duration_seconds` (`operation`, `outcome`)

---

### 3. Structured Log Enrichment (Phase 2 — Milestone 2.3)

All services emit structured JSON logs to `stdout` via `pino` (`src/config/logger.js`):

- **Consistent Envelope**: Every log includes `service`, `environment` (`NODE_ENV`), ISO `time`, and string `level` (`info`, `warn`, `error`, `debug`).
- **Request Correlation**: `requestLogger.js` preserves or generates `X-Request-Id` and logs `requestId`, `method`, normalized `route`, `statusCode`, and `durationMs` (mounted before `express.json()` so malformed JSON errors also retain `requestId` and completion logs).
- **Error Context**: `errorHandler.js` logs `requestId`, `method`, `route`, `statusCode`, `code`, and `errorName`, including `err` stack traces only on `5xx` errors while never exposing stack traces in HTTP responses.
- **Database Lifecycle Logging**: `bindDbLogging` in `src/config/db.js` logs `connecting`, `connected`, `reconnected`, `disconnecting`, `disconnected`, `close`, and `error` (reporting actual `readyState` on errors) plus graceful shutdown logs.
- **Upstream HTTP Logging**: `productClient.js` logs `upstream: "product-service"`, `operation`, `method`, `durationMs`, `statusCode`, `outcome`, and `requestId` across `success`, `upstream_4xx`, `upstream_5xx`, `timeout`, `unavailable`, and `invalid_response`.
- **Sensitive Data Protection**: Pino `redact` masks `authorization`, `x-api-key`, `idempotency-key`, `password`, `passwordHash`, `token`, `accessToken`, `refreshToken`, `idempotencyKey`, `req.body`, and `body` with `[REDACTED]`. Raw request bodies, query strings, MongoDB URIs, and entity IDs are omitted from request/upstream logs.

---

## Repository Structure

```text
ai-sre-platform/
├── .env.example
├── .gitignore
├── README.md
├── docs/
│   └── architecture.jpg
└── services/
    ├── user-service/
    │   ├── Dockerfile
    │   ├── package.json
    │   ├── src/
    │   │   ├── app.js
    │   │   ├── server.js
    │   │   ├── config/        (db.js, env.js, logger.js, metrics.js)
    │   │   ├── middleware/    (errorHandler.js, metricsMiddleware.js, requestLogger.js, validate.js)
    │   │   ├── models/        (user.model.js)
    │   │   └── routes/        (health.routes.js, metrics.routes.js, user.routes.js)
    │   └── tests/             (user.test.js, metrics.test.js, logger.test.js)
    ├── product-service/
    │   ├── Dockerfile
    │   ├── package.json
    │   ├── src/
    │   │   ├── app.js
    │   │   ├── server.js
    │   │   ├── config/        (db.js, env.js, logger.js, metrics.js)
    │   │   ├── middleware/    (errorHandler.js, metricsMiddleware.js, requestLogger.js, validate.js)
    │   │   ├── models/        (product.model.js)
    │   │   └── routes/        (health.routes.js, metrics.routes.js, product.routes.js)
    │   └── tests/             (product.api.test.js, product.model.test.js, metrics.test.js, logger.test.js)
    └── order-service/
        ├── Dockerfile
        ├── package.json
        ├── src/
        │   ├── app.js
        │   ├── server.js
        │   ├── clients/       (productClient.js)
        │   ├── config/        (db.js, env.js, logger.js, metrics.js)
        │   ├── middleware/    (errorHandler.js, metricsMiddleware.js, requestLogger.js, validate.js)
        │   ├── models/        (order.model.js)
        │   ├── routes/        (health.routes.js, metrics.routes.js, order.routes.js)
        │   └── services/      (order.service.js)
        └── tests/             (order.api.test.js, order.model.test.js, productClient.test.js, metrics.test.js, logger.test.js)
```

---

## Configuration

Each service validates its environment on startup via `src/config/env.js` (see root [`.env.example`](.env.example)):

| Variable | Service(s) | Default |
| --- | --- | --- |
| `NODE_ENV` | All | `development` |
| `LOG_LEVEL` | All | `info` |
| `PORT` | User / Product / Order | `3001` / `3002` / `5003` |
| `MONGODB_URI` | User / Product / Order | `mongodb://localhost:27017/{ai_sre_users,products_db,orders_db}` |
| `PRODUCT_SERVICE_URL` | Order Service | `http://localhost:3002` |
| `PRODUCT_SERVICE_TIMEOUT_MS` | Order Service | `3000` |

---

## Running Tests

All automated tests run deterministically with Node.js's built-in test runner (`node --test`) using in-memory model doubles and local HTTP test servers (no live MongoDB or Docker daemon required):

```bash
npm test --prefix services/user-service
npm test --prefix services/product-service
npm test --prefix services/order-service
```

**Latest Verified Results (85 / 85 passing):**
- `user-service`: **26 / 26** passed
- `product-service`: **28 / 28** passed
- `order-service`: **31 / 31** passed

---

## Roadmap & Remaining Work

- **Phase 1 — Milestone 1.4 (Pending)**: Root `docker-compose.yml` and live multi-container integration/persistence verification with MongoDB.
- **Phase 2 — Milestones 2.4 – 2.6 (Planned)**:
  - `2.4`: OpenTelemetry distributed tracing (`trace_id` / `span_id` log correlation + W3C `traceparent` propagation).
  - `2.5`: Observability stack provisioning (Prometheus, Loki, Grafana Alloy, Tempo, Grafana).
  - `2.6`: Grafana RED dashboards and Prometheus alert rules.
- **Phases 3+ (Planned)**: Alert ingestion, incident management, Hybrid RAG runbook retrieval, LangGraph AI investigation agent, human-approved PR remediation, and React dashboard.
