# ParikshaHub — Saptagiri State Recruitment Board Platform

A fault-tolerant, event-driven recruitment exam platform taking ~9 lakh applicants from registration and fee payment through deterministic centre allocation, admit card generation, resumable OMR scanning, versioned answer key scoring, shift normalisation, result publication, and multi-channel notifications.

---

## One-Command Setup (Fresh Clone)

**Prerequisites:** Docker & Docker Compose (or Node.js 22+ for local unit/property tests).

```bash
git clone <your-repo-url> parikshahub
cd parikshahub
docker-compose up --build -d
```

This starts:
- **PostgreSQL 16** (4 isolated databases: `identity_payment_db`, `allocation_admit_db`, `scoring_result_db`, `notification_dept_db`)
- **Redis 7** (CQRS read models + virtual clock + distributed SMS rate limiter)
- **RabbitMQ 3.13** (`pariksha.events` topic exchange, `pariksha.dlx` dead-letter exchange, priority queues)
- **MinIO** (S3-compatible object storage: `candidate-photos`, `admit-cards`, `omr-sheets`)
- **5 Services + 3 Worker Pools**: `identity-payment-service` (3001), `allocation-admit-service` (3002), `scoring-result-service` (3003), `notification-dept-service` (3004), `simulators` (3005), plus `allocation-worker`, `scoring-worker`, `notification-worker`
- **Frontend Portal**: `http://localhost:5173`

---

## Running Tests, Scenario Runner & Load Test

```bash
# Install workspace dependencies (for local test runner)
npm install

# Run automated integration + property-based (fast-check) tests
npm test

# Run seeded end-to-end scenarios against the live Docker Compose stack
npm run scenarios -- --seed=42 --scenario=all

# Run result-day peak lookup load test (autocannon)
npm run load-test
```

---

## Scaling Workers & Fault Testing

Scale any worker pool independently without downtime:

```bash
# Scale allocation, scoring, and notification workers
npm run scale-worker

# Kill a worker mid-run (e.g., Scenario 4 / 11) and verify zero gaps/duplicates
docker-compose kill allocation-worker
docker-compose up -d allocation-worker
```

---

## Demo Logins

In the Frontend (`http://localhost:5173`) or via `POST http://localhost:3001/auth/login`:

| Role | `userId` | `role` | `deptId` |
| :--- | :--- | :--- | :--- |
| **Candidate** | `11111111-1111-1111-1111-111111111111` | `candidate` | — |
| **Exam Controller / Admin** | `admin-controller` | `admin` | — |
| **Scanning Hub** | `hub-01` | `hub` | — |
| **Recruiting Department** | `DEPT_01` | `department` | `DEPT_01` |

---

## Documentation Index

- **[docs/solution.md](docs/solution.md)** — Derived requirements, resolved stakeholder conflicts, Mermaid architecture, ADRs, scenario matrix, limitations, and AI verification notes.
- **[docs/openapi.yaml](docs/openapi.yaml)** — OpenAPI 3.1 specification for all public, admin, hub, and department endpoints.
- **[docs/events.md](docs/events.md)** — Event & queue catalog, v1/v2 schemas, DLX/retry rules, and HMAC-SHA256 webhook verification guide.
- **[docs/operations.md](docs/operations.md)** — Capacity math for 9L admit cards and 20L/hr result lookups, bottlenecks, queue drain rates, alerts, and monthly cloud cost estimate.

## Links

- **Live URL:** https://28a72ff224bda6.app.lhr.life
- **Walkthrough Video:** `<GOOGLE_DRIVE_OR_LOOM_URL>`
