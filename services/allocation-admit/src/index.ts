import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import {
  BrokerClient,
  BUCKETS,
  correlationMiddleware,
  createDomainEvent,
  createMinioClient,
  createPool,
  createRedisClient,
  ensureBuckets,
  insertOutboxEvent,
  logError,
  logInfo,
  markEventProcessed,
  requireAuth,
  requireSelfOrAdmin,
  runMigrations,
  startOutboxRelay,
  withTransaction,
} from '@pariksha/shared';
import {
  allocateSeatsDeterministically,
  type CandidateInput,
  type CentreShiftState,
} from './allocator.js';
import { generateAdmitCardPdf } from './pdfGenerator.js';

const SERVICE_NAME = process.env.SERVICE_NAME ?? 'allocation-admit-service';
const ROLE = process.env.ROLE ?? 'api';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function bootstrap() {
  const pool = createPool(
    process.env.DATABASE_URL ?? 'postgres://pariksha:pariksha_secret@localhost:5432/allocation_admit_db'
  );
  await runMigrations(pool, path.join(__dirname, '../migrations'));

  const redis = createRedisClient(process.env.REDIS_URL);
  const broker = new BrokerClient(
    process.env.RABBITMQ_URL ?? 'amqp://pariksha:pariksha_secret@localhost:5672',
    SERVICE_NAME
  );

  const minio = createMinioClient();
  try {
    await ensureBuckets(minio);
  } catch (err) {
    logError(SERVICE_NAME, 'MinIO bucket init warning', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (ROLE === 'api') {
    try {
      await broker.connect();
      startOutboxRelay(pool, broker, SERVICE_NAME);

      // Sync candidate registration, fee payment, and high-priority photo updates
      await broker.consume(
        {
          queueName: 'allocation.candidate-sync',
          routingKeys: [
            'identity.applicant.registered',
            'identity.payment.exam_fee_paid',
            'identity.applicant.photo_updated',
          ],
          prefetch: 20,
        },
        async (event) => {
          await withTransaction(pool, async (client) => {
            const fresh = await markEventProcessed(client, event.eventId, 'allocation-candidate-sync');
            if (!fresh) return;

            if (event.eventType === 'ApplicantRegistered') {
              const p = event.payload as {
                applicantId: string;
                fullName: string;
                dob: string;
                phone: string;
                feeStatus: string;
                disabilityGroundFloor: boolean;
                requiresScribe: boolean;
                prefDistrict1: string;
                prefDistrict2: string;
                prefDistrict3: string;
                photoObjectKey: string;
                appliedAt: string;
              };
              await client.query(
                `INSERT INTO allocation_candidates (
                  applicant_id, full_name, dob, phone, disability_ground_floor, requires_scribe,
                  pref_district_1, pref_district_2, pref_district_3, photo_object_key, eligible, applied_at
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
                ON CONFLICT (applicant_id) DO NOTHING`,
                [
                  p.applicantId,
                  p.fullName,
                  p.dob,
                  p.phone,
                  p.disabilityGroundFloor,
                  p.requiresScribe,
                  p.prefDistrict1,
                  p.prefDistrict2,
                  p.prefDistrict3,
                  p.photoObjectKey,
                  p.feeStatus === 'WAIVED' || p.feeStatus === 'PAID',
                  p.appliedAt,
                ]
              );
            } else if (event.eventType === 'ExamFeePaid') {
              const p = event.payload as { applicantId: string };
              await client.query(`UPDATE allocation_candidates SET eligible = TRUE WHERE applicant_id = $1`, [
                p.applicantId,
              ]);
            } else if (event.eventType === 'CandidatePhotoUpdated') {
              // Scenario 5: Photo updated -> update photo & enqueue priority-10 admit card regeneration
              const p = event.payload as { applicantId: string; photoObjectKey: string };
              await client.query(`UPDATE allocation_candidates SET photo_object_key = $1 WHERE applicant_id = $2`, [
                p.photoObjectKey,
                p.applicantId,
              ]);
              const allocRes = await client.query<{
                roll_no: string;
                centre_id: string;
                centre_shift_id: string;
                shift_no: number;
              }>(`SELECT roll_no, centre_id, centre_shift_id, shift_no FROM seat_allocations WHERE applicant_id = $1`, [
                p.applicantId,
              ]);
              const alloc = allocRes.rows[0];
              if (alloc) {
                const ev = createDomainEvent('AdmitCardRequested', SERVICE_NAME, event.correlationId, {
                  applicantId: p.applicantId,
                  rollNo: alloc.roll_no,
                  centreId: alloc.centre_id,
                  centreShiftId: alloc.centre_shift_id,
                  shiftNo: alloc.shift_no,
                  photoObjectKey: p.photoObjectKey,
                  reason: 'PHOTO_UPDATED',
                });
                await insertOutboxEvent(client, ev, 'allocation.admit_card.generate', 10);
              }
            }
          });
        }
      );
    } catch (err) {
      logError(SERVICE_NAME, 'RabbitMQ init warning (HTTP API still starting)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const app = express();
    app.use(cors());
    app.use(express.json({ limit: '5mb' }));
    app.use(correlationMiddleware);

    app.get('/health', async (_req, res) => {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', service: SERVICE_NAME });
    });

    // Seed / Create Centres & 3 Shifts
    app.post('/centres', requireAuth(['admin']), async (req, res) => {
      const { centres } = req.body as {
        centres: Array<{
          id: string;
          district: string;
          name: string;
          standardCapacity: number;
          groundFloorCapacity: number;
          scribeCapacity: number;
        }>;
      };

      await withTransaction(pool, async (client) => {
        for (const c of centres) {
          await client.query(
            `INSERT INTO centres (id, district, name, cancelled) VALUES ($1, $2, $3, FALSE)
             ON CONFLICT (id) DO NOTHING`,
            [c.id, c.district, c.name]
          );
          for (const shiftNo of [1, 2, 3]) {
            const shiftId = `${c.id}-S${shiftNo}`;
            await client.query(
              `INSERT INTO centre_shifts (
                id, centre_id, district, shift_no, standard_capacity, ground_floor_capacity, scribe_capacity
              ) VALUES ($1,$2,$3,$4,$5,$6,$7)
              ON CONFLICT (id) DO NOTHING`,
              [shiftId, c.id, c.district, shiftNo, c.standardCapacity, c.groundFloorCapacity, c.scribeCapacity]
            );
          }
        }
      });

      res.status(201).json({ created: centres.length });
    });

    app.get('/centres', async (_req, res) => {
      const { rows } = await pool.query(
        `SELECT cs.*, c.name, c.cancelled FROM centre_shifts cs JOIN centres c ON c.id = cs.centre_id ORDER BY cs.centre_id, cs.shift_no`
      );
      res.json(rows);
    });

    // Deterministic Seat Allocation Run (Scenario 2)
    app.post('/allocations/run', requireAuth(['admin']), async (req, res) => {
      const result = await withTransaction(
        pool,
        async (client) => {
          // Advisory lock prevents concurrent allocation runs
          await client.query('SELECT pg_advisory_xact_lock(202601)');

          const candRows = await client.query<{
            applicant_id: string;
            applied_at: Date;
            disability_ground_floor: boolean;
            requires_scribe: boolean;
            pref_district_1: string;
            pref_district_2: string;
            pref_district_3: string;
            photo_object_key: string;
          }>(
            `SELECT ac.* FROM allocation_candidates ac
             LEFT JOIN seat_allocations sa ON sa.applicant_id = ac.applicant_id
             WHERE ac.eligible = TRUE AND sa.applicant_id IS NULL
             ORDER BY ac.applied_at ASC, ac.applicant_id ASC`
          );

          const shiftRows = await client.query<{
            id: string;
            centre_id: string;
            district: string;
            shift_no: number;
            cancelled: boolean;
            standard_capacity: number;
            ground_floor_capacity: number;
            scribe_capacity: number;
            allocated_standard: number;
            allocated_ground_floor: number;
            allocated_scribe: number;
          }>(
            `SELECT cs.*, c.cancelled FROM centre_shifts cs
             JOIN centres c ON c.id = cs.centre_id
             ORDER BY cs.shift_no ASC, cs.centre_id ASC
             FOR UPDATE OF cs`
          );

          const countRes = await client.query<{ cnt: string }>('SELECT COUNT(*) AS cnt FROM seat_allocations');
          const startingRollSeq = Number(countRes.rows[0]?.cnt ?? 0) + 1;

          const candidates: CandidateInput[] = candRows.rows.map((r) => ({
            applicantId: r.applicant_id,
            appliedAt: r.applied_at.toISOString(),
            disabilityGroundFloor: r.disability_ground_floor,
            requiresScribe: r.requires_scribe,
            prefDistrict1: r.pref_district_1,
            prefDistrict2: r.pref_district_2,
            prefDistrict3: r.pref_district_3,
          }));

          const shifts: CentreShiftState[] = shiftRows.rows.map((s) => ({
            id: s.id,
            centreId: s.centre_id,
            district: s.district,
            shiftNo: s.shift_no,
            cancelled: s.cancelled,
            standardCapacity: s.standard_capacity,
            groundFloorCapacity: s.ground_floor_capacity,
            scribeCapacity: s.scribe_capacity,
            allocatedStandard: s.allocated_standard,
            allocatedGroundFloor: s.allocated_ground_floor,
            allocatedScribe: s.allocated_scribe,
          }));

          const { allocations, unallocated } = allocateSeatsDeterministically(candidates, shifts, startingRollSeq);

          const photoMap = new Map(candRows.rows.map((c) => [c.applicant_id, c.photo_object_key]));

          for (const alloc of allocations) {
            await client.query(
              `INSERT INTO seat_allocations (
                applicant_id, roll_no, centre_id, centre_shift_id, shift_no, seat_type, seat_number, status
              ) VALUES ($1,$2,$3,$4,$5,$6,$7,'ACTIVE')`,
              [
                alloc.applicantId,
                alloc.rollNo,
                alloc.centreId,
                alloc.centreShiftId,
                alloc.shiftNo,
                alloc.seatType,
                alloc.seatNumber,
              ]
            );

            const col =
              alloc.seatType === 'SCRIBE'
                ? 'allocated_scribe'
                : alloc.seatType === 'GROUND_FLOOR'
                  ? 'allocated_ground_floor'
                  : 'allocated_standard';
            await client.query(`UPDATE centre_shifts SET ${col} = ${col} + 1 WHERE id = $1`, [alloc.centreShiftId]);

            const ev = createDomainEvent('AdmitCardRequested', SERVICE_NAME, req.correlationId, {
              applicantId: alloc.applicantId,
              rollNo: alloc.rollNo,
              centreId: alloc.centreId,
              centreShiftId: alloc.centreShiftId,
              shiftNo: alloc.shiftNo,
              photoObjectKey: photoMap.get(alloc.applicantId) ?? '',
              reason: 'INITIAL_ALLOCATION',
            });
            // Bulk run uses low priority (1) so urgent single updates (10) jump ahead
            await insertOutboxEvent(client, ev, 'allocation.admit_card.generate', 1);

            const seatAssignedEvent = createDomainEvent('SeatAllocated', SERVICE_NAME, req.correlationId, {
              applicantId: alloc.applicantId,
              rollNo: alloc.rollNo,
              centreId: alloc.centreId,
              shiftNo: alloc.shiftNo,
            });
            await insertOutboxEvent(client, seatAssignedEvent, 'allocation.seat.assigned', 5);
          }

          return { allocatedCount: allocations.length, unallocatedCount: unallocated.length };
        },
        'SERIALIZABLE'
      );

      // Mark pending status in Redis for Scenario 6
      res.json(result);
    });

    // Scenario 3: Single-Centre Cancellation & Selective Reallocation
    app.post('/centres/:centreId/cancel', requireAuth(['admin']), async (req, res) => {
      const { centreId } = req.params;
      const result = await withTransaction(
        pool,
        async (client) => {
          await client.query('SELECT pg_advisory_xact_lock(202601)');
          await client.query('UPDATE centres SET cancelled = TRUE WHERE id = $1', [centreId]);

          // Find ONLY candidates at the cancelled centre
          const affectedRes = await client.query<{
            applicant_id: string;
            roll_no: string;
            centre_shift_id: string;
            seat_type: 'STANDARD' | 'GROUND_FLOOR' | 'SCRIBE';
            applied_at: Date;
            disability_ground_floor: boolean;
            requires_scribe: boolean;
            pref_district_1: string;
            pref_district_2: string;
            pref_district_3: string;
            photo_object_key: string;
            phone: string;
          }>(
            `SELECT sa.applicant_id, sa.roll_no, sa.centre_shift_id, sa.seat_type,
                    ac.applied_at, ac.disability_ground_floor, ac.requires_scribe,
                    ac.pref_district_1, ac.pref_district_2, ac.pref_district_3,
                    ac.photo_object_key, ac.phone
             FROM seat_allocations sa
             JOIN allocation_candidates ac ON ac.applicant_id = sa.applicant_id
             WHERE sa.centre_id = $1 AND sa.status = 'ACTIVE'
             ORDER BY ac.applied_at ASC, sa.applicant_id ASC
             FOR UPDATE OF sa`,
            [centreId]
          );

          if (affectedRes.rows.length === 0) {
            return { reallocatedCount: 0, revokedQrTokens: [] as string[] };
          }

          // Free capacity on cancelled centre shifts & revoke old admit cards
          const revokedQrTokens: string[] = [];
          for (const row of affectedRes.rows) {
            const col =
              row.seat_type === 'SCRIBE'
                ? 'allocated_scribe'
                : row.seat_type === 'GROUND_FLOOR'
                  ? 'allocated_ground_floor'
                  : 'allocated_standard';
            await client.query(`UPDATE centre_shifts SET ${col} = GREATEST(0, ${col} - 1) WHERE id = $1`, [
              row.centre_shift_id,
            ]);

            const cardRes = await client.query<{ qr_token: string }>(
              `UPDATE admit_cards SET status = 'REVOKED', revoked_reason = 'CENTRE_CANCELLED'
               WHERE applicant_id = $1 AND status = 'VALID'
               RETURNING qr_token`,
              [row.applicant_id]
            );
            for (const c of cardRes.rows) {
              revokedQrTokens.push(c.qr_token);
            }
          }

          // Load remaining active shifts
          const shiftRows = await client.query<{
            id: string;
            centre_id: string;
            district: string;
            shift_no: number;
            cancelled: boolean;
            standard_capacity: number;
            ground_floor_capacity: number;
            scribe_capacity: number;
            allocated_standard: number;
            allocated_ground_floor: number;
            allocated_scribe: number;
          }>(
            `SELECT cs.*, c.cancelled FROM centre_shifts cs
             JOIN centres c ON c.id = cs.centre_id
             WHERE c.cancelled = FALSE
             ORDER BY cs.shift_no ASC, cs.centre_id ASC
             FOR UPDATE OF cs`
          );

          const shifts: CentreShiftState[] = shiftRows.rows.map((s) => ({
            id: s.id,
            centreId: s.centre_id,
            district: s.district,
            shiftNo: s.shift_no,
            cancelled: s.cancelled,
            standardCapacity: s.standard_capacity,
            groundFloorCapacity: s.ground_floor_capacity,
            scribeCapacity: s.scribe_capacity,
            allocatedStandard: s.allocated_standard,
            allocatedGroundFloor: s.allocated_ground_floor,
            allocatedScribe: s.allocated_scribe,
          }));

          const candidates: CandidateInput[] = affectedRes.rows.map((r) => ({
            applicantId: r.applicant_id,
            appliedAt: r.applied_at.toISOString(),
            disabilityGroundFloor: r.disability_ground_floor,
            requiresScribe: r.requires_scribe,
            prefDistrict1: r.pref_district_1,
            prefDistrict2: r.pref_district_2,
            prefDistrict3: r.pref_district_3,
          }));

          const { allocations } = allocateSeatsDeterministically(candidates, shifts, 1);
          const origMap = new Map(affectedRes.rows.map((r) => [r.applicant_id, r]));

          for (const alloc of allocations) {
            const orig = origMap.get(alloc.applicantId)!;
            await client.query(
              `UPDATE seat_allocations
               SET centre_id = $1, centre_shift_id = $2, shift_no = $3, seat_type = $4, seat_number = $5, allocated_at = NOW()
               WHERE applicant_id = $6`,
              [alloc.centreId, alloc.centreShiftId, alloc.shiftNo, alloc.seatType, alloc.seatNumber, alloc.applicantId]
            );

            const col =
              alloc.seatType === 'SCRIBE'
                ? 'allocated_scribe'
                : alloc.seatType === 'GROUND_FLOOR'
                  ? 'allocated_ground_floor'
                  : 'allocated_standard';
            await client.query(`UPDATE centre_shifts SET ${col} = ${col} + 1 WHERE id = $1`, [alloc.centreShiftId]);

            // Priority 10 admit card regeneration
            const admitEv = createDomainEvent('AdmitCardRequested', SERVICE_NAME, req.correlationId, {
              applicantId: alloc.applicantId,
              rollNo: orig.roll_no,
              centreId: alloc.centreId,
              centreShiftId: alloc.centreShiftId,
              shiftNo: alloc.shiftNo,
              photoObjectKey: orig.photo_object_key,
              reason: 'CENTRE_CANCELLED_REALLOCATION',
            });
            await insertOutboxEvent(client, admitEv, 'allocation.admit_card.generate', 10);

            // Notify affected candidate once
            const notifEv = createDomainEvent('CandidateReallocated', SERVICE_NAME, req.correlationId, {
              applicantId: alloc.applicantId,
              phone: orig.phone,
              rollNo: orig.roll_no,
              oldCentreId: centreId,
              newCentreId: alloc.centreId,
              shiftNo: alloc.shiftNo,
            });
            await insertOutboxEvent(client, notifEv, 'allocation.candidate.reallocated', 10);
          }

          return { reallocatedCount: allocations.length, revokedQrTokens };
        },
        'SERIALIZABLE'
      );

      // Immediately invalidate revoked QR tokens in Redis (Invariant 8)
      for (const qr of result.revokedQrTokens) {
        await redis.set(
          `pariksha:qr:${qr}`,
          JSON.stringify({ status: 'REVOKED', revokedReason: 'CENTRE_CANCELLED' })
        );
      }

      res.json(result);
    });

    // Scenario 6: Read-model Admit Card status (served strictly from Redis, fallback DB)
    app.get('/admit-cards/:applicantId/status', requireAuth(), requireSelfOrAdmin('applicantId'), async (req, res) => {
      const { applicantId } = req.params;
      const cached = await redis.get(`pariksha:admit_status:${applicantId}`);
      if (cached) {
        res.json(JSON.parse(cached));
        return;
      }
      const { rows } = await pool.query(
        `SELECT * FROM admit_cards WHERE applicant_id = $1 ORDER BY version DESC LIMIT 1`,
        [applicantId]
      );
      if (!rows[0]) {
        const alloc = await pool.query('SELECT * FROM seat_allocations WHERE applicant_id = $1', [applicantId]);
        if (alloc.rows[0]) {
          res.json({ status: 'GENERATING', applicantId, rollNo: alloc.rows[0].roll_no });
          return;
        }
        res.status(404).json({ status: 'NOT_ALLOCATED', applicantId });
        return;
      }
      res.json(rows[0]);
    });

    // Public QR verification endpoint (Invariant 8)
    app.get('/verify-qr/:qrToken', async (req, res) => {
      const { qrToken } = req.params;
      const cached = await redis.get(`pariksha:qr:${qrToken}`);
      if (cached) {
        res.json(JSON.parse(cached));
        return;
      }
      const { rows } = await pool.query(
        `SELECT applicant_id, roll_no, centre_id, shift_no, status, revoked_reason, version
         FROM admit_cards WHERE qr_token = $1`,
        [qrToken]
      );
      if (!rows[0]) {
        res.status(404).json({ status: 'INVALID', reason: 'QR_NOT_FOUND' });
        return;
      }
      res.json(rows[0]);
    });

    app.get('/allocations', requireAuth(['admin']), async (_req, res) => {
      const { rows } = await pool.query('SELECT * FROM seat_allocations ORDER BY roll_no ASC');
      res.json(rows);
    });

    const port = Number(process.env.PORT ?? 3002);
    app.listen(port, () => logInfo(SERVICE_NAME, `API listening on port ${port}`));
  } else {
    // WORKER MODE: Generates Admit Card PDFs & syncs Redis QR/Status read models
    await broker.consume(
      {
        queueName: 'allocation.admit_card.generate',
        routingKeys: ['allocation.admit_card.generate'],
        maxPriority: 10,
        prefetch: 10,
      },
      async (event) => {
        const p = event.payload as {
          applicantId: string;
          rollNo: string;
          centreId: string;
          centreShiftId: string;
          shiftNo: number;
          photoObjectKey: string;
          reason: string;
        };

        const cardResult = await withTransaction(pool, async (client) => {
          const fresh = await markEventProcessed(client, event.eventId, 'admit-card-worker');
          if (!fresh) return null;

          const candRes = await client.query<{ full_name: string }>(
            'SELECT full_name FROM allocation_candidates WHERE applicant_id = $1',
            [p.applicantId]
          );
          const allocRes = await client.query<{ seat_type: string; seat_number: number }>(
            'SELECT seat_type, seat_number FROM seat_allocations WHERE applicant_id = $1',
            [p.applicantId]
          );

          const prevCards = await client.query<{ id: string; qr_token: string; version: number }>(
            `UPDATE admit_cards SET status = 'REVOKED', revoked_reason = $2
             WHERE applicant_id = $1 AND status = 'VALID'
             RETURNING id, qr_token, version`,
            [p.applicantId, p.reason]
          );

          const maxVerRes = await client.query<{ max_ver: number | null }>(
            `SELECT MAX(version) AS max_ver FROM admit_cards WHERE applicant_id = $1`,
            [p.applicantId]
          );
          const nextVersion = (maxVerRes.rows[0]?.max_ver ?? 0) + 1;

          const cardId = crypto.randomUUID();
          const qrToken = `QR-${p.rollNo}-V${nextVersion}-${crypto.randomUUID().slice(0, 8)}`;
          const pdfObjectKey = `admit-cards/${p.applicantId}/v${nextVersion}-${p.rollNo}.pdf`;

          const pdfBuf = generateAdmitCardPdf({
            rollNo: p.rollNo,
            fullName: candRes.rows[0]?.full_name ?? 'Candidate',
            applicantId: p.applicantId,
            centreId: p.centreId,
            shiftNo: p.shiftNo,
            seatType: allocRes.rows[0]?.seat_type ?? 'STANDARD',
            seatNumber: allocRes.rows[0]?.seat_number ?? 1,
            photoObjectKey: p.photoObjectKey,
            qrToken,
            version: nextVersion,
          });

          try {
            await minio.putObject(BUCKETS.ADMIT_CARDS, pdfObjectKey, pdfBuf);
          } catch {
            // Best effort if MinIO unavailable
          }

          await client.query(
            `INSERT INTO admit_cards (
              id, applicant_id, roll_no, centre_id, centre_shift_id, shift_no,
              photo_object_key, pdf_object_key, qr_token, status, version
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'VALID',$10)`,
            [
              cardId,
              p.applicantId,
              p.rollNo,
              p.centreId,
              p.centreShiftId,
              p.shiftNo,
              p.photoObjectKey,
              pdfObjectKey,
              qrToken,
              nextVersion,
            ]
          );

          return {
            revokedTokens: prevCards.rows.map((r) => r.qr_token),
            statusRecord: {
              status: 'VALID',
              applicantId: p.applicantId,
              rollNo: p.rollNo,
              centreId: p.centreId,
              shiftNo: p.shiftNo,
              photoObjectKey: p.photoObjectKey,
              pdfObjectKey,
              qrToken,
              version: nextVersion,
            },
          };
        });

        if (cardResult) {
          for (const oldQr of cardResult.revokedTokens) {
            await redis.set(
              `pariksha:qr:${oldQr}`,
              JSON.stringify({ status: 'REVOKED', revokedReason: p.reason })
            );
          }
          await redis.set(
            `pariksha:qr:${cardResult.statusRecord.qrToken}`,
            JSON.stringify({
              status: 'VALID',
              applicantId: cardResult.statusRecord.applicantId,
              rollNo: cardResult.statusRecord.rollNo,
              centreId: cardResult.statusRecord.centreId,
              shiftNo: cardResult.statusRecord.shiftNo,
              version: cardResult.statusRecord.version,
            })
          );
          await redis.set(
            `pariksha:admit_status:${cardResult.statusRecord.applicantId}`,
            JSON.stringify(cardResult.statusRecord)
          );
          logInfo(SERVICE_NAME, 'Generated Admit Card', {
            applicantId: p.applicantId,
            version: cardResult.statusRecord.version,
            correlationId: event.correlationId,
          });
        }
      }
    );
    logInfo(SERVICE_NAME, 'Admit card worker started');
  }
}

bootstrap().catch((err) => {
  logError(SERVICE_NAME, 'Fatal startup error', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
