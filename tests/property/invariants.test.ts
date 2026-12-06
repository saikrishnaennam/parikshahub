import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import {
  transitionPaymentOnCallback,
  canInitiateRefund,
  type LedgerRecord,
} from '../../services/identity-payment/src/paymentLogic.js';
import {
  allocateSeatsDeterministically,
  type CandidateInput,
  type CentreShiftState,
} from '../../services/allocation-admit/src/allocator.js';
import { rankMeritList, type MeritCandidateInput } from '../../services/scoring-result/src/scoringEngine.js';

test('Property Test (Invariant 1): Payment & Refund state machine never double-captures or double-refunds', () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom<'CAPTURED' | 'FAILED'>('CAPTURED', 'FAILED'), { minLength: 1, maxLength: 10 }),
      fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }),
      (callbacks, refundAttempts) => {
        let record: LedgerRecord = {
          id: 'p1',
          applicantId: 'a1',
          purpose: 'OBJECTION_FEE',
          purposeRef: 'obj1',
          amountInr: 100,
          status: 'PENDING',
          gatewayTxnId: 'TXN-P1',
          refundId: null,
        };

        let captureCount = 0;
        for (const cb of callbacks) {
          const res = transitionPaymentOnCallback(record, cb);
          if (res.changed && res.nextStatus === 'CAPTURED') captureCount += 1;
          record = { ...record, status: res.nextStatus };
        }
        assert.ok(captureCount <= 1, 'Never captured more than once');

        let refundCount = 0;
        for (const tryRefund of refundAttempts) {
          if (tryRefund && canInitiateRefund(record)) {
            refundCount += 1;
            record = { ...record, status: 'REFUNDED', refundId: 'REF-1' };
          }
        }
        assert.ok(refundCount <= 1, 'Never refunded more than once');
      }
    ),
    { numRuns: 200 }
  );
});

test('Property Test (Invariants 2 & 3): Deterministic allocation never overfills & is order-independent', () => {
  const candidateArb = fc.record<CandidateInput>({
    applicantId: fc.uuid(),
    appliedAt: fc
      .integer({ min: 1700000000000, max: 1700100000000 })
      .map((ms) => new Date(ms).toISOString()),
    disabilityGroundFloor: fc.boolean(),
    requiresScribe: fc.boolean(),
    prefDistrict1: fc.constantFrom('D1', 'D2', 'D3'),
    prefDistrict2: fc.constantFrom('D1', 'D2', 'D3'),
    prefDistrict3: fc.constantFrom('D1', 'D2', 'D3'),
  });

  const shiftArb = fc.record<CentreShiftState>({
    id: fc.uuid(),
    centreId: fc.constantFrom('C1', 'C2', 'C3', 'C4'),
    district: fc.constantFrom('D1', 'D2', 'D3'),
    shiftNo: fc.integer({ min: 1, max: 3 }),
    cancelled: fc.boolean(),
    standardCapacity: fc.integer({ min: 0, max: 10 }),
    groundFloorCapacity: fc.integer({ min: 0, max: 5 }),
    scribeCapacity: fc.integer({ min: 0, max: 3 }),
    allocatedStandard: fc.constant(0),
    allocatedGroundFloor: fc.constant(0),
    allocatedScribe: fc.constant(0),
  });

  fc.assert(
    fc.property(
      fc.array(candidateArb, { minLength: 1, maxLength: 30 }),
      fc.array(shiftArb, { minLength: 1, maxLength: 8 }),
      (candidates, shifts) => {
        // Ensure unique applicantIds
        const uniqueCands = Array.from(new Map(candidates.map((c) => [c.applicantId, c])).values());
        const res1 = allocateSeatsDeterministically(uniqueCands, shifts);
        const res2 = allocateSeatsDeterministically([...uniqueCands].reverse(), shifts);

        // Invariant 3: Determinism
        assert.deepEqual(res1, res2);

        // Invariant 3: Each candidate holds at most 1 seat
        const seen = new Set(res1.allocations.map((a) => a.applicantId));
        assert.equal(seen.size, res1.allocations.length);

        // Invariant 2: No centre+shift exceeds capacity in any bucket
        const shiftMap = new Map(shifts.map((s) => [s.id, s]));
        const counts = new Map<string, { std: number; gf: number; scr: number }>();
        for (const a of res1.allocations) {
          const cur = counts.get(a.centreShiftId) ?? { std: 0, gf: 0, scr: 0 };
          if (a.seatType === 'STANDARD') cur.std += 1;
          else if (a.seatType === 'GROUND_FLOOR') cur.gf += 1;
          else cur.scr += 1;
          counts.set(a.centreShiftId, cur);

          const cap = shiftMap.get(a.centreShiftId)!;
          assert.equal(cap.cancelled, false);
          assert.ok(cur.std <= cap.standardCapacity);
          assert.ok(cur.gf <= cap.groundFloorCapacity);
          assert.ok(cur.scr <= cap.scribeCapacity);
        }
      }
    ),
    { numRuns: 150 }
  );
});

test('Property Test (Invariant 4/5): Merit ranking is strictly deterministic and monotonic', () => {
  const entryArb = fc.record<MeritCandidateInput>({
    applicantId: fc.uuid(),
    rollNo: fc.stringMatching(/^SSRB26-[0-9]{4}$/),
    dob: fc.integer({ min: 1985, max: 2005 }).map((y) => `${y}-06-15`),
    shiftNo: fc.integer({ min: 1, max: 3 }),
    sheetObjectKey: fc.constant('sheets/s1.json'),
    sheetSha256: fc.constant('abc123'),
    rawMarks: fc.double({ min: -10, max: 150, noNaN: true }),
    wrongCount: fc.integer({ min: 0, max: 50 }),
    normalisedMarks: fc.double({ min: 0, max: 150, noNaN: true }).map((n) => Math.round(n * 100) / 100),
  });

  fc.assert(
    fc.property(fc.array(entryArb, { minLength: 2, maxLength: 30 }), (entries) => {
      const unique = Array.from(new Map(entries.map((e) => [e.rollNo, e])).values());
      const r1 = rankMeritList(unique);
      const r2 = rankMeritList([...unique].reverse());
      assert.deepEqual(r1, r2);
      for (let i = 1; i < r1.length; i++) {
        assert.ok(r1[i - 1]!.normalisedMarks >= r1[i]!.normalisedMarks);
      }
    }),
    { numRuns: 100 }
  );
});
