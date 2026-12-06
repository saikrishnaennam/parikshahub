export interface AnswerKeyQuestion {
  qNo: number;
  correctOptions: string[]; // supports single or multi-correct
  dropped: boolean;
}

export interface SheetScoreResult {
  rawMarks: number;
  correctCount: number;
  wrongCount: number;
  blankCount: number;
}

/**
 * Scores a 150-question OMR response array against a versioned Answer Key.
 * Rules: +1 correct (any of correctOptions), -0.25 wrong, 0 blank, +1 dropped.
 */
export function scoreSheet(
  responses: Array<string | null>,
  keyQuestions: AnswerKeyQuestion[]
): SheetScoreResult {
  let rawMarks = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;

  const upperKeys = keyQuestions.map((q) => ({
    qNo: q.qNo,
    dropped: q.dropped,
    correctSet: new Set(q.correctOptions.map((o) => o.toUpperCase())),
  }));

  for (const q of upperKeys) {
    if (q.dropped) {
      rawMarks += 1;
      correctCount += 1;
      continue;
    }
    const ans = (responses[q.qNo - 1] ?? '').trim().toUpperCase();
    if (!ans) {
      blankCount += 1;
      continue;
    }
    if (q.correctSet.has(ans)) {
      rawMarks += 1;
      correctCount += 1;
    } else {
      rawMarks -= 0.25;
      wrongCount += 1;
    }
  }

  return {
    rawMarks: Math.round(rawMarks * 100) / 100,
    correctCount,
    wrongCount,
    blankCount,
  };
}

/**
 * Shift normalisation formula:
 * normalised = (raw - shift_mean) / shift_sd * overall_sd + overall_mean, rounded to 2 decimal places.
 */
export function normaliseMarks(
  raw: number,
  shiftMean: number,
  shiftSd: number,
  overallSd: number,
  overallMean: number
): number {
  if (shiftSd === 0) {
    return Math.round(overallMean * 100) / 100;
  }
  const val = ((raw - shiftMean) / shiftSd) * overallSd + overallMean;
  return Math.round(val * 100) / 100;
}

export interface ShiftStats {
  mean: number;
  sd: number;
}

export function computeNormalisationStats(
  scoresByShift: Map<number, number[]>
): { shiftStats: Record<number, ShiftStats>; overallMean: number; overallSd: number } {
  const all: number[] = [];
  const shiftStats: Record<number, ShiftStats> = {};

  for (const [shiftNo, vals] of scoresByShift.entries()) {
    all.push(...vals);
    shiftStats[shiftNo] = calcMeanSd(vals);
  }

  const overall = calcMeanSd(all);
  return {
    shiftStats,
    overallMean: overall.mean,
    overallSd: overall.sd,
  };
}

function calcMeanSd(vals: number[]): ShiftStats {
  if (vals.length === 0) return { mean: 0, sd: 1 };
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const variance = vals.reduce((acc, v) => acc + (v - mean) ** 2, 0) / vals.length;
  return {
    mean: Math.round(mean * 10000) / 10000,
    sd: Math.round(Math.sqrt(variance) * 10000) / 10000,
  };
}

export interface MeritCandidateInput {
  applicantId: string;
  rollNo: string;
  dob: string; // YYYY-MM-DD
  shiftNo: number;
  sheetObjectKey: string;
  sheetSha256: string;
  rawMarks: number;
  wrongCount: number;
  normalisedMarks: number;
}

export interface RankedMeritEntry extends MeritCandidateInput {
  meritRank: number;
  selectedDeptId: string | null;
}

/**
 * Deterministic Merit Ranking:
 * 1. normalisedMarks DESC
 * 2. wrongCount ASC
 * 3. dob ASC (earlier date of birth wins)
 * 4. rollNo ASC (tie-breaker)
 */
export function rankMeritList(
  entries: MeritCandidateInput[],
  departmentIds: string[] = ['DEPT_01', 'DEPT_02', 'DEPT_03', 'DEPT_04'],
  totalPosts = 3200
): RankedMeritEntry[] {
  const sorted = [...entries].sort((a, b) => {
    if (b.normalisedMarks !== a.normalisedMarks) {
      return b.normalisedMarks - a.normalisedMarks;
    }
    if (a.wrongCount !== b.wrongCount) {
      return a.wrongCount - b.wrongCount;
    }
    // ISO YYYY-MM-DD strings compare chronologically without allocating Date objects
    const dobDiff = a.dob.localeCompare(b.dob);
    if (dobDiff !== 0) {
      return dobDiff;
    }
    return a.rollNo.localeCompare(b.rollNo);
  });

  return sorted.map((entry, idx) => {
    const rank = idx + 1;
    const selectedDeptId =
      rank <= totalPosts && departmentIds.length > 0
        ? (departmentIds[idx % departmentIds.length] ?? null)
        : null;
    return {
      ...entry,
      meritRank: rank,
      selectedDeptId,
    };
  });
}
