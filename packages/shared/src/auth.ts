import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

const DEFAULT_JWT_SECRET = process.env.JWT_SECRET ?? 'parikshahub_dev_jwt_secret_2026';

export interface AuthClaims {
  sub: string;
  role: 'candidate' | 'admin' | 'hub' | 'department';
  deptId?: string;
  exp: number;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8');
}

export function signJwt(
  payload: Omit<AuthClaims, 'exp'>,
  ttlSeconds = 86400,
  secret = DEFAULT_JWT_SECRET
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const claims: AuthClaims = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const body = base64UrlEncode(JSON.stringify(claims));
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

export function verifyJwt(token: string, secret = DEFAULT_JWT_SECRET): AuthClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  if (!header || !body || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  const claims = JSON.parse(base64UrlDecode(body)) as AuthClaims;
  if (claims.exp < Math.floor(Date.now() / 1000)) {
    return null;
  }
  return claims;
}

export function requireAuth(roles?: Array<AuthClaims['role']>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const authHeader = req.header('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing or invalid Authorization header', correlationId: req.correlationId });
      return;
    }
    const token = authHeader.slice(7).trim();
    const claims = verifyJwt(token);
    if (!claims) {
      res.status(401).json({ error: 'Invalid or expired token', correlationId: req.correlationId });
      return;
    }
    if (roles && !roles.includes(claims.role)) {
      res.status(403).json({ error: 'Forbidden for role', correlationId: req.correlationId });
      return;
    }
    req.user = { sub: claims.sub, role: claims.role, deptId: claims.deptId };
    next();
  };
}

/**
 * Invariant 10: Candidates can ONLY access their own personal details, photo, or answer sheet.
 */
export function requireSelfOrAdmin(paramKey = 'applicantId') {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Unauthorized', correlationId: req.correlationId });
      return;
    }
    if (req.user.role === 'admin') {
      next();
      return;
    }
    const targetId = req.params[paramKey] ?? req.body?.[paramKey];
    if (req.user.role === 'candidate' && targetId && req.user.sub === targetId) {
      next();
      return;
    }
    res.status(403).json({
      error: 'Access denied: cannot view or modify another candidate record',
      correlationId: req.correlationId,
    });
  };
}

export function signHmacPayload(payload: string, secret: string, timestamp: string): string {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
}

export function verifyHmacPayload(
  payload: string,
  secret: string,
  timestamp: string,
  signature: string
): boolean {
  const expected = signHmacPayload(payload, secret, timestamp);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(signature, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
