import fs from 'node:fs/promises';
import path from 'node:path';
import { Pool, type PoolClient } from 'pg';
import type { DomainEvent } from './events.js';

export function createPool(connectionString: string): Pool {
  return new Pool({
    connectionString,
    max: Number(process.env.PG_POOL_MAX ?? 20),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  isolationLevel: 'READ COMMITTED' | 'SERIALIZABLE' = 'READ COMMITTED'
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(`BEGIN ISOLATION LEVEL ${isolationLevel}`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function runMigrations(pool: Pool, migrationsDir: string): Promise<void> {
  const safeSvc = (process.env.SERVICE_NAME ?? 'default').replace(/[^a-zA-Z0-9_]/g, '_');
  const migrationsTable = `schema_migrations_${safeSvc}`;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${migrationsTable} (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const files = (await fs.readdir(migrationsDir))
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  for (const file of files) {
    const { rows } = await pool.query(`SELECT 1 FROM ${migrationsTable} WHERE filename = $1`, [file]);
    if (rows.length > 0) continue;

    const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
    await withTransaction(pool, async (client) => {
      await client.query(sql);
      await client.query(`INSERT INTO ${migrationsTable} (filename) VALUES ($1)`, [file]);
    });
  }
}

export async function insertOutboxEvent(
  client: PoolClient,
  event: DomainEvent,
  routingKey: string,
  priority = 5
): Promise<void> {
  await client.query(
    `INSERT INTO outbox_events (event_id, event_type, schema_version, routing_key, correlation_id, payload, priority)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (event_id) DO NOTHING`,
    [
      event.eventId,
      event.eventType,
      event.schemaVersion,
      routingKey,
      event.correlationId,
      JSON.stringify(event),
      priority,
    ]
  );
}

/**
 * Idempotent consumer guard: inserts (event_id, consumer_group) inside the consumer's
 * ACID transaction. Returns true if this consumer has NOT processed the event yet.
 */
export async function markEventProcessed(
  client: PoolClient,
  eventId: string,
  consumerGroup: string
): Promise<boolean> {
  const res = await client.query(
    `INSERT INTO processed_events (event_id, consumer_group)
     VALUES ($1, $2)
     ON CONFLICT (event_id, consumer_group) DO NOTHING
     RETURNING event_id`,
    [eventId, consumerGroup]
  );
  return (res.rowCount ?? 0) > 0;
}
