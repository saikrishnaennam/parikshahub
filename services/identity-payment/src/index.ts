import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import {
  BrokerClient,
  BUCKETS,
  correlationMiddleware,
  createDomainEvent,
  createMinioClient,
  createPool,
  createRedisClient,
  ensureBuckets,
  getSystemTime,
  insertOutboxEvent,
  logError,
  logInfo,
  markEventProcessed,
  requireAuth,
  requireSelfOrAdmin,
  runMigrations,
  setVirtualSystemTime,
  signJwt,
  startOutboxRelay,
  withTransaction,
} from '@pariksha/shared';
import { canInitiateRefund, transitionPaymentOnCallback, type LedgerRecord } from './paymentLogic.js';

const SERVICE_NAME = 'identity-payment-service';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function bootstrap() {
  const pool = createPool(
    process.env.DATABASE_URL ?? 'postgres://pariksha:pariksha_secret@localhost:5432/identity_payment_db'
  );
  await runMigrations(pool, path.join(__dirname, '../migrations'));

  const redis = createRedisClient(process.env.REDIS_URL);
  const broker = new BrokerClient(
    process.env.RABBITMQ_URL ?? 'amqp://pariksha:pariksha_secret@localhost:5672',
    SERVICE_NAME
  );

  const minio = createMinioClient();
  try {
    await ensureBuckets(minio);
  } catch (err) {
    logError(SERVICE_NAME, 'MinIO bucket init warning', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const gatewayUrl = process.env.PAYMENT_GATEWAY_URL ?? 'http://localhost:3005/gateway';
  try {
    await broker.connect();
    startOutboxRelay(pool, broker, SERVICE_NAME);

    // Consume ObjectionUpheld events to trigger idempotent refunds (Scenario 9)
    await broker.consume(
      {
        queueName: 'identity-payment.objection-refunds',
        routingKeys: ['scoring.objection.upheld'],
        prefetch: 10,
      },
      async (event) => {
        const payload = event.payload as {
          objectionId: string;
          applicantId: string;
        };
        await withTransaction(pool, async (client) => {
          const fresh = await markEventProcessed(client, event.eventId, 'identity-payment-refunds');
          if (!fresh) return;

          const { rows } = await client.query<{
            id: string;
            applicant_id: string;
            purpose: 'EXAM_FEE' | 'OBJECTION_FEE';
            purpose_ref: string;
            amount_inr: number;
            status: LedgerRecord['status'];
            gateway_txn_id: string;
            refund_id: string | null;
          }>(
            `SELECT * FROM payment_ledger
             WHERE applicant_id = $1 AND purpose = 'OBJECTION_FEE' AND purpose_ref = $2
             FOR UPDATE`,
            [payload.applicantId, payload.objectionId]
          );
          const row = rows[0];
          if (!row) return;

          const record: LedgerRecord = {
            id: row.id,
            applicantId: row.applicant_id,
            purpose: row.purpose,
            purposeRef: row.purpose_ref,
            amountInr: row.amount_inr,
            status: row.status,
            gatewayTxnId: row.gateway_txn_id,
            refundId: row.refund_id,
          };
          if (!canInitiateRefund(record)) return;

          const refundId = `REF-${row.gateway_txn_id}`;
          await fetch(`${gatewayUrl}/refund`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Correlation-ID': event.correlationId },
            body: JSON.stringify({ txnId: row.gateway_txn_id, amountInr: row.amount_inr }),
          });

          await client.query(
            `UPDATE payment_ledger
             SET status = 'REFUNDED', refund_id = $1, updated_at = NOW()
             WHERE id = $2`,
            [refundId, row.id]
          );

          const refundEvent = createDomainEvent(
            'ObjectionRefunded',
            SERVICE_NAME,
            event.correlationId,
            {
              applicantId: payload.applicantId,
              objectionId: payload.objectionId,
              refundId,
              amountInr: row.amount_inr,
            }
          );
          await insertOutboxEvent(client, refundEvent, 'identity.payment.refunded');
        });
      }
    );
  } catch (err) {
    logError(SERVICE_NAME, 'RabbitMQ init warning (HTTP API still starting)', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '5mb' }));
  app.use(correlationMiddleware);

  app.get('/health', async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', service: SERVICE_NAME });
  });

  // Virtual Clock Endpoints (for testing publication deadlines without waiting)
  app.get('/system/time', async (req, res) => {
    const now = await getSystemTime(redis, req);
    res.json({ systemTime: now.toISOString() });
  });

  app.post('/system/time', async (req, res) => {
    const { systemTime } = req.body as { systemTime: string | null };
    await setVirtualSystemTime(redis, systemTime);
    const now = await getSystemTime(redis, req);
    res.json({ systemTime: now.toISOString(), virtual: Boolean(systemTime) });
  });

  // Demo Auth Endpoint
  app.post('/auth/login', (req, res) => {
    const { userId, role, deptId } = req.body as {
      userId: string;
      role: 'candidate' | 'admin' | 'hub' | 'department';
      deptId?: string;
    };
    if (!userId || !role) {
      res.status(400).json({ error: 'userId and role are required' });
      return;
    }
    const token = signJwt({ sub: userId, role, deptId });
    res.json({ token, userId, role, deptId });
  });

  // Register Applicant
  app.post('/applicants', async (req, res) => {
    const body = req.body as {
      id?: string;
      email: string;
      fullName: string;
      dob: string;
      phone: string;
      category?: string;
      feeWaiverEligible?: boolean;
      disabilityGroundFloor?: boolean;
      requiresScribe?: boolean;
      prefDistrict1: string;
      prefDistrict2: string;
      prefDistrict3: string;
      photoBase64?: string;
      appliedAt?: string;
    };

    const applicantId = body.id ?? crypto.randomUUID();
    const photoBuffer = Buffer.from(body.photoBase64 ?? `photo:${applicantId}`, 'utf8');
    const photoSha256 = crypto.createHash('sha256').update(photoBuffer).digest('hex');
    const photoObjectKey = `photos/${applicantId}/v1-${photoSha256.slice(0, 12)}.png`;

    try {
      await minio.putObject(BUCKETS.PHOTOS, photoObjectKey, photoBuffer);
    } catch {
      // Fallback if MinIO is temporarily unavailable during isolated tests
    }

    const feeStatus = body.feeWaiverEligible ? 'WAIVED' : 'PENDING';
    const appliedAt = body.appliedAt ? new Date(body.appliedAt) : await getSystemTime(redis, req);

    try {
      const created = await withTransaction(pool, async (client) => {
        const { rows } = await client.query(
          `INSERT INTO applicants (
            id, email, full_name, dob, phone, category, fee_waiver_eligible,
            disability_ground_floor, requires_scribe, pref_district_1, pref_district_2, pref_district_3,
            photo_object_key, photo_sha256, fee_status, applied_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
          RETURNING *`,
          [
            applicantId,
            body.email,
            body.fullName,
            body.dob,
            body.phone,
            body.category ?? 'GENERAL',
            Boolean(body.feeWaiverEligible),
            Boolean(body.disabilityGroundFloor),
            Boolean(body.requiresScribe),
            body.prefDistrict1,
            body.prefDistrict2,
            body.prefDistrict3,
            photoObjectKey,
            photoSha256,
            feeStatus,
            appliedAt.toISOString(),
          ]
        );

        const event = createDomainEvent('ApplicantRegistered', SERVICE_NAME, req.correlationId, {
          applicantId,
          fullName: body.fullName,
          dob: body.dob,
          phone: body.phone,
          feeStatus,
          disabilityGroundFloor: Boolean(body.disabilityGroundFloor),
          requiresScribe: Boolean(body.requiresScribe),
          prefDistrict1: body.prefDistrict1,
          prefDistrict2: body.prefDistrict2,
          prefDistrict3: body.prefDistrict3,
          photoObjectKey,
          appliedAt: appliedAt.toISOString(),
        });
        await insertOutboxEvent(client, event, 'identity.applicant.registered');
        return rows[0];
      });

      res.status(201).json(created);
    } catch (err: unknown) {
      const pgErr = err as { code?: string; detail?: string };
      if (pgErr.code === '23505') {
        res.status(409).json({ error: 'Applicant ID or email already exists', detail: pgErr.detail });
        return;
      }
      if (pgErr.code === '22P02') {
        res.status(400).json({ error: 'Invalid input format (check UUID/date fields)' });
        return;
      }
      res.status(500).json({ error: 'Failed to register applicant' });
    }
  });

  // View Applicant (Invariant 10: Self or Admin only)
  app.get('/applicants/:applicantId', requireAuth(), requireSelfOrAdmin('applicantId'), async (req, res) => {
    const { rows } = await pool.query('SELECT * FROM applicants WHERE id = $1', [req.params.applicantId]);
    if (!rows[0]) {
      res.status(404).json({ error: 'Applicant not found' });
      return;
    }
    res.json(rows[0]);
  });

  // Scenario 5: Update Candidate Photo -> High-priority (10) event to jump ahead of bulk run
  app.put(
    '/applicants/:applicantId/photo',
    requireAuth(),
    requireSelfOrAdmin('applicantId'),
    async (req, res) => {
      const { applicantId } = req.params;
      const { photoBase64 } = req.body as { photoBase64: string };
      const photoBuffer = Buffer.from(photoBase64 ?? `updated:${Date.now()}`, 'utf8');
      const photoSha256 = crypto.createHash('sha256').update(photoBuffer).digest('hex');
      const photoObjectKey = `photos/${applicantId}/${Date.now()}-${photoSha256.slice(0, 12)}.png`;

      try {
        await minio.putObject(BUCKETS.PHOTOS, photoObjectKey, photoBuffer);
      } catch {
        // Best effort if MinIO not reachable
      }

      const updated = await withTransaction(pool, async (client) => {
        const { rows } = await client.query(
          `UPDATE applicants SET photo_object_key = $1, photo_sha256 = $2 WHERE id = $3 RETURNING *`,
          [photoObjectKey, photoSha256, applicantId]
        );
        if (!rows[0]) return null;

        const event = createDomainEvent(
          'CandidatePhotoUpdated',
          SERVICE_NAME,
          req.correlationId,
          {
            applicantId,
            photoObjectKey,
            photoSha256,
            priority: 10,
            updatedAt: new Date().toISOString(),
          },
          'v2'
        );
        // Priority 10 jumps ahead of bulk priority 1
        await insertOutboxEvent(client, event, 'identity.applicant.photo_updated', 10);
        return rows[0];
      });

      if (!updated) {
        res.status(404).json({ error: 'Applicant not found' });
        return;
      }
      res.json(updated);
    }
  );

  // Initiate Payment (Exam Fee ₹500 or Objection Fee ₹100)
  app.post('/payments/initiate', async (req, res) => {
    const { applicantId, purpose, purposeRef } = req.body as {
      applicantId: string;
      purpose: 'EXAM_FEE' | 'OBJECTION_FEE';
      purposeRef: string;
    };
    const amountInr = purpose === 'EXAM_FEE' ? 500 : 100;

    // Check waiver for exam fee
    const appRes = await pool.query<{ fee_waiver_eligible: boolean }>(
      'SELECT fee_waiver_eligible FROM applicants WHERE id = $1',
      [applicantId]
    );
    if (!appRes.rows[0]) {
      res.status(404).json({ error: 'Applicant not found' });
      return;
    }
    if (purpose === 'EXAM_FEE' && appRes.rows[0].fee_waiver_eligible) {
      res.json({ status: 'WAIVED', amountInr: 0, message: 'Applicant eligible for full fee waiver' });
      return;
    }

    // Idempotent insert/lookup on (applicant_id, purpose, purpose_ref)
    const ledger = await withTransaction(pool, async (client) => {
      const existing = await client.query(
        `SELECT * FROM payment_ledger WHERE applicant_id = $1 AND purpose = $2 AND purpose_ref = $3 FOR UPDATE`,
        [applicantId, purpose, purposeRef]
      );
      if (existing.rows[0]) {
        return { row: existing.rows[0], created: false };
      }

      const id = crypto.randomUUID();
      const gatewayTxnId = `TXN-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
      const inserted = await client.query(
        `INSERT INTO payment_ledger (id, applicant_id, purpose, purpose_ref, amount_inr, status, gateway_txn_id)
         VALUES ($1, $2, $3, $4, $5, 'PENDING', $6)
         RETURNING *`,
        [id, applicantId, purpose, purposeRef, amountInr, gatewayTxnId]
      );
      return { row: inserted.rows[0], created: true };
    });

    if (ledger.row.status === 'CAPTURED') {
      res.json({ ...ledger.row, idempotentHit: true });
      return;
    }

    // Call payment gateway simulator
    try {
      const gwResp = await fetch(`${gatewayUrl}/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Correlation-ID': req.correlationId },
        body: JSON.stringify({
          txnId: ledger.row.gateway_txn_id,
          amountInr,
          purpose,
        }),
      });

      if (gwResp.status === 504) {
        // Gateway timed out: keep PENDING, client/callback will settle
        res.status(202).json({
          ...ledger.row,
          status: 'PENDING',
          gatewayTimedOut: true,
        });
        return;
      }

      const gwBody = (await gwResp.json()) as { status: 'CAPTURED' | 'FAILED' };
      if (gwBody.status === 'CAPTURED') {
        const settled = await settlePaymentCallback(
          pool,
          ledger.row.gateway_txn_id,
          'CAPTURED',
          req.correlationId,
          gatewayUrl,
          false
        );
        res.json(settled);
        return;
      }
      res.json(ledger.row);
    } catch {
      res.status(202).json({ ...ledger.row, status: 'PENDING', gatewayTimedOut: true });
    }
  });

  // Payment Gateway Callback (idempotent, handles duplicates & late arrivals - Scenario 1)
  app.post('/payments/callback', async (req, res) => {
    const { gatewayTxnId, status, verifyWithGateway = true } = req.body as {
      gatewayTxnId: string;
      status: 'CAPTURED' | 'FAILED';
      verifyWithGateway?: boolean;
    };

    const result = await settlePaymentCallback(
      pool,
      gatewayTxnId,
      status,
      req.correlationId,
      gatewayUrl,
      verifyWithGateway
    );
    if (!result) {
      res.status(404).json({ error: 'Transaction not found' });
      return;
    }
    res.json(result);
  });

  app.get('/payments/:applicantId', requireAuth(), requireSelfOrAdmin('applicantId'), async (req, res) => {
    const { rows } = await pool.query('SELECT * FROM payment_ledger WHERE applicant_id = $1 ORDER BY created_at DESC', [
      req.params.applicantId,
    ]);
    res.json(rows);
  });

  app.get('/internal/applicants', async (_req, res) => {
    const { rows } = await pool.query('SELECT * FROM applicants ORDER BY applied_at ASC, id ASC');
    res.json(rows);
  });

  const port = Number(process.env.PORT ?? 3001);
  app.listen(port, () => {
    logInfo(SERVICE_NAME, `Listening on port ${port}`);
  });
}

async function settlePaymentCallback(
  pool: ReturnType<typeof createPool>,
  gatewayTxnId: string,
  callbackStatus: 'CAPTURED' | 'FAILED',
  correlationId: string,
  gatewayUrl: string,
  verifyWithGateway: boolean
) {
  let queriedStatus: 'CAPTURED' | 'FAILED' | 'PENDING' | undefined;
  if (verifyWithGateway) {
    try {
      const resp = await fetch(`${gatewayUrl}/status/${gatewayTxnId}`, {
        headers: { 'X-Correlation-ID': correlationId },
      });
      if (resp.ok) {
        const data = (await resp.json()) as { status: 'CAPTURED' | 'FAILED' | 'PENDING' };
        queriedStatus = data.status;
      }
    } catch {
      // Gateway unreachable; rely on callback
    }
  }

  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<{
      id: string;
      applicant_id: string;
      purpose: 'EXAM_FEE' | 'OBJECTION_FEE';
      purpose_ref: string;
      amount_inr: number;
      status: LedgerRecord['status'];
      gateway_txn_id: string;
      refund_id: string | null;
    }>(`SELECT * FROM payment_ledger WHERE gateway_txn_id = $1 FOR UPDATE`, [gatewayTxnId]);

    const row = rows[0];
    if (!row) return null;

    const record: LedgerRecord = {
      id: row.id,
      applicantId: row.applicant_id,
      purpose: row.purpose,
      purposeRef: row.purpose_ref,
      amountInr: row.amount_inr,
      status: row.status,
      gatewayTxnId: row.gateway_txn_id,
      refundId: row.refund_id,
    };

    const { nextStatus, changed, conflictResolved } = transitionPaymentOnCallback(
      record,
      callbackStatus,
      queriedStatus
    );

    if (changed) {
      await client.query(`UPDATE payment_ledger SET status = $1, updated_at = NOW() WHERE id = $2`, [
        nextStatus,
        row.id,
      ]);

      if (nextStatus === 'CAPTURED' && row.purpose === 'EXAM_FEE') {
        await client.query(`UPDATE applicants SET fee_status = 'PAID' WHERE id = $1`, [row.applicant_id]);
        const ev = createDomainEvent('ExamFeePaid', SERVICE_NAME, correlationId, {
          applicantId: row.applicant_id,
          gatewayTxnId,
          amountInr: row.amount_inr,
        });
        await insertOutboxEvent(client, ev, 'identity.payment.exam_fee_paid');
      } else if (nextStatus === 'CAPTURED' && row.purpose === 'OBJECTION_FEE') {
        const ev = createDomainEvent('ObjectionFeePaid', SERVICE_NAME, correlationId, {
          applicantId: row.applicant_id,
          objectionId: row.purpose_ref,
          gatewayTxnId,
          amountInr: row.amount_inr,
        });
        await insertOutboxEvent(client, ev, 'identity.payment.objection_fee_paid');
      }
    }

    return {
      ...row,
      status: nextStatus,
      idempotentReplay: !changed,
      conflictResolved,
    };
  });
}

bootstrap().catch((err) => {
  logError(SERVICE_NAME, 'Fatal startup error', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
