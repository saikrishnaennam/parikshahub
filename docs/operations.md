# ParikshaHub Operations & Capacity Runbook

## 1. Peak Scale Math

### A. Admit Card Release (9 Lakh Downloads in 48 Hours)
- **PDF Size:** ~30 KB per generated PDF -> `900,000 × 30 KB ≈ 27 GB` in MinIO (`admit-cards` bucket).
- **Worker Drain Rate:** At ~50 PDFs/sec per `allocation-worker` (CPU + MinIO PUT + Redis SET), 1 worker drains 9L in ~5 hours; **6 workers** drain 9L in **~50 minutes**.
- **Download Traffic:** 9L downloads / 48 hrs ≈ **5.2 req/sec avg**, peaking at **~150 req/sec** in the first hour. Served via Redis status read model + MinIO presigned/CDN reads.

### B. Result Day (20 Lakh Lookups in First Hour)
- **Lookup Rate:** `2,000,000 / 3,600s ≈ 556 req/sec` average, with **2,000–3,000 req/sec** burst in the first 5 minutes after the announced minute.
- **Redis Memory:** `900,000 × ~600 bytes/result ≈ 540 MB` total RAM. Fits comfortably in a single `2 GB` Redis instance with AOF persistence.
- **Read Isolation:** `GET /results/lookup/:rollNo` reads **only** from Redis. Zero PostgreSQL queries occur on the hot path, so `scoring-result` DB or `scoring-worker` can be stopped without affecting lookups.

### C. Notification Dispatch (9 Lakh Notifications)
- **SMS Vendor Ceiling:** Hard cap of **100 msg/sec** enforced by Redis sliding-window rate limiter (`acquireSmsRateLimitSlot`).
- **Drain Time:** `900,000 / 100 = 9,000s` (2.5 hours). The ~2% silent drops (18,000 candidates) are caught via DLR polling and immediately routed to WhatsApp.
- **Mitigation for 30-min SLA:** To meet a strict 30-minute SLA for 9L candidates (`500 msg/sec`), either procure 5x SMS vendor throughput (500/sec) or split 80% of traffic onto WhatsApp Business API at publication time.

---

## 2. What Breaks First & Bottlenecks

1. **External SMS Vendor Cap (100/sec):** First operational bottleneck; absorbed safely by RabbitMQ queue depth (`notification.candidate-dispatch`) without dropping messages or triggering 429s.
2. **PostgreSQL Connection Pool on Bulk Scoring:** Mitigated by keeping `PG_POOL_MAX=20` per service and using `FOR UPDATE SKIP LOCKED` in outbox relays.
3. **MinIO Disk I/O during 9L PDF Generation:** Mitigated by scaling `allocation-worker` horizontally and using SSD-backed object storage.

---

## 3. Monitoring & Alerts

| Metric | Threshold | Action |
| :--- | :--- | :--- |
| `outbox_events` unpublished age | `> 30s` | Check RabbitMQ connectivity & relay logs |
| `*.dlq` message count | `> 0` | Inspect `x-last-error` header; replay after downstream recovery |
| `omr_sheets` `CORRUPT` count | `> 0` | Alert Scanning Hub operator with `rollNo` & `sheetObjectKey` |
| Redis memory usage | `> 80%` | Scale Redis memory or enable read replicas |
| Result lookup `5xx` rate | `> 0.1%` | Scale stateless `scoring-result-service` API pods |

---

## 4. Rough Monthly Cloud Cost Estimate (AWS / GCP Equivalent)

| Component | Sizing | Est. Monthly Cost (USD) |
| :--- | :--- | :--- |
| Compute (5 APIs + 6 Workers) | 4x `c6i.large` (autoscaled during exam week) | $240 |
| Managed PostgreSQL (4 DBs) | `db.r6g.large` Multi-AZ (100 GB GP3) | $260 |
| Managed Redis 7 | `cache.r6g.large` (13 GB RAM) | $140 |
| Managed RabbitMQ | `mq.m5.large` | $120 |
| Object Storage (MinIO / S3) | ~100 GB (Photos, PDFs, 9L OMR sheets) + transfer | $25 |
| **Total** | | **~$785 / month** |
