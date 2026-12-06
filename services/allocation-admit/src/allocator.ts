export interface CandidateInput {
  applicantId: string;
  appliedAt: string; // ISO timestamp
  disabilityGroundFloor: boolean;
  requiresScribe: boolean;
  prefDistrict1: string;
  prefDistrict2: string;
  prefDistrict3: string;
}

export interface CentreShiftState {
  id: string;
  centreId: string;
  district: string;
  shiftNo: number;
  cancelled: boolean;
  standardCapacity: number;
  groundFloorCapacity: number;
  scribeCapacity: number;
  allocatedStandard: number;
  allocatedGroundFloor: number;
  allocatedScribe: number;
}

export interface SeatAllocationResult {
  applicantId: string;
  rollNo: string;
  centreId: string;
  centreShiftId: string;
  shiftNo: number;
  seatType: 'STANDARD' | 'GROUND_FLOOR' | 'SCRIBE';
  seatNumber: number;
}

type SeatType = 'STANDARD' | 'GROUND_FLOOR' | 'SCRIBE';

function getSeatBucket(c: CandidateInput): SeatType {
  if (c.requiresScribe) return 'SCRIBE';
  if (c.disabilityGroundFloor) return 'GROUND_FLOOR';
  return 'STANDARD';
}

function hasCapacity(shift: CentreShiftState, seatType: SeatType): boolean {
  if (shift.cancelled) return false;
  if (seatType === 'SCRIBE') return shift.allocatedScribe < shift.scribeCapacity;
  if (seatType === 'GROUND_FLOOR') return shift.allocatedGroundFloor < shift.groundFloorCapacity;
  return shift.allocatedStandard < shift.standardCapacity;
}

function consumeCapacity(shift: CentreShiftState, seatType: SeatType): number {
  if (seatType === 'SCRIBE') {
    shift.allocatedScribe += 1;
    return shift.allocatedScribe;
  }
  if (seatType === 'GROUND_FLOOR') {
    shift.allocatedGroundFloor += 1;
    return shift.allocatedGroundFloor;
  }
  shift.allocatedStandard += 1;
  return shift.allocatedStandard;
}

/**
 * Deterministic Seat Allocation Engine (Invariants 2 & 3).
 * Time Complexity: O(N log N + M) where N = candidates and M = centre-shifts.
 * - Pre-parses appliedAt timestamps once before sorting (avoids O(N log N) Date allocations).
 * - Uses monotonic head-pointers per (district, seatType) and global fallback per seatType
 *   so each shift is scanned at most once per seatType (O(M) total instead of O(N * M)).
 */
export function allocateSeatsDeterministically(
  candidates: CandidateInput[],
  shifts: CentreShiftState[],
  startingRollSeq = 1
): { allocations: SeatAllocationResult[]; unallocated: string[] } {
  const sortedCandidates = candidates
    .map((c) => ({ c, appliedMs: Date.parse(c.appliedAt) }))
    .sort((a, b) => a.appliedMs - b.appliedMs || a.c.applicantId.localeCompare(b.c.applicantId));

  const shiftPool: CentreShiftState[] = shifts
    .filter((s) => !s.cancelled)
    .map((s) => ({ ...s }))
    .sort((a, b) => a.shiftNo - b.shiftNo || a.centreId.localeCompare(b.centreId));

  const shiftsByDistrict = new Map<string, CentreShiftState[]>();
  for (const shift of shiftPool) {
    let list = shiftsByDistrict.get(shift.district);
    if (!list) {
      list = [];
      shiftsByDistrict.set(shift.district, list);
    }
    list.push(shift);
  }

  // Monotonic cursors: once a shift's bucket is full, it is never revisited.
  const districtCursors = new Map<string, number>();
  const globalCursors: Record<SeatType, number> = {
    STANDARD: 0,
    GROUND_FLOOR: 0,
    SCRIBE: 0,
  };

  function findNextInDistrict(district: string, seatType: SeatType): CentreShiftState | undefined {
    const list = shiftsByDistrict.get(district);
    if (!list) return undefined;
    const key = `${district}:${seatType}`;
    let idx = districtCursors.get(key) ?? 0;
    while (idx < list.length && !hasCapacity(list[idx]!, seatType)) {
      idx += 1;
    }
    districtCursors.set(key, idx);
    return list[idx];
  }

  function findNextGlobal(seatType: SeatType): CentreShiftState | undefined {
    let idx = globalCursors[seatType];
    while (idx < shiftPool.length && !hasCapacity(shiftPool[idx]!, seatType)) {
      idx += 1;
    }
    globalCursors[seatType] = idx;
    return shiftPool[idx];
  }

  const allocations: SeatAllocationResult[] = [];
  const unallocated: string[] = [];
  let rollSeq = startingRollSeq;

  for (const { c: cand } of sortedCandidates) {
    const seatType = getSeatBucket(cand);
    const chosenShift =
      findNextInDistrict(cand.prefDistrict1, seatType) ??
      findNextInDistrict(cand.prefDistrict2, seatType) ??
      findNextInDistrict(cand.prefDistrict3, seatType) ??
      findNextGlobal(seatType);

    if (!chosenShift) {
      unallocated.push(cand.applicantId);
      continue;
    }

    const seatNumber = consumeCapacity(chosenShift, seatType);
    const rollNo = `SSRB26-${String(rollSeq++).padStart(7, '0')}`;
    allocations.push({
      applicantId: cand.applicantId,
      rollNo,
      centreId: chosenShift.centreId,
      centreShiftId: chosenShift.id,
      shiftNo: chosenShift.shiftNo,
      seatType,
      seatNumber,
    });
  }

  return { allocations, unallocated };
}
