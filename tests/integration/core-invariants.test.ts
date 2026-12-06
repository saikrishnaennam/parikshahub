import test from 'node:test';
import assert from 'node:assert/strict';
import {
  upcastEvent,
  createDomainEvent,
  signJwt,
  verifyJwt,
  signHmacPayload,
  verifyHmacPayload,
} from '../../packages/shared/src/index.js';
import {
  transitionPaymentOnCallback,
  canInitiateRefund,
  type LedgerRecord,
} from '../../services/identity-payment/src/paymentLogic.js';
import { allocateSeatsDeterministically } from '../../services/allocation-admit/src/allocator.js';
import { generateAdmitCardPdf } from '../../services/allocation-admit/src/pdfGenerator.js';
import {
  scoreSheet,
  normaliseMarks,
  rankMeritList,
} from '../../services/scoring-result/src/scoringEngine.js';

test('Scenario 1: Payment timeout + duplicate/late callback idempotency', () => {
  const record: LedgerRecord = {
    id: 'pay-1',
    applicantId: 'app-1',
    purpose: 'EXAM_FEE',
    purposeRef: 'SSRB26',
    amountInr: 500,
    status: 'PENDING',
    gatewayTxnId: 'TXN-001',
    refundId: null,
  };

  // First callback arrives
  const first = transitionPaymentOnCallback(record, 'CAPTURED', 'CAPTURED');
  assert.equal(first.nextStatus, 'CAPTURED');
  assert.equal(first.changed, true);

  // Duplicate callback arrives an hour later
  const capturedRecord: LedgerRecord = { ...record, status: 'CAPTURED' };
  const dup = transitionPaymentOnCallback(capturedRecord, 'CAPTURED', 'CAPTURED');
  assert.equal(dup.nextStatus, 'CAPTURED');
  assert.equal(dup.changed, false);

  // Callback vs query mismatch: callback says CAPTURED, query says PENDING -> stay PENDING
  const mismatch = transitionPaymentOnCallback(record, 'CAPTURED', 'PENDING');
  assert.equal(mismatch.nextStatus, 'PENDING');
  assert.equal(mismatch.conflictResolved, true);
});

test('Scenario 9: Upheld objection refunded exactly once', () => {
  const objPay: LedgerRecord = {
    id: 'pay-2',
    applicantId: 'app-1',
    purpose: 'OBJECTION_FEE',
    purposeRef: 'obj-99',
    amountInr: 100,
    status: 'CAPTURED',
    gatewayTxnId: 'TXN-002',
    refundId: null,
  };
  assert.equal(canInitiateRefund(objPay), true);

  const alreadyRefunded: LedgerRecord = { ...objPay, status: 'REFUNDED', refundId: 'REF-TXN-002' };
  assert.equal(canInitiateRefund(alreadyRefunded), false);
});

test('Scenario 2: Deterministic allocation respects capacity & accessibility', () => {
  const candidates = [
    {
      applicantId: 'cand-b',
      appliedAt: '2026-12-01T10:05:00Z',
      disabilityGroundFloor: false,
      requiresScribe: false,
      prefDistrict1: 'D1',
      prefDistrict2: 'D2',
      prefDistrict3: 'D3',
    },
    {
      applicantId: 'cand-a',
      appliedAt: '2026-12-01T10:00:00Z',
      disabilityGroundFloor: true,
      requiresScribe: false,
      prefDistrict1: 'D1',
      prefDistrict2: 'D2',
      prefDistrict3: 'D3',
    },
  ];
  const shifts = [
    {
      id: 'C1-S1',
      centreId: 'C1',
      district: 'D1',
      shiftNo: 1,
      cancelled: false,
      standardCapacity: 1,
      groundFloorCapacity: 1,
      scribeCapacity: 0,
      allocatedStandard: 0,
      allocatedGroundFloor: 0,
      allocatedScribe: 0,
    },
  ];

  const run1 = allocateSeatsDeterministically(candidates, shifts);
  const run2 = allocateSeatsDeterministically([...candidates].reverse(), shifts);

  assert.deepEqual(run1, run2);
  assert.equal(run1.allocations.length, 2);
  const candA = run1.allocations.find((a) => a.applicantId === 'cand-a')!;
  assert.equal(candA.seatType, 'GROUND_FLOOR');
  assert.equal(candA.rollNo, 'SSRB26-0000001'); // earlier appliedAt
});

test('Scenario 4/5: Admit Card PDF generator produces valid PDF bytes', () => {
  const buf = generateAdmitCardPdf({
    rollNo: 'SSRB26-0000001',
    fullName: 'Aarav Sharma',
    applicantId: 'app-1',
    centreId: 'C1',
    shiftNo: 1,
    seatType: 'STANDARD',
    seatNumber: 1,
    photoObjectKey: 'photos/app-1/v1.png',
    qrToken: 'QR-123',
    version: 1,
  });
  assert.equal(buf.subarray(0, 8).toString('utf8'), '%PDF-1.4');
  assert.ok(buf.toString('utf8').includes('%%EOF'));
});

test('Scenario 10: Scoring (+1, -0.25, 0, dropped +1, multi-correct), Normalisation & Merit Tie-breakers', () => {
  const key = [
    { qNo: 1, correctOptions: ['A'], dropped: false },
    { qNo: 2, correctOptions: ['B', 'C'], dropped: false }, // multi-correct
    { qNo: 3, correctOptions: ['D'], dropped: true }, // dropped -> +1 for all
    { qNo: 4, correctOptions: ['A'], dropped: false },
  ];
  // Candidate answers: A (correct +1), C (multi-correct +1), '' (dropped +1), B (wrong -0.25) = 2.75
  const scored = scoreSheet(['A', 'C', '', 'B'], key);
  assert.equal(scored.rawMarks, 2.75);
  assert.equal(scored.wrongCount, 1);

  const norm = normaliseMarks(80, 70, 10, 12, 75);
  assert.equal(norm, 87);

  const ranked = rankMeritList([
    {
      applicantId: 'u2',
      rollNo: 'R2',
      dob: '1999-01-01',
      shiftNo: 1,
      sheetObjectKey: 'k2',
      sheetSha256: 'h2',
      rawMarks: 80,
      wrongCount: 2,
      normalisedMarks: 87,
    },
    {
      applicantId: 'u1',
      rollNo: 'R1',
      dob: '1998-01-01',
      shiftNo: 1,
      sheetObjectKey: 'k1',
      sheetSha256: 'h1',
      rawMarks: 80,
      wrongCount: 2,
      normalisedMarks: 87, // same marks & wrongCount -> earlier DOB wins!
    },
  ]);
  assert.equal(ranked[0]?.applicantId, 'u1');
  assert.equal(ranked[0]?.meritRank, 1);
  assert.equal(ranked[1]?.meritRank, 2);
});

test('Scenario 17: Event schema v1 -> v2 upcaster', () => {
  const v1 = createDomainEvent(
    'CandidatePhotoUpdated',
    'identity-payment-service',
    'corr-1',
    { applicantId: 'app-1', photoUrl: 'photos/app-1/old.png' },
    'v1'
  );
  const upcasted = upcastEvent(v1);
  assert.equal(upcasted.schemaVersion, 'v2');
  assert.equal(upcasted.payload.photoObjectKey, 'photos/app-1/old.png');
  assert.equal(upcasted.payload.priority, 10);
});

test('Invariant 10 & Dept HMAC verification', () => {
  const token = signJwt({ sub: 'cand-1', role: 'candidate' });
  const claims = verifyJwt(token);
  assert.equal(claims?.sub, 'cand-1');
  assert.equal(claims?.role, 'candidate');

  const payload = JSON.stringify({ deptId: 'DEPT_01', revision: 1 });
  const ts = '1765000000';
  const sig = signHmacPayload(payload, 'secret123', ts);
  assert.equal(verifyHmacPayload(payload, 'secret123', ts, sig), true);
  assert.equal(verifyHmacPayload(payload, 'wrongsecret', ts, sig), false);
});
