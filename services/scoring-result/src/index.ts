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
  getSystemTime,
  insertOutboxEvent,
  logError,
  logInfo,
  markEventProcessed,
  requireAuth,
  runMigrations,
  startOutboxRelay,
  withTransaction,
} from '@pariksha/shared';
import {
  computeNormalisationStats,
  normaliseMarks,
  rankMeritList,
  scoreSheet,
  type AnswerKeyQuestion,
  type MeritCandidateInput,
} from './scoringEngine.js';

const SERVICE_NAME = process.env.SERVICE_NAME ?? 'scoring-result-service';
const ROLE = process.env.ROLE ?? 'api';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface SheetInput {
  rollNo: string;
  applicantId?: string;
  shiftNo: number;
  responses: Array<string | null>;
  corrupt?: boolean;
  unreadable?: boolean;
}

async function bootstrap() {
  const pool = createPool(
    process.env.DATABASE_URL ?? 'postgres://pariksha:pariksha_secret@localhost:5432/scoring_result_db'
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

      // Sync candidates, seat allocations, and objection fee payments
      await broker.consume(
        {
          queueName: 'scoring.candidate-sync',
          routingKeys: [
            'identity.applicant.registered',
            'allocation.seat.assigned',
            'identity.payment.objection_fee_paid',
          ],
          prefetch: 20,
        },
        async (event) => {
          await withTransaction(pool, async (client) => {
            const fresh = await markEventProcessed(client, event.eventId, 'scoring-candidate-sync');
            if (!fresh) return;

            if (event.eventType === 'ApplicantRegistered') {
              const p = event.payload as {
                applicantId: string;
                fullName: string;
                dob: string;
                phone: string;
              };
              await client.query(
                `INSERT INTO scoring_candidates (applicant_id, full_name, dob, phone)
                 VALUES ($1,$2,$3,$4) ON CONFLICT (applicant_id) DO NOTHING`,
                [p.applicantId, p.fullName, p.dob, p.phone]
              );
            } else if (event.eventType === 'SeatAllocated') {
              const p = event.payload as {
                applicantId: string;
                rollNo: string;
                centreId: string;
                shiftNo: number;
              };
              await client.query(
                `UPDATE scoring_candidates SET roll_no = $1, centre_id = $2, shift_no = $3 WHERE applicant_id = $4`,
                [p.rollNo, p.centreId, p.shiftNo, p.applicantId]
              );
            } else if (event.eventType === 'ObjectionFeePaid') {
              const p = event.payload as { objectionId: string };
              await client.query(
                `UPDATE objections SET status = 'SUBMITTED' WHERE id = $1 AND status = 'PENDING_PAYMENT'`,
                [p.objectionId]
              );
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
    app.use(express.json({ limit: '15mb' }));
    app.use(correlationMiddleware);

    app.get('/health', async (_req, res) => {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', service: SERVICE_NAME });
    });

    // Scenario 7: Resumable Chunked OMR Upload with SHA-256 Batch Deduplication
    app.post('/omr/batches/init', requireAuth(['hub', 'admin']), async (req, res) => {
      const { batchId, hubId, batchSha256, totalChunks } = req.body as {
        batchId: string;
        hubId: string;
        batchSha256: string;
        totalChunks: number;
      };

      const existing = await pool.query('SELECT * FROM omr_upload_batches WHERE batch_sha256 = $1', [batchSha256]);
      if (existing.rows[0]) {
        res.json({ ...existing.rows[0], deduplicated: true });
        return;
      }

      const { rows } = await pool.query(
        `INSERT INTO omr_upload_batches (batch_id, hub_id, batch_sha256, total_chunks, status)
         VALUES ($1,$2,$3,$4,'UPLOADING')
         ON CONFLICT (batch_id) DO NOTHING
         RETURNING *`,
        [batchId, hubId, batchSha256, totalChunks]
      );
      res.status(201).json(rows[0] ?? { batchId, status: 'UPLOADING' });
    });

    app.post('/omr/batches/:batchId/chunks/:chunkIndex', requireAuth(['hub', 'admin']), async (req, res) => {
      const { batchId, chunkIndex } = req.params;
      const idx = Number(chunkIndex);
      const { sheets } = req.body as { sheets: SheetInput[] };

      const result = await withTransaction(pool, async (client) => {
        const batchRes = await client.query<{
          batch_id: string;
          status: string;
          received_chunks: number[];
          total_chunks: number;
        }>('SELECT * FROM omr_upload_batches WHERE batch_id = $1 FOR UPDATE', [batchId]);
        const batch = batchRes.rows[0];
        if (!batch) return { notFound: true };
        if (batch.status === 'COMPLETED' || batch.received_chunks.includes(idx)) {
          return { idempotentChunk: true, receivedChunks: batch.received_chunks };
        }

        for (const s of sheets) {
          const sheetBuf = Buffer.from(JSON.stringify(s), 'utf8');
          const sheetSha256 = crypto.createHash('sha256').update(sheetBuf).digest('hex');
          const objectKey = `sheets/${s.shiftNo}/${s.rollNo}-${sheetSha256.slice(0, 10)}.json`;

          try {
            await minio.putObject(BUCKETS.OMR_SHEETS, objectKey, sheetBuf);
          } catch {
            // Best effort if MinIO unavailable
          }

          // Check offline attendance record (Scenario 15)
          const attRes = await client.query<{ present: boolean }>(
            'SELECT present FROM attendance_records WHERE roll_no = $1',
            [s.rollNo]
          );
          const isAbsent = attRes.rows[0] && attRes.rows[0].present === false;

          let initialStatus: string = 'PENDING';
          let errorReason: string | null = null;
          if (isAbsent) {
            initialStatus = 'ABSENT_FLAGGED';
            errorReason = 'CANDIDATE_MARKED_ABSENT';
          } else if (s.corrupt) {
            initialStatus = 'CORRUPT';
            errorReason = 'CORRUPT_SHEET_IMAGE';
          } else if (s.unreadable) {
            initialStatus = 'MANUAL_REVIEW';
            errorReason = 'UNREADABLE_BY_OMR_SCANNER';
          }

          const candRes = await client.query<{ applicant_id: string }>(
            'SELECT applicant_id FROM scoring_candidates WHERE roll_no = $1',
            [s.rollNo]
          );
          const applicantId = s.applicantId ?? candRes.rows[0]?.applicant_id ?? null;

          const inserted = await client.query(
            `INSERT INTO omr_sheets (
              id, roll_no, applicant_id, shift_no, sheet_object_key, sheet_sha256, responses_json, status, error_reason
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
            ON CONFLICT (roll_no) DO NOTHING
            RETURNING id`,
            [
              crypto.randomUUID(),
              s.rollNo,
              applicantId,
              s.shiftNo,
              objectKey,
              sheetSha256,
              JSON.stringify(s.responses),
              initialStatus,
              errorReason,
            ]
          );

          if ((inserted.rowCount ?? 0) > 0) {
            if (initialStatus === 'CORRUPT') {
              // Scenario 16: Emit alert event, never block queue
              const alertEv = createDomainEvent('CorruptSheetDetected', SERVICE_NAME, req.correlationId, {
                rollNo: s.rollNo,
                shiftNo: s.shiftNo,
                sheetObjectKey: objectKey,
                reason: errorReason,
              });
              await insertOutboxEvent(client, alertEv, 'scoring.sheet.corrupt', 8);
            } else if (initialStatus === 'PENDING') {
              const ev = createDomainEvent('OmrSheetIngested', SERVICE_NAME, req.correlationId, {
                rollNo: s.rollNo,
                shiftNo: s.shiftNo,
                sheetObjectKey: objectKey,
                sheetSha256,
              });
              await insertOutboxEvent(client, ev, 'scoring.sheet.ingested', 5);
            }
          }
        }

        const updatedChunks = [...batch.received_chunks, idx].sort((a, b) => a - b);
        const completed = updatedChunks.length >= batch.total_chunks;
        await client.query(
          `UPDATE omr_upload_batches SET received_chunks = $1, status = $2 WHERE batch_id = $3`,
          [JSON.stringify(updatedChunks), completed ? 'COMPLETED' : 'UPLOADING', batchId]
        );

        return { receivedChunks: updatedChunks, completed };
      });

      if ('notFound' in result) {
        res.status(404).json({ error: 'Batch not found' });
        return;
      }
      res.json(result);
    });

    // Scenario 15: Offline Out-of-Order Attendance Reconciliation
    app.post('/attendance', requireAuth(['hub', 'admin']), async (req, res) => {
      const { records } = req.body as {
        records: Array<{ rollNo: string; centreId: string; shiftNo: number; present: boolean }>;
      };

      const flagged: string[] = [];
      await withTransaction(pool, async (client) => {
        for (const r of records) {
          await client.query(
            `INSERT INTO attendance_records (roll_no, centre_id, shift_no, present)
             VALUES ($1,$2,$3,$4)
             ON CONFLICT (roll_no) DO UPDATE SET present = EXCLUDED.present, recorded_at = NOW()`,
            [r.rollNo, r.centreId, r.shiftNo, r.present]
          );

          if (!r.present) {
            const upd = await client.query(
              `UPDATE omr_sheets SET status = 'ABSENT_FLAGGED', error_reason = 'LATE_ATTENDANCE_ABSENT'
               WHERE roll_no = $1 AND status IN ('PENDING', 'SCORED', 'MANUAL_REVIEW')
               RETURNING roll_no`,
              [r.rollNo]
            );
            if (upd.rows[0]) flagged.push(r.rollNo);
          }
        }
      });

      res.json({ recorded: records.length, flaggedSheets: flagged });
    });

    // Scenario 8: Manual Review Queue for Unreadable Sheets
    app.get('/omr/manual-review', requireAuth(['admin', 'hub']), async (_req, res) => {
      const { rows } = await pool.query(`SELECT * FROM omr_sheets WHERE status = 'MANUAL_REVIEW' ORDER BY created_at`);
      res.json(rows);
    });

    app.post('/omr/manual-review/:rollNo/resolve', requireAuth(['admin', 'hub']), async (req, res) => {
      const { rollNo } = req.params;
      const { responses } = req.body as { responses: Array<string | null> };
      const { rows } = await pool.query(
        `UPDATE omr_sheets SET responses_json = $1, status = 'PENDING', error_reason = NULL
         WHERE roll_no = $2 AND status = 'MANUAL_REVIEW'
         RETURNING *`,
        [JSON.stringify(responses), rollNo]
      );
      if (!rows[0]) {
        res.status(404).json({ error: 'Manual review sheet not found' });
        return;
      }
      res.json(rows[0]);
    });

    // Versioned Answer Keys
    app.post('/answer-keys', requireAuth(['admin']), async (req, res) => {
      const { version, shiftNo, isFinal, questions } = req.body as {
        version: number;
        shiftNo: number;
        isFinal: boolean;
        questions: AnswerKeyQuestion[];
      };

      await withTransaction(pool, async (client) => {
        await client.query(
          `INSERT INTO answer_keys (version, shift_no, is_final, questions_json)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (version, shift_no) DO UPDATE SET is_final = EXCLUDED.is_final, questions_json = EXCLUDED.questions_json`,
          [version, shiftNo, isFinal, JSON.stringify(questions)]
        );
        await client.query(
          `INSERT INTO merit_event_history (event_type, payload) VALUES ('AnswerKeyPublished', $1)`,
          [JSON.stringify({ version, shiftNo, isFinal, questions })]
        );
      });
      res.status(201).json({ version, shiftNo, isFinal });
    });

    // Objections (Scenario 9)
    app.post('/objections', requireAuth(['candidate', 'admin']), async (req, res) => {
      const { applicantId, shiftNo, questionNo, proposedAnswer } = req.body as {
        applicantId: string;
        shiftNo: number;
        questionNo: number;
        proposedAnswer: string;
      };
      const id = crypto.randomUUID();
      await pool.query(
        `INSERT INTO objections (id, applicant_id, shift_no, question_no, proposed_answer, status)
         VALUES ($1,$2,$3,$4,$5,'PENDING_PAYMENT')`,
        [id, applicantId, shiftNo, questionNo, proposedAnswer]
      );
      res.status(201).json({ objectionId: id, status: 'PENDING_PAYMENT' });
    });

    app.post('/objections/:objectionId/adjudicate', requireAuth(['admin']), async (req, res) => {
      const { objectionId } = req.params;
      const { decision } = req.body as { decision: 'UPHELD' | 'REJECTED' };

      const row = await withTransaction(pool, async (client) => {
        const { rows } = await client.query<{
          id: string;
          applicant_id: string;
          status: string;
        }>('SELECT * FROM objections WHERE id = $1 FOR UPDATE', [objectionId]);
        const obj = rows[0];
        if (!obj) return null;

        if (obj.status === 'UPHELD' || obj.status === 'REJECTED') {
          return { ...obj, idempotent: true };
        }

        await client.query('UPDATE objections SET status = $1 WHERE id = $2', [decision, objectionId]);
        if (decision === 'UPHELD') {
          const ev = createDomainEvent('ObjectionUpheld', SERVICE_NAME, req.correlationId, {
            objectionId,
            applicantId: obj.applicant_id,
          });
          await insertOutboxEvent(client, ev, 'scoring.objection.upheld', 8);
        }
        return { ...obj, status: decision };
      });

      if (!row) {
        res.status(404).json({ error: 'Objection not found' });
        return;
      }
      res.json(row);
    });

    // Compute Scores, Normalisation & Merit List (Scenarios 10, 11, 18)
    app.post('/results/compute', requireAuth(['admin']), async (req, res) => {
      const { answerKeyVersion, reason = 'Initial evaluation', normVersion } = req.body as {
        answerKeyVersion: number;
        reason?: string;
        normVersion?: number;
      };

      const computed = await computeAndPersistRevision(pool, answerKeyVersion, normVersion ?? answerKeyVersion, reason);
      res.json(computed);
    });

    // Scenario 12: Publish Results with Pre-Publication Gate -> Push to Redis CQRS Read Model
    app.post('/results/publish', requireAuth(['admin']), async (req, res) => {
      const { revisionNumber, scheduledAt, isFinal = true } = req.body as {
        revisionNumber: number;
        scheduledAt: string;
        isFinal?: boolean;
      };

      const currentSystemTime = await getSystemTime(redis, req);
      const scheduledDate = new Date(scheduledAt);

      // Invariant 6: Check unscored/manual-review sheets for final key
      if (isFinal) {
        const unscoredRes = await pool.query<{ cnt: string }>(
          `SELECT COUNT(*) AS cnt FROM omr_sheets WHERE status IN ('PENDING', 'MANUAL_REVIEW')`
        );
        const unscoredCount = Number(unscoredRes.rows[0]?.cnt ?? 0);
        if (unscoredCount > 0) {
          res.status(409).json({
            error: 'Cannot publish final result while unscored or manual-review sheets remain',
            unscoredCount,
          });
          return;
        }
      }

      const { rows } = await pool.query('SELECT * FROM candidate_scores WHERE revision_number = $1 ORDER BY merit_rank', [
        revisionNumber,
      ]);
      if (rows.length === 0) {
        res.status(404).json({ error: `No computed scores found for revision ${revisionNumber}` });
        return;
      }

      await withTransaction(pool, async (client) => {
        await client.query(
          `INSERT INTO result_publications (revision_number, answer_key_version, normalisation_version, scheduled_at, published_at, reason)
           VALUES ($1, $2, $3, $4, NOW(), $5)
           ON CONFLICT (revision_number) DO UPDATE SET scheduled_at = EXCLUDED.scheduled_at, published_at = NOW()`,
          [
            revisionNumber,
            rows[0].answer_key_version,
            rows[0].normalisation_version,
            scheduledDate.toISOString(),
            'Published',
          ]
        );

        const pubEvent = createDomainEvent(
          'ResultPublished',
          SERVICE_NAME,
          req.correlationId,
          {
            examId: 'SSRB26',
            revisionNumber,
            publishedAt: currentSystemTime.toISOString(),
            reason: rows[0].delta_explanation_json?.reason ?? 'Result published',
            affectedCandidatesCount: rows.length,
          },
          'v2'
        );
        await insertOutboxEvent(client, pubEvent, 'scoring.result.published', 8);

        // Emit per-department selection notifications
        const byDept = new Map<string, unknown[]>();
        for (const r of rows) {
          if (!r.selected_dept_id) continue;
          const list = byDept.get(r.selected_dept_id) ?? [];
          list.push({
            applicantId: r.applicant_id,
            rollNo: r.roll_no,
            meritRank: r.merit_rank,
            normalisedMarks: r.normalised_marks,
            revisionNumber,
          });
          byDept.set(r.selected_dept_id, list);
        }
        for (const [deptId, selected] of byDept.entries()) {
          const deptEv = createDomainEvent('DepartmentSelectionUpdated', SERVICE_NAME, req.correlationId, {
            deptId,
            revisionNumber,
            selectedCandidates: selected,
          });
          await insertOutboxEvent(client, deptEv, 'scoring.department.selection_updated', 8);
        }
      });

      // Push CQRS Read Model to Redis (pipeline for speed)
      const pipeline = redis.pipeline();
      pipeline.set(
        'pariksha:result_meta',
        JSON.stringify({
          revisionNumber,
          scheduledAt: scheduledDate.toISOString(),
          publishedAt: new Date().toISOString(),
          totalPublished: rows.length,
        })
      );
      for (const r of rows) {
        pipeline.set(
          `pariksha:result:${r.roll_no}`,
          JSON.stringify({
            revisionNumber: r.revision_number,
            applicantId: r.applicant_id,
            rollNo: r.roll_no,
            shiftNo: r.shift_no,
            sheetObjectKey: r.sheet_object_key,
            sheetSha256: r.sheet_sha256,
            answerKeyVersion: r.answer_key_version,
            normalisationVersion: r.normalisation_version,
            rawMarks: r.raw_marks,
            wrongCount: r.wrong_count,
            normalisedMarks: r.normalised_marks,
            meritRank: r.merit_rank,
            selectedDeptId: r.selected_dept_id,
            deltaExplanation: r.delta_explanation_json,
          })
        );
      }
      await pipeline.exec();

      res.json({ published: true, revisionNumber, count: rows.length, scheduledAt: scheduledDate.toISOString() });
    });

    // Scenario 12: High-throughput CQRS Result Lookup (reads strictly from Redis)
    app.get('/results/lookup/:rollNo', async (req, res) => {
      const metaRaw = await redis.get('pariksha:result_meta');
      if (!metaRaw) {
        res.status(403).json({ error: 'Results not yet published' });
        return;
      }
      const meta = JSON.parse(metaRaw) as { scheduledAt: string; revisionNumber: number };
      const now = await getSystemTime(redis, req);
      if (now.getTime() < new Date(meta.scheduledAt).getTime()) {
        res.status(403).json({
          error: 'Results not yet published',
          scheduledAt: meta.scheduledAt,
          currentSystemTime: now.toISOString(),
        });
        return;
      }

      const resultRaw = await redis.get(`pariksha:result:${req.params.rollNo}`);
      if (!resultRaw) {
        res.status(404).json({ error: 'Roll number not found in published results' });
        return;
      }
      res.json(JSON.parse(resultRaw));
    });

    // Scenario 14: Corrected Normalisation Revision after publication
    app.post('/results/revisions/correct-normalisation', requireAuth(['admin']), async (req, res) => {
      const { answerKeyVersion, newNormVersion, shiftStatsOverride, overallMean, overallSd, reason } = req.body as {
        answerKeyVersion: number;
        newNormVersion: number;
        shiftStatsOverride: Record<number, { mean: number; sd: number }>;
        overallMean: number;
        overallSd: number;
        reason: string;
      };

      await pool.query(
        `INSERT INTO normalisation_configs (version, shift_stats_json, overall_mean, overall_sd)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (version) DO UPDATE SET shift_stats_json = EXCLUDED.shift_stats_json, overall_mean = EXCLUDED.overall_mean, overall_sd = EXCLUDED.overall_sd`,
        [newNormVersion, JSON.stringify(shiftStatsOverride), overallMean, overallSd]
      );

      const computed = await computeAndPersistRevision(pool, answerKeyVersion, newNormVersion, reason, {
        shiftStats: shiftStatsOverride,
        overallMean,
        overallSd,
      });
      res.json(computed);
    });

    // Scenario 18: Rebuild Merit List from Event History
    app.post('/results/rebuild-merit', requireAuth(['admin']), async (req, res) => {
      const { revisionNumber } = req.body as { revisionNumber: number };
      const existing = await pool.query<{
        roll_no: string;
        merit_rank: number;
        normalised_marks: number;
      }>(
        'SELECT roll_no, merit_rank, normalised_marks FROM candidate_scores WHERE revision_number = $1 ORDER BY merit_rank ASC',
        [revisionNumber]
      );

      // Delete merit ranks / candidate_scores for this revision and rebuild from history
      await pool.query('DELETE FROM candidate_scores WHERE revision_number = $1', [revisionNumber]);

      const { rows: history } = await pool.query<{ event_type: string; payload: Record<string, unknown> }>(
        'SELECT event_type, payload FROM merit_event_history ORDER BY seq ASC'
      );

      const latestRevEvent = [...history]
        .reverse()
        .find((h) => h.event_type === 'RevisionComputed' && h.payload.revisionNumber === revisionNumber);
      if (!latestRevEvent) {
        res.status(404).json({ error: 'No event history found for revision' });
        return;
      }

      const p = latestRevEvent.payload as {
        answerKeyVersion: number;
        normalisationVersion: number;
        reason: string;
      };
      const rebuilt = await computeAndPersistRevision(
        pool,
        p.answerKeyVersion,
        p.normalisationVersion,
        p.reason,
        undefined,
        revisionNumber
      );

      const after = await pool.query<{ roll_no: string; merit_rank: number; normalised_marks: number }>(
        'SELECT roll_no, merit_rank, normalised_marks FROM candidate_scores WHERE revision_number = $1 ORDER BY merit_rank ASC',
        [revisionNumber]
      );

      const exactMatch = JSON.stringify(existing.rows) === JSON.stringify(after.rows);
      res.json({ rebuiltCount: rebuilt.count, exactMatch, revisionNumber });
    });

    const port = Number(process.env.PORT ?? 3003);
    app.listen(port, () => logInfo(SERVICE_NAME, `API listening on port ${port}`));
  } else {
    // WORKER MODE: Evaluates ingested OMR sheets asynchronously
    await broker.consume(
      {
        queueName: 'scoring.sheet.evaluate',
        routingKeys: ['scoring.sheet.ingested'],
        prefetch: 20,
      },
      async (event) => {
        const p = event.payload as { rollNo: string };
        await withTransaction(pool, async (client) => {
          const fresh = await markEventProcessed(client, event.eventId, 'scoring-sheet-worker');
          if (!fresh) return;
          // Mark PENDING sheets ready; actual key scoring runs per answerKeyVersion
          await client.query(
            `UPDATE omr_sheets SET status = 'SCORED' WHERE roll_no = $1 AND status = 'PENDING'`,
            [p.rollNo]
          );
        });
      }
    );
    logInfo(SERVICE_NAME, 'Scoring worker started');
  }
}

async function computeAndPersistRevision(
  pool: ReturnType<typeof createPool>,
  answerKeyVersion: number,
  normalisationVersion: number,
  reason: string,
  normOverride?: { shiftStats: Record<number, { mean: number; sd: number }>; overallMean: number; overallSd: number },
  forcedRevisionNumber?: number
) {
  return withTransaction(pool, async (client) => {
    const keyRows = await client.query<{ shift_no: number; questions_json: AnswerKeyQuestion[] }>(
      'SELECT shift_no, questions_json FROM answer_keys WHERE version = $1',
      [answerKeyVersion]
    );
    const keyByShift = new Map<number, AnswerKeyQuestion[]>(keyRows.rows.map((k) => [k.shift_no, k.questions_json]));

    const sheetsRes = await client.query<{
      roll_no: string;
      applicant_id: string | null;
      shift_no: number;
      sheet_object_key: string;
      sheet_sha256: string;
      responses_json: Array<string | null>;
      status: string;
    }>(`SELECT * FROM omr_sheets WHERE status IN ('PENDING', 'SCORED') ORDER BY roll_no ASC`);

    const candRes = await client.query<{ applicant_id: string; roll_no: string; dob: Date }>(
      'SELECT applicant_id, roll_no, dob FROM scoring_candidates'
    );
    const candByRoll = new Map(candRes.rows.map((c) => [c.roll_no, c]));

    const rawByShift = new Map<number, number[]>();
    const rawResults: Array<{
      applicantId: string;
      rollNo: string;
      dob: string;
      shiftNo: number;
      sheetObjectKey: string;
      sheetSha256: string;
      rawMarks: number;
      wrongCount: number;
    }> = [];

    for (const s of sheetsRes.rows) {
      const key = keyByShift.get(s.shift_no);
      if (!key) continue;
      const scored = scoreSheet(s.responses_json, key);
      const cand = candByRoll.get(s.roll_no);
      const applicantId = s.applicant_id ?? cand?.applicant_id ?? crypto.randomUUID();
      const dob = cand?.dob ? cand.dob.toISOString().slice(0, 10) : '1998-01-01';

      const arr = rawByShift.get(s.shift_no) ?? [];
      arr.push(scored.rawMarks);
      rawByShift.set(s.shift_no, arr);

      rawResults.push({
        applicantId,
        rollNo: s.roll_no,
        dob,
        shiftNo: s.shift_no,
        sheetObjectKey: s.sheet_object_key,
        sheetSha256: s.sheet_sha256,
        rawMarks: scored.rawMarks,
        wrongCount: scored.wrongCount,
      });

      await client.query(`UPDATE omr_sheets SET status = 'SCORED' WHERE roll_no = $1`, [s.roll_no]);
    }

    const norm = normOverride ?? computeNormalisationStats(rawByShift);
    await client.query(
      `INSERT INTO normalisation_configs (version, shift_stats_json, overall_mean, overall_sd)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (version) DO NOTHING`,
      [normalisationVersion, JSON.stringify(norm.shiftStats), norm.overallMean, norm.overallSd]
    );

    const meritInputs: MeritCandidateInput[] = rawResults.map((r) => {
      const st = norm.shiftStats[r.shiftNo] ?? { mean: norm.overallMean, sd: norm.overallSd };
      return {
        applicantId: r.applicantId,
        rollNo: r.rollNo,
        dob: r.dob,
        shiftNo: r.shiftNo,
        sheetObjectKey: r.sheetObjectKey,
        sheetSha256: r.sheetSha256,
        rawMarks: r.rawMarks,
        wrongCount: r.wrongCount,
        normalisedMarks: normaliseMarks(r.rawMarks, st.mean, st.sd, norm.overallSd, norm.overallMean),
      };
    });

    const ranked = rankMeritList(meritInputs);

    const revRes = await client.query<{ max_rev: number | null }>(
      'SELECT MAX(revision_number) AS max_rev FROM candidate_scores'
    );
    const revisionNumber = forcedRevisionNumber ?? (revRes.rows[0]?.max_rev ?? 0) + 1;

    // Load previous revision for delta explanation (Invariant 7)
    const prevMap = new Map<string, { raw_marks: number; normalised_marks: number; merit_rank: number }>();
    if (revisionNumber > 1) {
      const prevRows = await client.query<{
        roll_no: string;
        raw_marks: number;
        normalised_marks: number;
        merit_rank: number;
      }>('SELECT roll_no, raw_marks, normalised_marks, merit_rank FROM candidate_scores WHERE revision_number = $1', [
        revisionNumber - 1,
      ]);
      for (const pr of prevRows.rows) {
        prevMap.set(pr.roll_no, pr);
      }
    }

    for (const r of ranked) {
      const prev = prevMap.get(r.rollNo);
      const delta = prev
        ? {
            reason,
            previousRaw: prev.raw_marks,
            newRaw: r.rawMarks,
            previousNormalised: prev.normalised_marks,
            newNormalised: r.normalisedMarks,
            previousRank: prev.merit_rank,
            newRank: r.meritRank,
          }
        : { reason, initialRevision: true };

      await client.query(
        `INSERT INTO candidate_scores (
          id, revision_number, applicant_id, roll_no, shift_no,
          sheet_object_key, sheet_sha256, answer_key_version, normalisation_version,
          raw_marks, wrong_count, normalised_marks, merit_rank, selected_dept_id, delta_explanation_json
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [
          crypto.randomUUID(),
          revisionNumber,
          r.applicantId,
          r.rollNo,
          r.shiftNo,
          r.sheetObjectKey,
          r.sheetSha256,
          answerKeyVersion,
          normalisationVersion,
          r.rawMarks,
          r.wrongCount,
          r.normalisedMarks,
          r.meritRank,
          r.selectedDeptId,
          JSON.stringify(delta),
        ]
      );
    }

    if (!forcedRevisionNumber) {
      await client.query(
        `INSERT INTO merit_event_history (event_type, payload) VALUES ('RevisionComputed', $1)`,
        [JSON.stringify({ revisionNumber, answerKeyVersion, normalisationVersion, reason })]
      );
    }

    return { revisionNumber, count: ranked.length, reason };
  });
}

bootstrap().catch((err) => {
  logError(SERVICE_NAME, 'Fatal startup error', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
