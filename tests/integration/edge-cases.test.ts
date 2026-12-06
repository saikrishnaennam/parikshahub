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
  computeNormalisationStats,
  rankMeritList,
} from '../../services/scoring-result/src/scoringEngine.js';

// --- Payment & Refund Edge Cases (Invariant 1) ---

test('Edge 1: Failed callback followed by late CAPTURED callback transitions FAILED -> CAPTURED', () => {
  const rec: LedgerRecord = {
    id: 'p1',
    applicantId: 'a1',
    purpose: 'EXAM_FEE',
    purposeRef: 'SSRB26',
    amountInr: 500,
    status: 'FAILED',
    gatewayTxnId: 'TXN-1',
    refundId: null,
  };
  const res = transitionPaymentOnCallback(rec, 'CAPTURED', 'CAPTURED');
  assert.equal(res.nextStatus, 'CAPTURED');
  assert.equal(res.changed, true);
});

test('Edge 2: Callback FAILED when gateway query says CAPTURED resolves to CAPTURED', () => {
  const rec: LedgerRecord = {
    id: 'p2',
    applicantId: 'a2',
    purpose: 'EXAM_FEE',
    purposeRef: 'SSRB26',
    amountInr: 500,
    status: 'PENDING',
    gatewayTxnId: 'TXN-2',
    refundId: null,
  };
  const res = transitionPaymentOnCallback(rec, 'FAILED', 'CAPTURED');
  assert.equal(res.nextStatus, 'CAPTURED');
  assert.equal(res.conflictResolved, true);
});

test('Edge 3: Duplicate FAILED callback on already FAILED record is a no-op', () => {
  const rec: LedgerRecord = {
    id: 'p3',
    applicantId: 'a3',
    purpose: 'EXAM_FEE',
    purposeRef: 'SSRB26',
    amountInr: 500,
    status: 'FAILED',
    gatewayTxnId: 'TXN-3',
    refundId: null,
  };
  const res = transitionPaymentOnCallback(rec, 'FAILED');
  assert.equal(res.nextStatus, 'FAILED');
  assert.equal(res.changed, false);
});

test('Edge 4: Refund cannot be initiated on PENDING, FAILED, or REFUND_PENDING records', () => {
  for (const status of ['PENDING', 'FAILED', 'REFUND_PENDING', 'REFUNDED'] as const) {
    assert.equal(
      canInitiateRefund({
        id: 'p',
        applicantId: 'a',
        purpose: 'OBJECTION_FEE',
        purposeRef: 'o',
        amountInr: 100,
        status,
        gatewayTxnId: 'T',
        refundId: null,
      }),
      false
    );
  }
});

test('Edge 5: Refund cannot be initiated if refundId is already set even if status=CAPTURED', () => {
  assert.equal(
    canInitiateRefund({
      id: 'p',
      applicantId: 'a',
      purpose: 'OBJECTION_FEE',
      purposeRef: 'o',
      amountInr: 100,
      status: 'CAPTURED',
      gatewayTxnId: 'T',
      refundId: 'REF-EXISTING',
    }),
    false
  );
});

// --- Allocation & Admit Card Edge Cases (Invariants 2 & 3) ---

test('Edge 6: Allocation tie-breaks equal appliedAt by applicantId lexicographically', () => {
  const cands = [
    {
      applicantId: 'cand-z',
      appliedAt: '2026-12-01T10:00:00.000Z',
      disabilityGroundFloor: false,
      requiresScribe: false,
      prefDistrict1: 'D1',
      prefDistrict2: 'D2',
      prefDistrict3: 'D3',
    },
    {
      applicantId: 'cand-a',
      appliedAt: '2026-12-01T10:00:00.000Z',
      disabilityGroundFloor: false,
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
      groundFloorCapacity: 0,
      scribeCapacity: 0,
      allocatedStandard: 0,
      allocatedGroundFloor: 0,
      allocatedScribe: 0,
    },
  ];
  const res = allocateSeatsDeterministically(cands, shifts);
  assert.equal(res.allocations.length, 1);
  assert.equal(res.allocations[0]?.applicantId, 'cand-a');
  assert.deepEqual(res.unallocated, ['cand-z']);
});

test('Edge 7: Cancelled centres are completely skipped during allocation', () => {
  const res = allocateSeatsDeterministically(
    [
      {
        applicantId: 'a1',
        appliedAt: '2026-12-01T09:00:00Z',
        disabilityGroundFloor: false,
        requiresScribe: false,
        prefDistrict1: 'D1',
        prefDistrict2: 'D2',
        prefDistrict3: 'D3',
      },
    ],
    [
      {
        id: 'C1-S1',
        centreId: 'C1',
        district: 'D1',
        shiftNo: 1,
        cancelled: true,
        standardCapacity: 100,
        groundFloorCapacity: 10,
        scribeCapacity: 5,
        allocatedStandard: 0,
        allocatedGroundFloor: 0,
        allocatedScribe: 0,
      },
      {
        id: 'C2-S1',
        centreId: 'C2',
        district: 'D2',
        shiftNo: 1,
        cancelled: false,
        standardCapacity: 10,
        groundFloorCapacity: 0,
        scribeCapacity: 0,
        allocatedStandard: 0,
        allocatedGroundFloor: 0,
        allocatedScribe: 0,
      },
    ]
  );
  assert.equal(res.allocations[0]?.centreId, 'C2');
});

test('Edge 8: Scribe candidate only consumes scribeCapacity, never standardCapacity', () => {
  const res = allocateSeatsDeterministically(
    [
      {
        applicantId: 's1',
        appliedAt: '2026-12-01T09:00:00Z',
        disabilityGroundFloor: true,
        requiresScribe: true,
        prefDistrict1: 'D1',
        prefDistrict2: 'D2',
        prefDistrict3: 'D3',
      },
    ],
    [
      {
        id: 'C1-S1',
        centreId: 'C1',
        district: 'D1',
        shiftNo: 1,
        cancelled: false,
        standardCapacity: 50,
        groundFloorCapacity: 10,
        scribeCapacity: 0,
        allocatedStandard: 0,
        allocatedGroundFloor: 0,
        allocatedScribe: 0,
      },
    ]
  );
  assert.equal(res.allocations.length, 0);
  assert.deepEqual(res.unallocated, ['s1']);
});

test('Edge 9: District preferences 1 -> 2 -> 3 -> global fallback order', () => {
  const res = allocateSeatsDeterministically(
    [
      {
        applicantId: 'a1',
        appliedAt: '2026-12-01T09:00:00Z',
        disabilityGroundFloor: false,
        requiresScribe: false,
        prefDistrict1: 'D1',
        prefDistrict2: 'D2',
        prefDistrict3: 'D3',
      },
    ],
    [
      {
        id: 'C9-S1',
        centreId: 'C9',
        district: 'D9',
        shiftNo: 1,
        cancelled: false,
        standardCapacity: 5,
        groundFloorCapacity: 0,
        scribeCapacity: 0,
        allocatedStandard: 0,
        allocatedGroundFloor: 0,
        allocatedScribe: 0,
      },
      {
        id: 'C3-S1',
        centreId: 'C3',
        district: 'D3',
        shiftNo: 1,
        cancelled: false,
        standardCapacity: 5,
        groundFloorCapacity: 0,
        scribeCapacity: 0,
        allocatedStandard: 0,
        allocatedGroundFloor: 0,
        allocatedScribe: 0,
      },
    ]
  );
  assert.equal(res.allocations[0]?.centreId, 'C3');
});

test('Edge 10: PDF generator escapes parentheses and backslashes safely', () => {
  const buf = generateAdmitCardPdf({
    rollNo: 'SSRB26-0000009',
    fullName: 'Test (Candidate)\\Name',
    applicantId: 'app-9',
    centreId: 'C1',
    shiftNo: 2,
    seatType: 'SCRIBE',
    seatNumber: 4,
    photoObjectKey: 'photos/app-9.png',
    qrToken: 'QR-9',
    version: 2,
  });
  const text = buf.toString('utf8');
  assert.ok(text.includes('Test CandidateName'));
  assert.ok(text.includes('%PDF-1.4'));
});

// --- Scoring, Normalisation & Merit Edge Cases (Invariants 4, 5, 7) ---

test('Edge 11: All blank responses score 0 unless questions are dropped (+1 each)', () => {
  const key = [
    { qNo: 1, correctOptions: ['A'], dropped: false },
    { qNo: 2, correctOptions: ['B'], dropped: true },
    { qNo: 3, correctOptions: ['C'], dropped: false },
  ];
  const res = scoreSheet(['', null, '   '], key);
  assert.equal(res.rawMarks, 1);
  assert.equal(res.blankCount, 2);
  assert.equal(res.wrongCount, 0);
});

test('Edge 12: Case-insensitive OMR responses & negative total marks', () => {
  const key = [
    { qNo: 1, correctOptions: ['A'], dropped: false },
    { qNo: 2, correctOptions: ['B'], dropped: false },
    { qNo: 3, correctOptions: ['C'], dropped: false },
  ];
  const res = scoreSheet(['d', 'a', 'b'], key);
  assert.equal(res.rawMarks, -0.75);
  assert.equal(res.wrongCount, 3);
});

test('Edge 13: Normalisation handles shiftSd === 0 without NaN/Infinity', () => {
  const norm = normaliseMarks(50, 50, 0, 10, 60);
  assert.equal(norm, 60);
});

test('Edge 14: Normalisation rounds to exactly 2 decimal places', () => {
  const norm = normaliseMarks(71, 65, 9, 11, 68);
  assert.equal(norm, 75.33);
});

test('Edge 15: computeNormalisationStats computes multi-shift means and SDs accurately', () => {
  const map = new Map<number, number[]>([
    [1, [10, 20]],
    [2, [30, 40]],
  ]);
  const stats = computeNormalisationStats(map);
  assert.equal(stats.shiftStats[1]?.mean, 15);
  assert.equal(stats.shiftStats[2]?.mean, 35);
  assert.equal(stats.overallMean, 25);
});

test('Edge 16: Merit ranking breaks ties by wrongCount ASC, then DOB ASC, then rollNo ASC', () => {
  const ranked = rankMeritList(
    [
      {
        applicantId: 'u3',
        rollNo: 'R3',
        dob: '1998-01-01',
        shiftNo: 1,
        sheetObjectKey: 'k3',
        sheetSha256: 'h3',
        rawMarks: 80,
        wrongCount: 4,
        normalisedMarks: 85,
      },
      {
        applicantId: 'u2',
        rollNo: 'R2',
        dob: '1999-01-01',
        shiftNo: 1,
        sheetObjectKey: 'k2',
        sheetSha256: 'h2',
        rawMarks: 80,
        wrongCount: 2,
        normalisedMarks: 85,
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
        normalisedMarks: 85,
      },
    ],
    ['DEPT_01', 'DEPT_02'],
    2
  );
  assert.deepEqual(
    ranked.map((r) => r.applicantId),
    ['u1', 'u2', 'u3']
  );
  assert.equal(ranked[0]?.selectedDeptId, 'DEPT_01');
  assert.equal(ranked[1]?.selectedDeptId, 'DEPT_02');
  assert.equal(ranked[2]?.selectedDeptId, null); // outside totalPosts=2
});

// --- Event Versioning & Auth Edge Cases (Scenario 17, Invariant 10) ---

test('Edge 17: ResultPublished v1 event upcasts cleanly to v2', () => {
  const v1 = createDomainEvent('ResultPublished', 'scoring-result-service', 'c1', { examId: 'SSRB26' }, 'v1');
  const up = upcastEvent(v1);
  assert.equal(up.schemaVersion, 'v2');
  assert.equal(up.payload.revisionNumber, 1);
  assert.equal(typeof up.payload.reason, 'string');
});

test('Edge 18: Expired or tampered JWT is rejected', () => {
  const expired = signJwt({ sub: 'u1', role: 'candidate' }, -10);
  assert.equal(verifyJwt(expired), null);

  const valid = signJwt({ sub: 'u1', role: 'candidate' }, 3600);
  const tampered = valid.slice(0, -4) + 'XXXX';
  assert.equal(verifyJwt(tampered), null);
});

test('Edge 19: HMAC signature rejects tampered timestamp or body', () => {
  const body = '{"deptId":"DEPT_01"}';
  const sig = signHmacPayload(body, 'sec', '1000');
  assert.equal(verifyHmacPayload(body, 'sec', '1001', sig), false);
  assert.equal(verifyHmacPayload('{"deptId":"DEPT_02"}', 'sec', '1000', sig), false);
});
