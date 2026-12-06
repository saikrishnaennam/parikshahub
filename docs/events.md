# ParikshaHub Event & Queue Catalog

All domain events are persisted via the **Transactional Outbox** (`outbox_events` table) in the same ACID PostgreSQL transaction as the state change, then relayed to the RabbitMQ topic exchange `pariksha.events`.

## 1. Event Envelope

```json
{
  "eventId": "uuid",
  "eventType": "string",
  "schemaVersion": "v1 | v2",
  "correlationId": "uuid",
  "occurredAt": "ISO-8601",
  "producer": "service-name",
  "payload": {}
}
```

## 2. Event & Queue Matrix

| Routing Key | Event Type | Versions | Producer | Consumer Queue | Max Priority |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `identity.applicant.registered` | `ApplicantRegistered` | `v1` | `identity-payment` | `allocation.candidate-sync`, `scoring.candidate-sync`, `notification.candidate-dispatch` | 5 |
| `identity.payment.exam_fee_paid` | `ExamFeePaid` | `v1` | `identity-payment` | `allocation.candidate-sync` | 5 |
| `identity.payment.objection_fee_paid` | `ObjectionFeePaid` | `v1` | `identity-payment` | `scoring.candidate-sync` | 5 |
| `identity.applicant.photo_updated` | `CandidatePhotoUpdated` | `v1`, `v2` | `identity-payment` | `allocation.candidate-sync` | **10** |
| `allocation.admit_card.generate` | `AdmitCardRequested` | `v1` | `allocation-admit` | `allocation.admit_card.generate` | **10** (bulk=1, urgent=10) |
| `allocation.seat.assigned` | `SeatAllocated` | `v1` | `allocation-admit` | `scoring.candidate-sync` | 5 |
| `allocation.candidate.reallocated` | `CandidateReallocated` | `v1` | `allocation-admit` | `notification.candidate-dispatch` | 10 |
| `scoring.sheet.ingested` | `OmrSheetIngested` | `v1` | `scoring-result` | `scoring.sheet.evaluate` | 5 |
| `scoring.sheet.corrupt` | `CorruptSheetDetected` | `v1` | `scoring-result` | Alerting / Ops | 8 |
| `scoring.objection.upheld` | `ObjectionUpheld` | `v1` | `scoring-result` | `identity-payment.objection-refunds` | 8 |
| `scoring.result.published` | `ResultPublished` | `v1`, `v2` | `scoring-result` | `notification.candidate-dispatch` | 8 |
| `scoring.department.selection_updated` | `DepartmentSelectionUpdated` | `v1` | `scoring-result` | `notification.department-webhooks` | 8 |

## 3. Schema Evolution (`v1` -> `v2`)

`packages/shared/src/events.ts` implements `upcastEvent(event)` as a tolerant reader:
- `CandidatePhotoUpdated` (`v1` used `photoUrl`; `v2` uses `photoObjectKey`, `photoSha256`, `priority: 10`).
- `ResultPublished` (`v1` omitted `reason` and `affectedCandidatesCount`; `v2` includes both).

## 4. Retry & Dead-Letter Exchange (DLX) Rules

- Every queue `<Q>` is paired with `<Q>.retry` (TTL `3000ms` or `2000ms`, dead-lettering back to `<Q>.requeue`) and `<Q>.dlq`.
- Failed messages increment `x-retry-count` header up to `maxRetries` (default 5, dept webhooks 4) before routing to `<Q>.dlq`.
- Consumers guard mutations with `INSERT INTO processed_events (event_id, consumer_group) ON CONFLICT DO NOTHING`.

## 5. Department Webhook HMAC-SHA256 Verification Guide

Every `POST` to a department webhook includes:
- `X-Pariksha-Timestamp`: Unix epoch seconds
- `X-Pariksha-Signature`: hex HMAC-SHA256 of `"${timestamp}.${rawBody}"` using the department's shared secret (`dept_secret_<deptId>`).
- `X-Correlation-ID`: Distributed trace ID.

Verification in Node.js:
```ts
const expected = crypto
  .createHmac('sha256', deptSecret)
  .update(`${req.header('X-Pariksha-Timestamp')}.${JSON.stringify(req.body)}`)
  .digest('hex');
const valid = crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig, 'hex'));
```
