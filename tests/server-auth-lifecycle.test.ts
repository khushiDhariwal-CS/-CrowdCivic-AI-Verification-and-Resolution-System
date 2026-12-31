import { beforeEach, describe, expect, it, vi } from 'vitest';

// Synthetic fixtures only: no SDK credentials, network, emulator or actual database.
const fixture = vi.hoisted(() => {
  const documents = new Map<string, Record<string, unknown>>();
  let count = 0;
  let failCommit = false;
  const reference = (path: string) => ({ path, get: async () => snapshot(path) });
  const snapshot = (path: string) => ({ exists: documents.has(path), data: () => documents.get(path) });
  const db = {
    collection: (collection: string) => ({ doc: (id?: string) => reference(collection + '/' + (id || 'generated-' + (++count))) }),
    runTransaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const writes: Array<() => void> = [];
      const tx = {
        get: async (ref: {path: string}) => snapshot(ref.path),
        update: (ref: {path: string}, data: Record<string, unknown>) => writes.push(() => documents.set(ref.path, { ...documents.get(ref.path), ...data })),
        create: (ref: {path: string}, data: Record<string, unknown>) => writes.push(() => documents.set(ref.path, data)),
      };
      const result = await callback(tx);
      if (failCommit) throw new Error('simulated transaction failure');
      writes.forEach(write => write());
      return result;
    }),
  };
  const verify = vi.fn(async (header: string | null) => {
    const uid = header?.slice(7);
    if (!header?.startsWith('Bearer ') || !uid || uid === 'invalid') return { verified: false, decoded: null };
    if (uid === 'unavailable') return { verified: false, decoded: null, unavailable: true };
    return { verified: true, decoded: { uid: uid === 'stale' ? 'admin' : uid, email: uid + '@example.test', auth_time: uid === 'stale' ? 1 : Math.floor(Date.now() / 1000) } };
  });
  const auth = { createUser: vi.fn(async () => ({ uid: 'new-authority' })), getUser: vi.fn(async (uid: string) => ({ uid, disabled: false })), updateUser: vi.fn(async () => ({})), deleteUser: vi.fn(async () => undefined) };
  return { documents, db, auth, verify, setFailCommit: (value: boolean) => { failCommit = value; } };
});

vi.mock('../lib/firebase-admin', () => ({ getAdminDb: () => fixture.db, verifyBearerIdToken: fixture.verify, getAdminAuth: () => fixture.auth }));
import { POST as transition } from '../app/api/complaints/transition/route';
import { POST as review } from '../app/api/admin/manual-review/route';
import { POST as provision } from '../app/api/admin/authority-accounts/route';
import { POST as roles } from '../app/api/admin/roles/route';
import { readJson } from '../lib/server-auth';

function request(uid: string | null, body: Record<string, unknown>) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (uid) headers.authorization = 'Bearer ' + uid;
  return new Request('http://localhost/api/test', { method: 'POST', headers, body: JSON.stringify(body) });
}
const doc = (path: string) => fixture.documents.get(path);
const count = (prefix: string) => [...fixture.documents.keys()].filter(key => key.startsWith(prefix + '/')).length;
const body = { complaintId: 'ticket', targetStatus: 'In Progress' };

beforeEach(() => {
  fixture.documents.clear();
  fixture.setFailCommit(false);
  vi.clearAllMocks();
  for (const [uid, role] of [['admin','admin'],['authority','authority'],['other','authority'],['citizen','citizen']]) {
    fixture.documents.set('users/' + uid, { uid, email: uid + '@example.test', role, department: 'Roads' });
  }
  fixture.documents.set('issues/ticket', { ticketId: 'TEST-001', userId: 'citizen', assignedAuthorityUid: 'authority', status: 'Assigned' });
});
describe('server-authoritative lifecycle and admin endpoints', () => {
  it('rejects missing and invalid bearer even if body claims an authority', async () => {
    for (const uid of [null, 'invalid']) {
      const response = await transition(request(uid, { ...body, actorUid: 'authority', actorRole: 'authority' }));
      expect(response.status).toBe(401);
    }
    expect(doc('issues/ticket')?.status).toBe('Assigned');
    expect(count('auditLogs')).toBe(0);
  });
  it('fails closed when server authentication unavailable', async () => {
    expect((await transition(request('unavailable', body))).status).toBe(503);
    expect(fixture.db.runTransaction).not.toHaveBeenCalled();
  });
  it('rejects authenticated non-assigned authority and citizen', async () => {
    expect((await transition(request('other', { ...body, actorUid: 'authority' }))).status).toBe(403);
    expect((await transition(request('citizen', { ...body, actorRole: 'admin' }))).status).toBe(403);
    expect(count('notifications')).toBe(0);
  });
  it('rejects authority direct resolution, review-state bypass and self-claim', async () => {
    for (const targetStatus of ['Resolved', 'Closed', 'Under Verification', 'Assigned']) {
      expect((await transition(request('authority', { ...body, targetStatus, assignedAuthorityUid: 'authority' }))).status).toBe(403);
    }
    fixture.documents.set('issues/ticket', { status: 'Submitted' });
    expect((await transition(request('authority', body))).status).toBe(403);
  });
  it('uses validated server identity and updates assigned issue, audit and notification atomically', async () => {
    expect((await transition(request('authority', { ...body, actorUid: 'other', actorEmail: 'wrong@example.test' }))).status).toBe(200);
    expect(doc('issues/ticket')?.status).toBe('In Progress');
    const audit = [...fixture.documents.entries()].find(([key]) => key.startsWith('auditLogs/'))?.[1];
    expect(audit?.actorId).toBe('authority');
    expect(audit?.email).toBe('authority@example.test');
    expect(count('notifications')).toBe(1);
    expect(count('assignments')).toBe(1);
  });
  it('on transaction failure returns no success and leaves all simulated records untouched', async () => {
    fixture.setFailCommit(true);
    expect((await transition(request('authority', body))).status).toBe(503);
    expect(doc('issues/ticket')?.status).toBe('Assigned');
    expect(count('auditLogs')).toBe(0);
    expect(count('notifications')).toBe(0);
  });
  it('admin must reauthenticate and assign real authority; not arbitrary caller email/role', async () => {
    const assign = { ...body, targetStatus: 'Assigned', assignedAuthorityUid: 'other', assignedAuthorityEmail: 'wrong@example.test' };
    expect((await transition(request('stale', assign))).status).toBe(403);
    expect((await transition(request('admin', { ...assign, assignedAuthorityUid: 'citizen' }))).status).toBe(400);
    expect((await transition(request('admin', assign))).status).toBe(200);
    expect(doc('issues/ticket')?.assignedAuthorityUid).toBe('other');
    expect(doc('issues/ticket')?.assignedAuthorityEmail).toBe('other@example.test');
    expect(count('notifications')).toBe(2);
  });
  it('does not let admin change directly to resolved without review', async () => {
    expect((await transition(request('admin', { ...body, targetStatus: 'Resolved' }))).status).toBe(409);
  });
  it('admin moderation flag is separate from verification verdict', async () => {
    expect((await transition(request('admin', { complaintId: 'ticket', action: 'flag', flag: true }))).status).toBe(200);
    expect(doc('issues/ticket')?.adminFlagged).toBe(true);
    expect(doc('issues/ticket')?.status).toBe('Assigned');
    expect(doc('issues/ticket')?.isDisputed).toBeUndefined();
  });
  it('archives assigned resolved complaint without destroying source/evidence; rejects open or other account', async () => {
    const archival = { complaintId: 'ticket', action: 'delete', reason: 'Archive completed record' };
    expect((await transition(request('admin', archival))).status).toBe(409);
    fixture.documents.set('issues/ticket', { ...doc('issues/ticket'), status: 'Resolved', evidence: 'immutable evidence reference' });
    expect((await transition(request('other', archival))).status).toBe(403);
    expect((await transition(request('authority', archival))).status).toBe(200);
    expect(doc('issues/ticket')?.archivedBy).toBe('authority');
    expect(doc('issues/ticket')?.evidence).toBe('immutable evidence reference');
  });
  it('manual review requires exact pending server queue, matching complaint, reason and role; replay rejected', async () => {
    fixture.documents.set('issues/ticket', { ...doc('issues/ticket'), status: 'Rejected', manualReviewQueue: true, manualQueueItemId: 'queue' });
    fixture.documents.set('manualVerificationQueue/queue', { complaintId: 'wrong', authorityUid: 'authority', reviewStatus: 'Pending Review' });
    const decision = { complaintId: 'ticket', queueItemId: 'queue', decision: 'approve', reviewNotes: 'Inspected synthetic repair record' };
    expect((await review(request('authority', decision))).status).toBe(403);
    expect((await review(request('admin', decision))).status).toBe(409);
    fixture.documents.set('manualVerificationQueue/queue', { complaintId: 'ticket', authorityUid: 'authority', reviewStatus: 'Pending Review' });
    expect((await review(request('admin', { ...decision, reviewNotes: ' ' }))).status).toBe(400);
    expect((await review(request('admin', decision))).status).toBe(200);
    expect(doc('issues/ticket')?.status).toBe('Resolved');
    expect(doc('manualVerificationQueue/queue')?.reviewStatus).toBe('Approved by Admin');
    expect(count('notifications')).toBe(2);
    expect((await review(request('admin', decision))).status).toBe(409);
    expect(count('notifications')).toBe(2);
  });
  it('missing legacy queue link cannot be treated as trusted verification', async () => {
    fixture.documents.set('issues/ticket', { ...doc('issues/ticket'), status: 'Rejected', manualReviewQueue: true });
    fixture.documents.set('manualVerificationQueue/queue', { complaintId: 'ticket', authorityUid: 'authority', reviewStatus: 'Pending Review' });
    expect((await review(request('admin', { complaintId: 'ticket', queueItemId: 'queue', decision: 'approve', reviewNotes: 'Reason' }))).status).toBe(409);
  });
  it('role changes are admin-only, fresh, and do not allow self-modification', async () => {
    const role = { targetUid: 'citizen', newRole: 'authority' };
    expect((await roles(request('citizen', role))).status).toBe(403);
    expect((await roles(request('stale', role))).status).toBe(403);
    expect((await roles(request('admin', { targetUid: 'admin', newRole: 'citizen' }))).status).toBe(403);
    expect((await roles(request('admin', role))).status).toBe(200);
    expect(doc('users/citizen')?.role).toBe('authority');
    expect(count('auditLogs')).toBe(1);
  });
  it('provisions only for authenticated recent admin, with real UID and disabled-first activation', async () => {
    const account = { email: 'new@example.test', password: 'Synthetic-test-password!', department: 'Roads', name: 'Synthetic' };
    expect((await provision(request(null, { ...account, adminUid: 'admin' }))).status).toBe(401);
    expect((await provision(request('citizen', account))).status).toBe(403);
    expect((await provision(request('stale', account))).status).toBe(403);
    expect(fixture.auth.createUser).not.toHaveBeenCalled();
    expect((await provision(request('admin', account))).status).toBe(200);
    expect(fixture.auth.createUser).toHaveBeenCalledWith(expect.objectContaining({ disabled: true, emailVerified: false }));
    expect(fixture.auth.updateUser).toHaveBeenCalledWith('new-authority', { disabled: false });
    expect(doc('users/new-authority')?.role).toBe('authority');
  });
  it('rejects oversized JSON request before parsing', async () => {
    await expect(readJson(request('admin', { description: 'x'.repeat(200) }), 100)).rejects.toMatchObject({ status: 413 });
  });
});
