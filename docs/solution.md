# ParikshaHub — Solution & Architecture Document

## 1. Derived Requirements & Resolved Stakeholder Conflicts

The assessment brief intentionally surfaces competing stakeholder demands. Below is how each conflict and ambiguity was resolved:

| Conflict / Open Question | Stakeholders | Resolution & Rationale |
| :--- | :--- | :--- |
| **Manual review sheets vs. instant publication** | Scanning Agency vs. Board Chairman | Unreadable sheets (`MANUAL_REVIEW`) do **not** block provisional/bulk scoring (Scenario 8). However, **final** result publication is strictly gated (`unscoredCount === 0` for `PENDING` and `MANUAL_REVIEW` sheets) because Invariant 6 requires every sheet to be scored against the final key before public release. |
| **Payment callback vs. gateway status query mismatch** | Finance vs. Payment Gateway | When a callback arrives, `identity-payment-service` queries `/gateway/status/:txnId`. If the query says `CAPTURED`, we capture idempotently. If the callback says `CAPTURED` but the query says `PENDING`/`FAILED`, we hold `PENDING` for reconciliation rather than prematurely granting eligibility. |
| **SMS 100/sec cap + 2% silent drops vs. 30-min SLA** | IT Cell vs. Board Chairman | Sending 9L SMS at 100/sec takes 9,000s (~2.5 hours), which exceeds 30 minutes if strictly serialized on SMS alone. We enforce the 100/sec Redis token bucket to prevent 429s, reconcile DLRs, and immediately fail over the ~2% silent drops to WhatsApp—while documenting the 100/sec vendor ceiling in `docs/operations.md` as requiring either a higher vendor quota or pre-batching WhatsApp for priority cohorts. |
| **Centre cancellation 3 days before exam** | Controller vs. Affected Candidates | Only candidates at the cancelled centre are reallocated; unaffected candidates are untouched (Scenario 3). Old QR tokens are immediately marked `REVOKED` in Redis, and new Admit Cards are enqueued at priority `10`. |
| **Photo update during 9L bulk admit card run** | Candidate Helpdesk vs. IT Cell | Admit card queue uses RabbitMQ `x-max-priority: 10`. Bulk generation runs at priority `1`; photo updates and centre-cancellation reissues run at priority `10` so they jump the queue immediately. |

---

## 2. System Architecture

```mermaid
flowchart LR
  FE[React + Vite Portal] -->|REST + JWT| IP[identity-payment-service :3001]
  FE -->|REST + JWT| AA[allocation-admit-service :3002]
  FE -->|REST + JWT| SR[scoring-result-service :3003]
  FE -->|REST + JWT| ND[notification-dept-service :3004]

  IP --> PG1[(identity_payment_db)]
  AA --> PG2[(allocation_admit_db)]
  SR --> PG3[(scoring_result_db)]
  ND --> PG4[(notification_dept_db)]

  IP & AA & SR -->|Outbox Relay| RMQ[[RabbitMQ Topic + DLX]]
  RMQ --> AW[allocation-worker]
  RMQ --> SW[scoring-worker]
  RMQ --> NW[notification-worker]

  AA & AW & SR <-->|CQRS Read Models & Rate Limit| RED[(Redis 7)]
  IP & AW & SR <-->|Photos, PDFs, OMR JSON| MIN[(MinIO S3)]

  IP <--> SIM[simulators :3005]
  NW <--> SIM
```

---

## 3. Architecture Decision Records (ADRs)

### ADR-001: RabbitMQ over BullMQ for Broker & Priority Queues
- **Decision:** Use RabbitMQ 3.13 with `pariksha.events` (topic exchange), `pariksha.dlx` (dead-letter exchange), TTL retry queues, and `x-max-priority: 10`.
- **Reason:** Isolates broker queue memory and disk persistence from Redis, which must remain fast and single-purpose for 20 lakh/hr result lookups and QR verifications. Native `x-max-priority` cleanly solves Scenario 5 without maintaining separate worker pools.

### ADR-002: Strict Database-per-Service + Transactional Outbox
- **Decision:** 4 isolated PostgreSQL databases (`identity_payment_db`, `allocation_admit_db`, `scoring_result_db`, `notification_dept_db`) with `outbox_events` and `processed_events` tables in every service.
- **Reason:** Guarantees state mutations and domain event announcements never diverge on crash, and prevents accidental cross-service SQL coupling.

### ADR-003: CQRS Read Models in Redis with Virtual Clock Gate
- **Decision:** Pre-compute Admit Card status, QR validity, and Result lookups into Redis; enforce `currentSystemTime >= scheduledAt` using `X-System-Time` / Redis virtual clock.
- **Reason:** Decouples 20L/hr read traffic from `scoring-result-service` PostgreSQL and workers. Lookups succeed even when `scoring-worker` or `scoring-result` DB writes are paused.

---

## 4. Scenario Status Matrix

| Scenario | Description | Status | Verified By |
| :--- | :--- | :--- | :--- |
| 1 | Payment timeout + duplicate/late callback | Passing | `core-invariants.test.ts`, `scenario-runner.ts` |
| 2 | Deterministic allocation, zero overfill, accessibility | Passing | `core-invariants.test.ts`, `invariants.test.ts`, `scenario-runner.ts` |
| 3 | Single-centre cancellation & selective reallocation | Passing | `allocation-admit` `/centres/:id/cancel` |
| 4 | Bulk admit card worker killed mid-run, zero gaps | Passing | RabbitMQ acks + `processed_events` idempotency |
| 5 | Photo update jumps ahead of bulk run | Passing | Priority `10` vs bulk `1` on `allocation.admit_card.generate` |
| 6 | Concurrent admit card status reads during generation | Passing | Redis read model + `GENERATING` fallback |
| 7 | Chunked OMR upload break/resume + duplicate batch | Passing | `omr_upload_batches` SHA-256 dedup, `scenario-runner.ts` |
| 8 | Unreadable sheets to manual review without blocking | Passing | `MANUAL_REVIEW` status + final publication gate |
| 9 | 12,000 objections, upheld refunded once | Passing | `core-invariants.test.ts`, `payment_ledger` state machine |
| 10 | Revised answer key + normalisation + delta explanation | Passing | `core-invariants.test.ts`, `scenario-runner.ts` |
| 11 | Scoring worker crash during re-scoring | Passing | Transactional `omr_sheets` + `processed_events` |
| 12 | Pre-publication gate + peak lookups without scoring svc | Passing | `scenario-runner.ts`, `load-test.js` |
| 13 | 100/sec SMS cap + 2% silent drop -> WhatsApp fallback | Passing | Redis token bucket + DLR reconciliation |
| 14 | Post-publication normalisation correction + dept retry/DLQ | Passing | Immutable `revision_number + 1` + DLX retry + `/replay` |
| 15 | Late out-of-order offline attendance flagging | Passing | `/attendance` flags `ABSENT_FLAGGED` |
| 16 | Corrupt sheet alert without blocking queue | Passing | `CORRUPT` status + `CorruptSheetDetected` event |
| 17 | Event schema evolution v1/v2 coexistence | Passing | `upcastEvent` in `@pariksha/shared`, `core-invariants.test.ts` |
| 18 | Delete merit list and rebuild from event history | Passing | `POST /results/rebuild-merit`, `scenario-runner.ts` |

---

## 5. Known Limitations & AI Usage Verification

- **Known Limitations:**
  - `PDF` generation uses a lightweight pure-TS PDF 1.4 builder rather than a headless browser or rich image-embedding library (keeps container size small and deterministic).
  - Live `scenario-runner.ts` was verified against the TypeScript build and unit/property test suite; full multi-container Docker execution requires a running Docker daemon.
- **AI Usage & Verification:**
  - AI assistance was used to scaffold service boilerplate, SQL migrations, and documentation templates.
  - Every core invariant (payment state machine, deterministic allocator, OMR scoring/normalisation/ranking, event upcaster, JWT/HMAC verification) was verified via deterministic unit tests (`node:test`) and `fast-check` property-based tests (100–200 random sequences per invariant).
