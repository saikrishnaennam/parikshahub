import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

declare global {
  namespace Express {
    interface Request {
      correlationId: string;
      user?: {
        sub: string;
        role: 'candidate' | 'admin' | 'hub' | 'department';
        deptId?: string;
      };
    }
  }
}

export function correlationMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('X-Correlation-ID');
  const correlationId = incoming && incoming.trim().length > 0 ? incoming.trim() : crypto.randomUUID();
  req.correlationId = correlationId;
  res.setHeader('X-Correlation-ID', correlationId);
  next();
}

export function logInfo(service: string, message: string, meta: Record<string, unknown> = {}): void {
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: 'info',
      service,
      message,
      ...meta,
    })
  );
}

export function logError(service: string, message: string, meta: Record<string, unknown> = {}): void {
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: 'error',
      service,
      message,
      ...meta,
    })
  );
}
