import crypto from 'node:crypto';

export type SchemaVersion = 'v1' | 'v2';

export interface DomainEvent<T = Record<string, unknown>> {
  eventId: string;
  eventType: string;
  schemaVersion: SchemaVersion;
  correlationId: string;
  occurredAt: string;
  producer: string;
  payload: T;
}

export function createDomainEvent<T extends Record<string, unknown>>(
  eventType: string,
  producer: string,
  correlationId: string,
  payload: T,
  schemaVersion: SchemaVersion = 'v1',
  eventId: string = crypto.randomUUID()
): DomainEvent<T> {
  return {
    eventId,
    eventType,
    schemaVersion,
    correlationId,
    occurredAt: new Date().toISOString(),
    producer,
    payload,
  };
}

/**
 * Scenario 17: Event schema evolution upcaster / tolerant reader.
 * Supports v1 and v2 shapes of CandidatePhotoUpdated & ResultPublished events
 * seamlessly so old and new consumers coexist without breaking.
 */
export function upcastEvent(event: DomainEvent): DomainEvent {
  if (event.eventType === 'CandidatePhotoUpdated' && event.schemaVersion === 'v1') {
    const p = event.payload as {
      applicantId: string;
      photoObjectKey?: string;
      photoUrl?: string;
      updatedAt?: string;
    };
    return {
      ...event,
      schemaVersion: 'v2',
      payload: {
        applicantId: p.applicantId,
        photoObjectKey: p.photoObjectKey ?? p.photoUrl ?? '',
        photoSha256: 'legacy-v1-unhashed',
        priority: 10,
        updatedAt: p.updatedAt ?? event.occurredAt,
      },
    };
  }

  if (event.eventType === 'ResultPublished' && event.schemaVersion === 'v1') {
    const p = event.payload as {
      examId: string;
      revisionNumber?: number;
      publishedAt?: string;
    };
    return {
      ...event,
      schemaVersion: 'v2',
      payload: {
        examId: p.examId,
        revisionNumber: p.revisionNumber ?? 1,
        publishedAt: p.publishedAt ?? event.occurredAt,
        reason: 'Initial publication (upcasted from v1)',
        affectedCandidatesCount: 0,
      },
    };
  }

  return event;
}
