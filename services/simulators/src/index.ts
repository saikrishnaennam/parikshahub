import crypto from 'node:crypto';
import cors from 'cors';
import express from 'express';
import { correlationMiddleware, logInfo, verifyHmacPayload } from '@pariksha/shared';

export interface FaultConfig {
  gateway: {
    timeout: boolean;
    duplicateCallbacks: boolean;
    callbackQueryMismatch: boolean;
    statusOverride: 'CAPTURED' | 'FAILED' | 'PENDING' | null;
  };
  sms: {
    rateLimitPerSec: number;
    silentDropRate: number;
  };
  whatsapp: {
    delayDlrMs: number;
    failRate: number;
  };
  department: {
    downDeptIds: string[];
    latencyMs: number;
  };
  hub: {
    dropMidUpload: boolean;
    sendDuplicateBatch: boolean;
    injectCorruptSheet: boolean;
  };
}

export function createDefaultFaults(): FaultConfig {
  return {
    gateway: {
      timeout: false,
      duplicateCallbacks: false,
      callbackQueryMismatch: false,
      statusOverride: null,
    },
    sms: {
      rateLimitPerSec: 100,
      silentDropRate: 0.02,
    },
    whatsapp: {
      delayDlrMs: 50,
      failRate: 0,
    },
    department: {
      downDeptIds: [],
      latencyMs: 0,
    },
    hub: {
      dropMidUpload: false,
      sendDuplicateBatch: false,
      injectCorruptSheet: false,
    },
  };
}

export function createSimulatorsApp() {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '10mb' }));
  app.use(correlationMiddleware);

  let faults: FaultConfig = createDefaultFaults();

  const gatewayTxns = new Map<string, { txnId: string; amountInr: number; status: string; purpose: string }>();
  const smsLog: Array<{ msgId: string; to: string; body: string; delivered: boolean; ts: number }> = [];
  const whatsappLog: Array<{ msgId: string; to: string; body: string; delivered: boolean; ts: number }> = [];
  const deptDeliveries: Array<{ deptId: string; headers: Record<string, string>; body: unknown; ts: number }> = [];
  let smsWindowTimestamps: number[] = [];
  let smsWindowHead = 0;

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'simulators' });
  });

  app.get('/faults', (_req, res) => {
    res.json(faults);
  });

  app.post('/faults', (req, res) => {
    const patch = req.body as Partial<FaultConfig>;
    faults = {
      gateway: { ...faults.gateway, ...(patch.gateway ?? {}) },
      sms: { ...faults.sms, ...(patch.sms ?? {}) },
      whatsapp: { ...faults.whatsapp, ...(patch.whatsapp ?? {}) },
      department: { ...faults.department, ...(patch.department ?? {}) },
      hub: { ...faults.hub, ...(patch.hub ?? {}) },
    };
    logInfo('simulators', 'Updated fault config', { faults });
    res.json(faults);
  });

  app.post('/faults/reset', (_req, res) => {
    faults = createDefaultFaults();
    smsLog.length = 0;
    whatsappLog.length = 0;
    deptDeliveries.length = 0;
    gatewayTxns.clear();
    res.json({ reset: true, faults });
  });

  // 1. Payment Gateway Simulator
  app.post('/gateway/pay', async (req, res) => {
    const { txnId, amountInr, purpose } = req.body as {
      txnId: string;
      amountInr: number;
      purpose: string;
    };
    if (faults.gateway.timeout) {
      gatewayTxns.set(txnId, { txnId, amountInr, status: 'CAPTURED', purpose });
      res.status(504).json({ error: 'Gateway timeout', txnId });
      return;
    }
    const status = faults.gateway.statusOverride ?? 'CAPTURED';
    gatewayTxns.set(txnId, { txnId, amountInr, status, purpose });
    res.json({ txnId, status, amountInr, purpose });
  });

  app.get('/gateway/status/:txnId', (req, res) => {
    const txn = gatewayTxns.get(req.params.txnId);
    if (!txn) {
      res.status(404).json({ error: 'Transaction not found' });
      return;
    }
    const status = faults.gateway.callbackQueryMismatch
      ? txn.status === 'CAPTURED'
        ? 'PENDING'
        : 'CAPTURED'
      : txn.status;
    res.json({ ...txn, status });
  });

  app.post('/gateway/refund', (req, res) => {
    const { txnId, amountInr } = req.body as { txnId: string; amountInr: number };
    res.json({ refundId: `REF-${txnId}`, txnId, amountInr, status: 'REFUNDED' });
  });

  // 2. SMS Vendor Simulator (100 msg/sec cap + silent 2% drop, amortized O(1) window)
  app.post('/sms/send', (req, res) => {
    const now = Date.now();
    while (smsWindowHead < smsWindowTimestamps.length && (smsWindowTimestamps[smsWindowHead] ?? 0) < now - 1000) {
      smsWindowHead += 1;
    }
    if (smsWindowHead > 1000) {
      smsWindowTimestamps = smsWindowTimestamps.slice(smsWindowHead);
      smsWindowHead = 0;
    }
    if (smsWindowTimestamps.length - smsWindowHead >= faults.sms.rateLimitPerSec) {
      res.status(429).json({ error: 'SMS vendor rate limit exceeded (100/sec)' });
      return;
    }
    smsWindowTimestamps.push(now);

    const { to, body, msgId } = req.body as { to: string; body: string; msgId?: string };
    const id = msgId ?? crypto.randomUUID();
    const dropped = Math.random() < faults.sms.silentDropRate;
    smsLog.push({ msgId: id, to, body, delivered: !dropped, ts: now });
    // Vendor returns 202 Accepted even when silently dropping!
    res.status(202).json({ msgId: id, accepted: true });
  });

  app.get('/sms/dlr/:msgId', (req, res) => {
    const entry = smsLog.find((s) => s.msgId === req.params.msgId);
    if (!entry) {
      res.status(404).json({ status: 'UNKNOWN' });
      return;
    }
    res.json({ msgId: entry.msgId, status: entry.delivered ? 'DELIVERED' : 'UNDELIVERED_SILENT_DROP' });
  });

  // 3. WhatsApp Vendor Simulator
  app.post('/whatsapp/send', async (req, res) => {
    const { to, body, msgId } = req.body as { to: string; body: string; msgId?: string };
    const id = msgId ?? crypto.randomUUID();
    const failed = Math.random() < faults.whatsapp.failRate;
    if (failed) {
      res.status(502).json({ error: 'WhatsApp upstream error' });
      return;
    }
    whatsappLog.push({ msgId: id, to, body, delivered: true, ts: Date.now() });
    res.status(202).json({ msgId: id, accepted: true });
  });

  app.get('/whatsapp/dlr/:msgId', (req, res) => {
    const entry = whatsappLog.find((w) => w.msgId === req.params.msgId);
    if (!entry) {
      res.status(404).json({ status: 'UNKNOWN' });
      return;
    }
    res.json({ msgId: entry.msgId, status: entry.delivered ? 'DELIVERED' : 'PENDING' });
  });

  // 4. Recruiting Department Webhook Receiver Simulator
  app.post('/departments/:deptId/webhook', async (req, res) => {
    const { deptId } = req.params;
    if (faults.department.latencyMs > 0) {
      await new Promise((r) => setTimeout(r, faults.department.latencyMs));
    }
    if (faults.department.downDeptIds.includes(deptId)) {
      res.status(503).json({ error: `Department ${deptId} endpoint temporarily unavailable` });
      return;
    }

    const sig = req.header('X-Pariksha-Signature') ?? '';
    const ts = req.header('X-Pariksha-Timestamp') ?? '';
    const secret = process.env.DEPT_HMAC_SECRET ?? `dept_secret_${deptId}`;
    const rawBody = JSON.stringify(req.body);
    const validSig = verifyHmacPayload(rawBody, secret, ts, sig);

    deptDeliveries.push({
      deptId,
      headers: {
        signature: sig,
        timestamp: ts,
        validSignature: String(validSig),
        correlationId: req.correlationId,
      },
      body: req.body,
      ts: Date.now(),
    });
    res.json({ received: true, deptId, validSignature: validSig });
  });

  // Inspection endpoints for tests & dashboard
  app.get('/admin/telemetry', (_req, res) => {
    res.json({
      smsCount: smsLog.length,
      smsDelivered: smsLog.filter((s) => s.delivered).length,
      smsDropped: smsLog.filter((s) => !s.delivered).length,
      whatsappCount: whatsappLog.length,
      deptDeliveryCount: deptDeliveries.length,
      smsLog: smsLog.slice(-100),
      whatsappLog: whatsappLog.slice(-100),
      deptDeliveries: deptDeliveries.slice(-100),
    });
  });

  return app;
}

const isMain = process.argv[1]?.endsWith('index.js') || process.argv[1]?.endsWith('index.ts');
if (isMain) {
  const port = Number(process.env.PORT ?? 3005);
  const app = createSimulatorsApp();
  app.listen(port, () => {
    logInfo('simulators', `Simulators service listening on port ${port}`);
  });
}
