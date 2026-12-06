import amqp, { type Channel, type ChannelModel, type ConsumeMessage } from 'amqplib';
import type { Pool } from 'pg';
import { upcastEvent, type DomainEvent } from './events.js';
import { logError, logInfo } from './tracing.js';

export const EXCHANGE_EVENTS = 'pariksha.events';
export const EXCHANGE_DLX = 'pariksha.dlx';

export interface QueueConfig {
  queueName: string;
  routingKeys: string[];
  maxPriority?: number;
  prefetch?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

export class BrokerClient {
  private conn: ChannelModel | null = null;
  private channel: Channel | null = null;
  private readonly url: string;
  private readonly serviceName: string;

  constructor(url: string, serviceName: string) {
    this.url = url;
    this.serviceName = serviceName;
  }

  async connect(retries = 15, delayMs = 2000): Promise<Channel> {
    if (this.channel) return this.channel;

    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        this.conn = await amqp.connect(this.url);
        this.conn.on('error', (err: Error) => {
          logError(this.serviceName, 'RabbitMQ connection error', { error: err.message });
        });
        this.conn.on('close', () => {
          this.conn = null;
          this.channel = null;
        });

        this.channel = await this.conn.createChannel();
        await this.channel.assertExchange(EXCHANGE_EVENTS, 'topic', { durable: true });
        await this.channel.assertExchange(EXCHANGE_DLX, 'topic', { durable: true });
        logInfo(this.serviceName, 'Connected to RabbitMQ broker');
        return this.channel;
      } catch (err) {
        const msg =
          err instanceof AggregateError
            ? err.errors.map((e) => (e instanceof Error ? e.message : String(e))).join('; ')
            : err instanceof Error
              ? err.message
              : String(err);
        if (attempt === retries) throw new Error(`RabbitMQ connect failed: ${msg}`);
        logInfo(this.serviceName, `Waiting for RabbitMQ (attempt ${attempt}/${retries})...`, { error: msg });
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    throw new Error('Failed to connect to RabbitMQ');
  }

  async publish(routingKey: string, event: DomainEvent, priority = 5): Promise<void> {
    const ch = await this.connect();
    const payload = Buffer.from(JSON.stringify(event));
    ch.publish(EXCHANGE_EVENTS, routingKey, payload, {
      persistent: true,
      priority: Math.max(0, Math.min(10, priority)),
      messageId: event.eventId,
      correlationId: event.correlationId,
      headers: {
        schemaVersion: event.schemaVersion,
        eventType: event.eventType,
      },
    });
  }

  async setupQueue(cfg: QueueConfig): Promise<void> {
    const ch = await this.connect();
    const maxPriority = cfg.maxPriority ?? 10;
    const retryQueue = `${cfg.queueName}.retry`;
    const dlqQueue = `${cfg.queueName}.dlq`;

    // Dead-letter queue (terminal)
    await ch.assertQueue(dlqQueue, { durable: true });
    await ch.bindQueue(dlqQueue, EXCHANGE_DLX, `${cfg.queueName}.dlq`);

    // Retry delay queue (TTL -> routes back to main queue via default/DLX)
    await ch.assertQueue(retryQueue, {
      durable: true,
      arguments: {
        'x-message-ttl': cfg.retryDelayMs ?? 3000,
        'x-dead-letter-exchange': EXCHANGE_DLX,
        'x-dead-letter-routing-key': `${cfg.queueName}.requeue`,
      },
    });
    await ch.bindQueue(retryQueue, EXCHANGE_DLX, `${cfg.queueName}.retry`);

    // Main durable priority queue
    await ch.assertQueue(cfg.queueName, {
      durable: true,
      arguments: {
        'x-max-priority': maxPriority,
        'x-dead-letter-exchange': EXCHANGE_DLX,
        'x-dead-letter-routing-key': `${cfg.queueName}.dlq`,
      },
    });

    await ch.bindQueue(cfg.queueName, EXCHANGE_DLX, `${cfg.queueName}.requeue`);
    for (const rk of cfg.routingKeys) {
      await ch.bindQueue(cfg.queueName, EXCHANGE_EVENTS, rk);
    }
  }

  async consume(
    cfg: QueueConfig,
    handler: (event: DomainEvent, rawMsg: ConsumeMessage) => Promise<void>
  ): Promise<void> {
    await this.setupQueue(cfg);
    const ch = await this.connect();
    await ch.prefetch(cfg.prefetch ?? 10);
    const maxRetries = cfg.maxRetries ?? 5;

    await ch.consume(cfg.queueName, async (msg) => {
      if (!msg) return;
      try {
        const parsed = JSON.parse(msg.content.toString('utf8')) as DomainEvent;
        const event = upcastEvent(parsed);
        await handler(event, msg);
        ch.ack(msg);
      } catch (err) {
        const headers = msg.properties.headers ?? {};
        const retryCount = Number(headers['x-retry-count'] ?? 0);
        const errorMessage = err instanceof Error ? err.message : String(err);

        if (retryCount < maxRetries) {
          logError(this.serviceName, `Message failed, scheduling retry ${retryCount + 1}/${maxRetries}`, {
            queue: cfg.queueName,
            correlationId: msg.properties.correlationId,
            error: errorMessage,
          });
          ch.publish(EXCHANGE_DLX, `${cfg.queueName}.retry`, msg.content, {
            persistent: true,
            priority: msg.properties.priority,
            messageId: msg.properties.messageId,
            correlationId: msg.properties.correlationId,
            headers: {
              ...headers,
              'x-retry-count': retryCount + 1,
              'x-last-error': errorMessage,
            },
          });
          ch.ack(msg);
        } else {
          logError(this.serviceName, `Message exhausted retries, moving to DLQ`, {
            queue: cfg.queueName,
            dlq: `${cfg.queueName}.dlq`,
            correlationId: msg.properties.correlationId,
            error: errorMessage,
          });
          ch.publish(EXCHANGE_DLX, `${cfg.queueName}.dlq`, msg.content, {
            persistent: true,
            messageId: msg.properties.messageId,
            correlationId: msg.properties.correlationId,
            headers: {
              ...headers,
              'x-retry-count': retryCount,
              'x-last-error': errorMessage,
            },
          });
          ch.ack(msg);
        }
      }
    });
  }

  async close(): Promise<void> {
    await this.channel?.close();
    await this.conn?.close();
    this.channel = null;
    this.conn = null;
  }
}

/**
 * Transactional Outbox Relay: polls outbox_events and publishes to RabbitMQ.
 */
export function startOutboxRelay(
  pool: Pool,
  broker: BrokerClient,
  serviceName: string,
  intervalMs = 500
): NodeJS.Timeout {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{
        id: number;
        event_id: string;
        routing_key: string;
        payload: DomainEvent;
        priority: number;
      }>(
        `SELECT id, event_id, routing_key, payload, priority
         FROM outbox_events
         WHERE published_at IS NULL
         ORDER BY id ASC
         LIMIT 50
         FOR UPDATE SKIP LOCKED`
      );

      for (const row of rows) {
        await broker.publish(row.routing_key, row.payload, row.priority);
        await client.query('UPDATE outbox_events SET published_at = NOW() WHERE id = $1', [row.id]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      logError(serviceName, 'Outbox relay cycle failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      client.release();
      running = false;
    }
  }, intervalMs);
}
