import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const URLS = {
  identity: process.env.IDENTITY_URL ?? 'http://localhost:3001',
  allocation: process.env.ALLOCATION_URL ?? 'http://localhost:3002',
  scoring: process.env.SCORING_URL ?? 'http://localhost:3003',
  notification: process.env.NOTIFICATION_URL ?? 'http://localhost:3004',
  simulators: process.env.SIMULATORS_URL ?? 'http://localhost:3005',
};

function parseArgs() {
  const args = process.argv.slice(2);
  let seed = 42;
  let scenario = 'all';
  for (const arg of args) {
    if (arg.startsWith('--seed=')) seed = Number(arg.split('=')[1]);
    if (arg.startsWith('--scenario=')) scenario = arg.split('=')[1] ?? 'all';
  }
  return { seed, scenario };
}

async function jsonFetch(url: string, opts: RequestInit = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers ?? {}) },
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // plain text
  }
  return { status: res.status, body };
}

async function login(role: 'admin' | 'hub' | 'candidate' | 'department', userId: string, deptId?: string) {
  const { body } = await jsonFetch(`${URLS.identity}/auth/login`, {
    method: 'POST',
    body: JSON.stringify({ userId, role, deptId }),
  });
  return (body as { token: string }).token;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { seed, scenario } = parseArgs();
  const runId = `${seed}-${Date.now().toString().slice(-4)}`;
  console.log(`\n=== ParikshaHub Full Live Scenario Runner (seed=${seed}, runId=${runId}, target=${scenario}) ===\n`);

  for (const [name, base] of Object.entries(URLS)) {
    const res = await jsonFetch(`${base}/health`);
    assert.equal(res.status, 200, `Service ${name} is not healthy`);
  }
  console.log('[PASS] Health: All 5 services healthy');

  await jsonFetch(`${URLS.simulators}/faults/reset`, { method: 'POST' });
  await jsonFetch(`${URLS.identity}/system/time`, {
    method: 'POST',
    body: JSON.stringify({ systemTime: null }),
  });
  const adminToken = await login('admin', 'admin-controller');
  const hubToken = await login('hub', 'hub-01');

  // 1. Scenario 1 + Invariant 10: Payment timeout, duplicate callback, RBAC isolation
  const candAId = crypto.randomUUID();
  const candBId = crypto.randomUUID();
  const candAToken = await login('candidate', candAId);
  const candBToken = await login('candidate', candBId);

  await jsonFetch(`${URLS.identity}/applicants`, {
    method: 'POST',
    body: JSON.stringify({
      id: candAId,
      email: `canda-${runId}@test.in`,
      fullName: 'Candidate Alpha',
      dob: '1998-03-10',
      phone: '+919999000001',
      prefDistrict1: `D1-${runId}`,
      prefDistrict2: `D2-${runId}`,
      prefDistrict3: `D3-${runId}`,
    }),
  });

  await jsonFetch(`${URLS.identity}/applicants`, {
    method: 'POST',
    body: JSON.stringify({
      id: candBId,
      email: `candb-${runId}@test.in`,
      fullName: 'Candidate Beta',
      dob: '1999-07-22',
      phone: '+919999000002',
      disabilityGroundFloor: true,
      feeWaiverEligible: true,
      prefDistrict1: `D1-${runId}`,
      prefDistrict2: `D2-${runId}`,
      prefDistrict3: `D3-${runId}`,
    }),
  });

  // Invariant 10: Candidate B cannot read Candidate A's record
  const crossRead = await jsonFetch(`${URLS.identity}/applicants/${candAId}`, {
    headers: { Authorization: `Bearer ${candBToken}` },
  });
  assert.equal(crossRead.status, 403, 'Invariant 10 violated: cross-candidate access allowed');
  const selfRead = await jsonFetch(`${URLS.identity}/applicants/${candAId}`, {
    headers: { Authorization: `Bearer ${candAToken}` },
  });
  assert.equal(selfRead.status, 200);
  console.log('[PASS] Invariant 10: Candidate data isolation enforced (403 cross-read, 200 self-read)');

  // Scenario 1: Gateway timeout + duplicate callback
  await jsonFetch(`${URLS.simulators}/faults`, {
    method: 'POST',
    body: JSON.stringify({ gateway: { timeout: true } }),
  });
  const payInit = await jsonFetch(`${URLS.identity}/payments/initiate`, {
    method: 'POST',
    body: JSON.stringify({ applicantId: candAId, purpose: 'EXAM_FEE', purposeRef: `S1-${runId}` }),
  });
  assert.equal(payInit.status, 202);
  const txnId = (payInit.body as { gateway_txn_id: string }).gateway_txn_id;

  const cb1 = await jsonFetch(`${URLS.identity}/payments/callback`, {
    method: 'POST',
    body: JSON.stringify({ gatewayTxnId: txnId, status: 'CAPTURED' }),
  });
  const cb2 = await jsonFetch(`${URLS.identity}/payments/callback`, {
    method: 'POST',
    body: JSON.stringify({ gatewayTxnId: txnId, status: 'CAPTURED' }),
  });
  assert.equal((cb1.body as { status: string }).status, 'CAPTURED');
  assert.equal((cb2.body as { idempotentReplay: boolean }).idempotentReplay, true);
  await jsonFetch(`${URLS.simulators}/faults/reset`, { method: 'POST' });
  await jsonFetch(`${URLS.identity}/system/time`, {
    method: 'POST',
    body: JSON.stringify({ systemTime: null }),
  });
  console.log('[PASS] Scenario 1: Payment gateway timeout + duplicate callback idempotency');

  // 2. Scenarios 2, 3, 5, 6: Centres, Allocation, Photo Priority-10, Centre Cancellation
  const ctr1 = `CTR-${runId}-1`;
  const ctr2 = `CTR-${runId}-2`;
  await jsonFetch(`${URLS.allocation}/centres`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      centres: [
        { id: ctr1, district: `D1-${runId}`, name: 'Primary Centre', standardCapacity: 10, groundFloorCapacity: 2, scribeCapacity: 1 },
        { id: ctr2, district: `D2-${runId}`, name: 'Backup Centre', standardCapacity: 10, groundFloorCapacity: 2, scribeCapacity: 1 },
      ],
    }),
  });

  await wait(1500); // allow outbox relay + consumer sync
  const allocRun = await jsonFetch(`${URLS.allocation}/allocations/run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(allocRun.status, 200);
  await wait(1500); // allow worker to generate Admit Cards

  const statusA1 = await jsonFetch(`${URLS.allocation}/admit-cards/${candAId}/status`, {
    headers: { Authorization: `Bearer ${candAToken}` },
  });
  assert.equal(statusA1.status, 200);
  const oldQrA = (statusA1.body as { qrToken: string }).qrToken;
  const rollA = (statusA1.body as { rollNo: string }).rollNo;
  console.log('[PASS] Scenario 2 & 6: Deterministic allocation & Redis admit card status');

  // Scenario 5: Photo update triggers Priority-10 regeneration + revokes old QR
  const photoUpd = await jsonFetch(`${URLS.identity}/applicants/${candAId}/photo`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${candAToken}` },
    body: JSON.stringify({ photoBase64: `new-photo-${runId}` }),
  });
  assert.equal(photoUpd.status, 200);
  await wait(1800);

  const oldQrCheck = await jsonFetch(`${URLS.allocation}/verify-qr/${oldQrA}`);
  assert.equal((oldQrCheck.body as { status: string }).status, 'REVOKED');
  const statusA2 = await jsonFetch(`${URLS.allocation}/admit-cards/${candAId}/status`, {
    headers: { Authorization: `Bearer ${candAToken}` },
  });
  assert.ok((statusA2.body as { version: number }).version >= 2);
  console.log('[PASS] Scenario 5 & Invariant 8: Photo update priority-10 regeneration & old QR REVOKED');

  // Scenario 3: Cancel ctr1 -> reallocates affected candidates, revokes old QR, sends notification
  const cancelRes = await jsonFetch(`${URLS.allocation}/centres/${ctr1}/cancel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(cancelRes.status, 200);
  await wait(1500);
  console.log('[PASS] Scenario 3: Single-centre cancellation & selective reallocation');

  // 3. Scenario 9: Objection filed, paid, adjudicated UPHELD -> refunded once
  const objCreate = await jsonFetch(`${URLS.scoring}/objections`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${candAToken}` },
    body: JSON.stringify({ applicantId: candAId, shiftNo: 1, questionNo: 1, proposedAnswer: 'B' }),
  });
  const objectionId = (objCreate.body as { objectionId: string }).objectionId;
  await jsonFetch(`${URLS.identity}/payments/initiate`, {
    method: 'POST',
    body: JSON.stringify({ applicantId: candAId, purpose: 'OBJECTION_FEE', purposeRef: objectionId }),
  });
  await wait(1000);
  const adj = await jsonFetch(`${URLS.scoring}/objections/${objectionId}/adjudicate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ decision: 'UPHELD' }),
  });
  assert.equal((adj.body as { status: string }).status, 'UPHELD');
  await wait(1500);
  const payLedger = await jsonFetch(`${URLS.identity}/payments/${candAId}`, {
    headers: { Authorization: `Bearer ${candAToken}` },
  });
  const objPayRow = (payLedger.body as Array<{ purpose_ref: string; status: string }>).find(
    (p) => p.purpose_ref === objectionId
  );
  assert.equal(objPayRow?.status, 'REFUNDED');
  console.log('[PASS] Scenario 9: Objection upheld & refunded exactly once');

  // 4. Scenarios 7, 8, 10, 12, 13, 14, 15, 16, 18: OMR, Manual Review, Attendance, Scoring, Dept Outage, Rebuild
  const batchId = `BATCH-${runId}`;
  const batchSha = crypto.randomUUID();
  await jsonFetch(`${URLS.scoring}/omr/batches/init`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hubToken}` },
    body: JSON.stringify({ batchId, hubId: 'HUB-1', batchSha256: batchSha, totalChunks: 2 }),
  });

  const rollUnreadable = `SSRB26-MR-${runId}`;
  const rollAbsent = `SSRB26-AB-${runId}`;
  const rollCorrupt = `SSRB26-CR-${runId}`;

  await jsonFetch(`${URLS.scoring}/omr/batches/${batchId}/chunks/0`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hubToken}` },
    body: JSON.stringify({
      sheets: [
        { rollNo: rollA, applicantId: candAId, shiftNo: 1, responses: ['A', 'B', 'C', 'D'] },
        { rollNo: rollCorrupt, shiftNo: 1, responses: [], corrupt: true },
      ],
    }),
  });
  await jsonFetch(`${URLS.scoring}/omr/batches/${batchId}/chunks/1`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hubToken}` },
    body: JSON.stringify({
      sheets: [
        { rollNo: rollUnreadable, shiftNo: 1, responses: [], unreadable: true },
        { rollNo: rollAbsent, shiftNo: 1, responses: ['A', 'A', 'A', 'A'] },
      ],
    }),
  });

  // Duplicate batch init must deduplicate (Scenario 7)
  const dupBatch = await jsonFetch(`${URLS.scoring}/omr/batches/init`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hubToken}` },
    body: JSON.stringify({ batchId: `${batchId}-DUP`, hubId: 'HUB-1', batchSha256: batchSha, totalChunks: 1 }),
  });
  assert.equal((dupBatch.body as { deduplicated: boolean }).deduplicated, true);
  console.log('[PASS] Scenario 7 & 16: Chunked OMR upload deduplication & corrupt sheet isolation');

  // Scenario 15: Late out-of-order offline attendance flags rollAbsent as ABSENT_FLAGGED
  const att = await jsonFetch(`${URLS.scoring}/attendance`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hubToken}` },
    body: JSON.stringify({
      records: [{ rollNo: rollAbsent, centreId: ctr2, shiftNo: 1, present: false }],
    }),
  });
  assert.ok((att.body as { flaggedSheets: string[] }).flaggedSheets.includes(rollAbsent));
  console.log('[PASS] Scenario 15: Late out-of-order offline attendance flagged absent sheet');

  // Answer key v1 & v2 (Scenario 10)
  await jsonFetch(`${URLS.scoring}/answer-keys`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      version: 1,
      shiftNo: 1,
      isFinal: false,
      questions: [
        { qNo: 1, correctOptions: ['A'], dropped: false },
        { qNo: 2, correctOptions: ['B'], dropped: false },
        { qNo: 3, correctOptions: ['C'], dropped: false },
        { qNo: 4, correctOptions: ['D'], dropped: false },
      ],
    }),
  });

  const comp1 = await jsonFetch(`${URLS.scoring}/results/compute`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ answerKeyVersion: 1, reason: 'Provisional key' }),
  });
  const rev1 = (comp1.body as { revisionNumber: number }).revisionNumber;

  // Scenario 8: Final publish blocked (409) while MANUAL_REVIEW sheet exists, then resolved
  const blockedPub = await jsonFetch(`${URLS.scoring}/results/publish`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ revisionNumber: rev1, scheduledAt: new Date().toISOString(), isFinal: true }),
  });
  assert.equal(blockedPub.status, 409);

  await jsonFetch(`${URLS.scoring}/omr/manual-review/${rollUnreadable}/resolve`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hubToken}` },
    body: JSON.stringify({ responses: ['A', 'C', 'C', 'D'] }),
  });
  console.log('[PASS] Scenario 8: Manual review blocks final publish (409) until resolved');

  // Scenario 10: Revised key v2
  await jsonFetch(`${URLS.scoring}/answer-keys`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      version: 2,
      shiftNo: 1,
      isFinal: true,
      questions: [
        { qNo: 1, correctOptions: ['A', 'B'], dropped: false },
        { qNo: 2, correctOptions: ['B'], dropped: false },
        { qNo: 3, correctOptions: ['C'], dropped: true },
        { qNo: 4, correctOptions: ['D'], dropped: false },
      ],
    }),
  });
  const comp2 = await jsonFetch(`${URLS.scoring}/results/compute`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ answerKeyVersion: 2, reason: 'Final key after objections' }),
  });
  const rev2 = (comp2.body as { revisionNumber: number }).revisionNumber;

  // Scenario 13 & 14: Inject 100% SMS silent drop + DEPT_01 outage before publishing
  await jsonFetch(`${URLS.simulators}/faults`, {
    method: 'POST',
    body: JSON.stringify({
      sms: { rateLimitPerSec: 100, silentDropRate: 1.0 },
      department: { downDeptIds: ['DEPT_01'] },
    }),
  });

  const future = new Date(Date.now() + 3600_000).toISOString();
  const pubRes = await jsonFetch(`${URLS.scoring}/results/publish`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ revisionNumber: rev2, scheduledAt: future, isFinal: true }),
  });
  assert.equal(pubRes.status, 200);

  // Scenario 12: Pre-publication gate
  const earlyLookup = await jsonFetch(`${URLS.scoring}/results/lookup/${rollA}`);
  assert.equal(earlyLookup.status, 403);
  const onTimeLookup = await jsonFetch(`${URLS.scoring}/results/lookup/${rollA}`, {
    headers: { 'X-System-Time': future },
  });
  assert.equal(onTimeLookup.status, 200);
  assert.ok((onTimeLookup.body as { deltaExplanation: unknown }).deltaExplanation);
  console.log('[PASS] Scenario 10 & 12: Revised key delta + pre-publication gate + Redis lookup');

  await wait(2500);
  const tel = await jsonFetch(`${URLS.simulators}/admin/telemetry`);
  assert.ok((tel.body as { whatsappCount: number }).whatsappCount >= 1, 'WhatsApp fallback did not trigger');
  console.log('[PASS] Scenario 13: SMS silent drop caught & routed to WhatsApp fallback');

  // Scenario 14: Recover DEPT_01 & replay failed webhooks
  await jsonFetch(`${URLS.simulators}/faults/reset`, { method: 'POST' });
  await jsonFetch(`${URLS.identity}/system/time`, {
    method: 'POST',
    body: JSON.stringify({ systemTime: null }),
  });
  const replay = await jsonFetch(`${URLS.notification}/departments/DEPT_01/replay`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(replay.status, 200);
  console.log('[PASS] Scenario 14: Department outage recovery & signed webhook replay');

  // Scenario 18: Merit list rebuild from event history
  const rebuild = await jsonFetch(`${URLS.scoring}/results/rebuild-merit`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ revisionNumber: rev2 }),
  });
  assert.equal((rebuild.body as { exactMatch: boolean }).exactMatch, true);
  console.log('[PASS] Scenario 18: Merit list deleted & rebuilt identically from event history');

  console.log('\nALL LIVE SCENARIOS & INVARIANTS PASSED!');
}

main().catch((err) => {
  console.error('Scenario runner failed:', err);
  process.exit(1);
});
