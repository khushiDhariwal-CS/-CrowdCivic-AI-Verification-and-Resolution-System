import { NextResponse } from 'next/server';
import { getAdminDb, verifyBearerIdToken } from './firebase-admin';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import type { UserRole } from './types/civic';

export type Actor = { uid: string; email: string; role: UserRole; db: Firestore; authTime: number };
export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function apiError(error: unknown) {
  if (error instanceof HttpError) return NextResponse.json({ success: false, error: error.message }, { status: error.status });
  // Do not include service credentials, internal paths or raw provider errors in JSON/logs.
  console.error('Server request failed', (error as { code?: string })?.code || 'internal');
  return NextResponse.json({ success: false, error: 'Server operation unavailable. No success was confirmed.' }, { status: 503 });
}

function recognizedRole(value: unknown): value is UserRole {
  return value === 'citizen' || value === 'authority' || value === 'admin';
}

export async function requireActor(req: Request, roles?: readonly UserRole[]): Promise<Actor> {
  const auth = await verifyBearerIdToken(req.headers.get('authorization'));
  if (!auth.verified || !auth.decoded) {
    if (auth.unavailable) throw new HttpError(503, 'Server authentication unavailable.');
    throw new HttpError(401, 'Valid sign-in required.');
  }
  const db = getAdminDb();
  const uid = auth.decoded.uid;
  const profile = await db.collection('users').doc(uid).get();
  const role = profile.data()?.role;
  if (!profile.exists || !recognizedRole(role) || (roles && !roles.includes(role))) {
    throw new HttpError(403, 'Your account is not authorized for this operation.');
  }
  return { uid, email: auth.decoded.email || '', role, db, authTime: auth.decoded.auth_time };
}

/** Recheck identity-linked role inside each mutation transaction to prevent stale authorization. */
export async function assertActorRole(tx: Transaction, actor: Actor, roles?: readonly UserRole[]) {
  const profile = await tx.get(actor.db.collection('users').doc(actor.uid));
  if (!profile.exists || profile.data()?.role !== actor.role || (roles && !roles.includes(actor.role))) {
    throw new HttpError(403, 'Your account permissions have changed.');
  }
}

export function requireRecentAuth(actor: Actor, maxAgeSeconds = 300) {
  const age = Date.now() / 1000 - actor.authTime;
  if (!Number.isFinite(age) || age < -30 || age > maxAgeSeconds) {
    throw new HttpError(403, 'Reauthenticate with your account password and retry.');
  }
}

export function assertAssigned(actor: Pick<Actor, 'uid' | 'role'>, issue: Record<string, unknown>) {
  if (actor.role !== 'authority' || issue.assignedAuthorityUid !== actor.uid) {
    throw new HttpError(403, 'This complaint is not assigned to your authority account.');
  }
}

// Read bounded JSON before parsing (also handles absent/chunked Content-Length).
export async function readJson(req: Request, maxBytes = 65536): Promise<Record<string, unknown>> {
  if (!req.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'JSON request required.');
  }
  const length = Number(req.headers.get('content-length'));
  if (length > maxBytes) throw new HttpError(413, 'Request too large.');
  if (!req.body) throw new HttpError(400, 'Request body required.');
  const reader = req.body.getReader();
  let received = 0;
  let raw = '';
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel();
        throw new HttpError(413, 'Request too large.');
      }
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'Invalid JSON object.');
  }
}

export function readId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:@-]{1,128}$/.test(value) || value === '.' || value === '..') throw new HttpError(400, field + ' is invalid.');
  return value;
}
export function readText(value: unknown, field: string, max: number, required = false): string {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) throw new HttpError(400, field + ' is invalid.');
  return value.trim();
}
