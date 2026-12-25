import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createHash } from 'node:crypto';
import { Algorithm, hash, verify } from '@node-rs/argon2';
import type { DbClient, DbPool } from '../db.js';

export type Role = 'fan' | 'admin';

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

export interface AuthenticatedUser extends PublicUser {
  sessionId: string;
}

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

const TOKEN_BYTES = 32;

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function signDebugToken(payload: object, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyDebugToken(token: string, secret: string): boolean {
  const [body, sig] = token.split('.');
  if (!body || !sig) return false;
  const expected = createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function hashPassword(password: string): Promise<string> {
  return hash(password, { algorithm: Algorithm.Argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
}

export async function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}

function toPublicUser(row: {
  id: string;
  email: string;
  name: string;
  role: string;
}): PublicUser {
  return { id: row.id, email: row.email, name: row.name, role: row.role as Role };
}

export async function createUser(
  pool: DbPool,
  input: { email: string; password: string; name: string },
): Promise<{ user: PublicUser; token: string }> {
  const email = input.email.trim().toLowerCase();
  const passwordHash = await hashPassword(input.password);
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000);
  try {
    const userResult = await pool.query<{ id: string; email: string; name: string; role: string }>(
      `INSERT INTO users (email, password_hash, name, role) VALUES ($1, $2, $3, 'fan')
       RETURNING id, email, name, role`,
      [email, passwordHash, input.name.trim()],
    );
    const user = userResult.rows[0];
    if (!user) throw new HttpError(500, 'internal_error', 'Failed to create user');
    await pool.query(
      'INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
      [user.id, hashToken(token), expiresAt],
    );
    return { user: toPublicUser(user), token };
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error as { code?: string }).code === '23505') {
      throw new HttpError(409, 'email_taken', 'An account with this email already exists');
    }
    throw error;
  }
}

export async function loginUser(
  pool: DbPool,
  input: { email: string; password: string },
): Promise<{ user: PublicUser; token: string }> {
  const email = input.email.trim().toLowerCase();
  const result = await pool.query<{
    id: string;
    email: string;
    name: string;
    role: string;
    password_hash: string;
  }>('SELECT id, email, name, role, password_hash FROM users WHERE email = $1', [email]);
  const row = result.rows[0];
  const valid = row ? await verifyPassword(input.password, row.password_hash) : false;
  if (!row || !valid) {
    throw new HttpError(401, 'invalid_credentials', 'Invalid email or password');
  }
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  await pool.query('INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [
    row.id,
    hashToken(token),
    new Date(Date.now() + 7 * 24 * 3600 * 1000),
  ]);
  return { user: toPublicUser(row), token };
}

export async function authenticate(
  pool: DbPool,
  authorization: string | undefined,
): Promise<AuthenticatedUser> {
  if (!authorization?.startsWith('Bearer ')) {
    throw new HttpError(401, 'unauthorized', 'Missing bearer token');
  }
  const token = authorization.slice('Bearer '.length).trim();
  const result = await pool.query<{
    id: string;
    email: string;
    name: string;
    role: string;
    session_id: string;
  }>(
    `SELECT u.id, u.email, u.name, u.role, s.id AS session_id
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  const row = result.rows[0];
  if (!row) throw new HttpError(401, 'unauthorized', 'Invalid or expired token');
  return { ...toPublicUser(row), sessionId: row.session_id };
}

export async function requireAdmin(user: AuthenticatedUser): Promise<void> {
  if (user.role !== 'admin') {
    throw new HttpError(403, 'forbidden', 'Admin access required');
  }
}
