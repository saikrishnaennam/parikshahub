import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import {
  BrokerClient,
  correlationMiddleware,
  createPool,
  createRedisClient,
  logError,
  logInfo,
  markEventProcessed,
  requireAuth,
  runMigrations,
  signHmacPayload,
  withTransaction,
} from '@pariksha/shared';
import { acquireSmsRateLimitSlot } from './rateLimiter.js';

const SERVICE_NAME = process.env.SERVICE_NAME ?? 'notification-dept-service';
const ROLE = process.env.ROLE ?? 'api';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function bootstrap() {
  const pool = createPool(
    process.env.DATABASE_URL ?? 'postgres://pariksha:pariksha_secret@localhost:5432/notification_dept_db'
  );
  await runMigrations(pool, path.join(__dirname, '../migrations'));

  const redis = createRedisClient(process.env.REDIS_URL);
  const broker = new BrokerClient(
    process.env.RABBITMQ_URL ?? 'amqp://pariksha:pariksha_secret@localhost:5672',
    SERVICE_NAME
  );
  if (ROLE !== 'api') {
    await broker.connect();
  }

  const smsVendorUrl = process.env.SMS_VENDOR_URL ?? 'http://localhost:3005/sms';
  const whatsappVendorUrl = process.env.WHATSAPP_VENDOR_URL ?? 'http://localhost:3005/whatsapp';
  const deptBaseUrl = process.env.DEPT_WEBHOOK_BASE_URL ?? 'http://localhost:3005/departments';

  if (ROLE === 'api') {
    const app = express();
    app.use(cors());
    app.use(express.json());
    app.use(correlationMiddleware);

    app.get('/health', async (_req, res) => {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', service: SERVICE_NAME });
    });

    app.get('/notifications/stats', async (_req, res) => {
      const deliveries = await pool.query(
        `SELECT channel, status, COUNT(*)::int AS count FROM notification_deliveries GROUP BY channel, status`
      );
      const deptHooks = await pool.query(
        `SELECT status, COUNT(*)::int AS count FROM department_webhooks GROUP BY status`
      );
      res.json({ deliveries: deliveries.rows, departmentWebhooks: deptHooks.rows });
    });

    app.get('/departments/:deptId/webhooks', requireAuth(['department', 'admin']), async (req, res) => {
      const { rows } = await pool.query(
        `SELECT * FROM department_webhooks WHERE dept_id = $1 ORDER BY created_at DESC`,
        [req.params.deptId]
      );
      res.json(rows);
    });

    // Replay failed/pending department webhooks once department server recovers
    app.post('/departments/:deptId/replay', requireAuth(['admin', 'department']), async (req, res) => {
      const { deptId } = req.params;
      const { rows } = await pool.query<{
        id: string;
        dept_id: string;
        payload_json: unknown;
      }>(`SELECT id, dept_id, payload_json FROM department_webhooks WHERE dept_id = $1 AND status != 'DELIVERED'`, [
        deptId,
      ]);

      let delivered = 0;
      for (const row of rows) {
        const ok = await sendDepartmentWebhook(
          deptBaseUrl,
          row.dept_id,
          row.payload_json,
          req.correlationId
        );
        if (ok) {
          await pool.query(
            `UPDATE department_webhooks SET status = 'DELIVERED', attempts = attempts + 1, updated_at = NOW() WHERE id = $1`,
            [row.id]
          );
          delivered += 1;
        }
      }
      res.json({ deptId, replayed: rows.length, delivered });
    });

    const port = Number(process.env.PORT ?? 3004);
    app.listen(port, () => logInfo(SERVICE_NAME, `API listening on port ${port}`));
  } else {
    // WORKER MODE
    // 1. Contact sync & Candidate notifications (Reallocation, Results) with SMS rate limit + WhatsApp fallback
    await broker.consume(
      {
        queueName: 'notification.candidate-dispatch',
        routingKeys: [
          'identity.applicant.registered',
          'allocation.candidate.reallocated',
          'scoring.result.published',
        ],
        prefetch: 20,
      },
      async (event) => {
        if (event.eventType === 'ApplicantRegistered') {
          const p = event.payload as { applicantId: string; phone: string; fullName: string };
          await pool.query(
            `INSERT INTO notification_contacts (applicant_id, phone, full_name)
             VALUES ($1,$2,$3) ON CONFLICT (applicant_id) DO UPDATE SET phone = EXCLUDED.phone`,
            [p.applicantId, p.phone, p.fullName]
          );
          return;
        }

        if (event.eventType === 'CandidateReallocated') {
          const p = event.payload as {
            applicantId: string;
            phone: string;
            rollNo: string;
            oldCentreId: string;
            newCentreId: string;
            shiftNo: number;
          };
          await dispatchWithFallback(
            pool,
            redis,
            smsVendorUrl,
            whatsappVendorUrl,
            p.applicantId,
            event.eventId,
            p.phone,
            `ParikshaHub: Centre ${p.oldCentreId} cancelled. New centre: ${p.newCentreId}, Shift ${p.shiftNo}, Roll ${p.rollNo}.`,
            event.correlationId
          );
          return;
        }

        if (event.eventType === 'ResultPublished') {
          const p = event.payload as { revisionNumber: number; reason: string };
          const contacts = await pool.query<{ applicant_id: string; phone: string }>(
            'SELECT applicant_id, phone FROM notification_contacts'
          );
          for (const c of contacts.rows) {
            await dispatchWithFallback(
              pool,
              redis,
              smsVendorUrl,
              whatsappVendorUrl,
              c.applicant_id,
              event.eventId,
              c.phone,
              `ParikshaHub: Result Revision v${p.revisionNumber} is live (${p.reason}). Check portal.`,
              event.correlationId
            );
          }
        }
      }
    );

    // 2. Department Signed Webhook Consumer with Retry + DLQ (Scenario 14)
    await broker.consume(
      {
        queueName: 'notification.department-webhooks',
        routingKeys: ['scoring.department.selection_updated'],
        prefetch: 5,
        maxRetries: 4,
        retryDelayMs: 2000,
      },
      async (event) => {
        const p = event.payload as {
          deptId: string;
          revisionNumber: number;
          selectedCandidates: unknown[];
        };

        await withTransaction(pool, async (client) => {
          await client.query(
            `INSERT INTO department_webhooks (id, dept_id, revision_number, event_id, payload_json, status)
             VALUES ($1,$2,$3,$4,$5,'PENDING')
             ON CONFLICT (dept_id, event_id) DO NOTHING`,
            [crypto.randomUUID(), p.deptId, p.revisionNumber, event.eventId, JSON.stringify(p)]
          );
        });

        const ok = await sendDepartmentWebhook(deptBaseUrl, p.deptId, p, event.correlationId);
        if (!ok) {
          await pool.query(
            `UPDATE department_webhooks SET status = 'FAILED', attempts = attempts + 1, last_error = '503/Unreachable', updated_at = NOW()
             WHERE dept_id = $1 AND event_id = $2`,
            [p.deptId, event.eventId]
          );
          throw new Error(`Department ${p.deptId} webhook delivery failed; triggering DLX retry`);
        }

        await withTransaction(pool, async (client) => {
          await markEventProcessed(client, event.eventId, 'dept-webhook-worker');
          await client.query(
            `UPDATE department_webhooks SET status = 'DELIVERED', attempts = attempts + 1, updated_at = NOW()
             WHERE dept_id = $1 AND event_id = $2`,
            [p.deptId, event.eventId]
          );
        });
      }
    );

    logInfo(SERVICE_NAME, 'Notification & Department worker started');
  }
}

async function dispatchWithFallback(
  pool: ReturnType<typeof createPool>,
  redis: ReturnType<typeof createRedisClient>,
  smsVendorUrl: string,
  whatsappVendorUrl: string,
  candidateId: string,
  eventId: string,
  phone: string,
  body: string,
  correlationId: string
): Promise<void> {
  // Idempotent guard per (candidate_id, event_id, 'SMS') - Invariant 9
  const ins = await pool.query(
    `INSERT INTO notification_deliveries (id, candidate_id, event_id, channel, status)
     VALUES ($1,$2,$3,'SMS','PENDING')
     ON CONFLICT (candidate_id, event_id, channel) DO NOTHING
     RETURNING id`,
    [crypto.randomUUID(), candidateId, eventId]
  );
  if ((ins.rowCount ?? 0) === 0) return;

  await acquireSmsRateLimitSlot(redis, 100);

  const msgId = `SMS-${crypto.randomUUID().slice(0, 12)}`;
  const smsResp = await fetch(`${smsVendorUrl}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Correlation-ID': correlationId },
    body: JSON.stringify({ to: phone, body, msgId }),
  });

  if (smsResp.ok) {
    // Reconcile DLR to catch 2% silent drops (Scenario 13)
    const dlrResp = await fetch(`${smsVendorUrl}/dlr/${msgId}`, {
      headers: { 'X-Correlation-ID': correlationId },
    });
    const dlr = (await dlrResp.json()) as { status: string };
    if (dlr.status === 'DELIVERED') {
      await pool.query(
        `UPDATE notification_deliveries SET vendor_msg_id = $1, status = 'DELIVERED', updated_at = NOW()
         WHERE candidate_id = $2 AND event_id = $3 AND channel = 'SMS'`,
        [msgId, candidateId, eventId]
      );
      return;
    }
  }

  // Mark SMS UNDELIVERED & trigger WhatsApp fallback (strictly deduplicated on WHATSAPP channel)
  await pool.query(
    `UPDATE notification_deliveries SET vendor_msg_id = $1, status = 'UNDELIVERED', updated_at = NOW()
     WHERE candidate_id = $2 AND event_id = $3 AND channel = 'SMS'`,
    [msgId, candidateId, eventId]
  );

  const waIns = await pool.query(
    `INSERT INTO notification_deliveries (id, candidate_id, event_id, channel, status)
     VALUES ($1,$2,$3,'WHATSAPP','PENDING')
     ON CONFLICT (candidate_id, event_id, channel) DO NOTHING
     RETURNING id`,
    [crypto.randomUUID(), candidateId, eventId]
  );
  if ((waIns.rowCount ?? 0) === 0) return;

  const waMsgId = `WA-${crypto.randomUUID().slice(0, 12)}`;
  const waResp = await fetch(`${whatsappVendorUrl}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Correlation-ID': correlationId },
    body: JSON.stringify({ to: phone, body, msgId: waMsgId }),
  });

  await pool.query(
    `UPDATE notification_deliveries SET vendor_msg_id = $1, status = $2, updated_at = NOW()
     WHERE candidate_id = $3 AND event_id = $4 AND channel = 'WHATSAPP'`,
    [waMsgId, waResp.ok ? 'DELIVERED' : 'FAILED', candidateId, eventId]
  );
}

async function sendDepartmentWebhook(
  deptBaseUrl: string,
  deptId: string,
  payload: unknown,
  correlationId: string
): Promise<boolean> {
  const rawBody = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const secret = process.env.DEPT_HMAC_SECRET ?? `dept_secret_${deptId}`;
  const signature = signHmacPayload(rawBody, secret, timestamp);

  try {
    const resp = await fetch(`${deptBaseUrl}/${deptId}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Pariksha-Signature': signature,
        'X-Pariksha-Timestamp': timestamp,
        'X-Correlation-ID': correlationId,
      },
      body: rawBody,
    });
    return resp.ok;
  } catch {
    return false;
  }
}

bootstrap().catch((err) => {
  logError(SERVICE_NAME, 'Fatal startup error', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
