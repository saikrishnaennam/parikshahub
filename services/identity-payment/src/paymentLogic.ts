export type PaymentStatus = 'PENDING' | 'CAPTURED' | 'FAILED' | 'REFUND_PENDING' | 'REFUNDED';

export interface LedgerRecord {
  id: string;
  applicantId: string;
  purpose: 'EXAM_FEE' | 'OBJECTION_FEE';
  purposeRef: string;
  amountInr: number;
  status: PaymentStatus;
  gatewayTxnId: string;
  refundId: string | null;
}

/**
 * Pure idempotent payment & refund state machine (Invariant 1).
 * Guarantees:
 * - Duplicate callbacks for CAPTURED/REFUNDED are no-ops.
 * - Callback vs status-query mismatch is resolved conservatively: CAPTURED wins if verified.
 * - Refunds can only transition CAPTURED -> REFUND_PENDING -> REFUNDED once.
 */
export function transitionPaymentOnCallback(
  current: LedgerRecord,
  callbackStatus: 'CAPTURED' | 'FAILED',
  gatewayQueriedStatus?: 'CAPTURED' | 'FAILED' | 'PENDING'
): { nextStatus: PaymentStatus; changed: boolean; conflictResolved: boolean } {
  if (current.status === 'CAPTURED' || current.status === 'REFUND_PENDING' || current.status === 'REFUNDED') {
    return { nextStatus: current.status, changed: false, conflictResolved: false };
  }

  // If gateway status query disagrees with callback, reconcile:
  // Only capture if either both agree on CAPTURED or gateway query confirms CAPTURED.
  if (gatewayQueriedStatus && gatewayQueriedStatus !== callbackStatus) {
    if (gatewayQueriedStatus === 'CAPTURED') {
      return { nextStatus: 'CAPTURED', changed: true, conflictResolved: true };
    }
    // Callback claimed CAPTURED, query says PENDING/FAILED -> stay PENDING for reconciliation
    return { nextStatus: current.status, changed: false, conflictResolved: true };
  }

  if (callbackStatus === 'CAPTURED') {
    return { nextStatus: 'CAPTURED', changed: true, conflictResolved: false };
  }

  return { nextStatus: 'FAILED', changed: current.status !== 'FAILED', conflictResolved: false };
}

export function canInitiateRefund(current: LedgerRecord): boolean {
  return current.status === 'CAPTURED' && current.refundId === null;
}
