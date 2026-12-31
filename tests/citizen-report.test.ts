import { beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { createHash } from 'node:crypto';

const fixture = vi.hoisted(() => {
  const documents = new Map<string, Record<string, unknown>>();
  let nextId = 0, fail = false;
  const snap = (path: string) => ({ id: path.split('/').at(-1), exists: documents.has(path), data: () => documents.get(path) });
  const db = {
    collection: (name: string) => ({
      doc: (id?: string) => { const path = name + '/' + (id || 'generated-' + ++nextId); return { path, id: path.split('/').at(-1), get: async () => snap(path) }; },
      orderBy: () => ({ limit: () => ({ get: async () => ({ docs: [...documents.keys()].filter(path => path.startsWith(name + '/')).map(snap) }) }) }),
    }),
    runTransaction: async (callback: (tx: unknown) => Promise<unknown>) => {
      const writes: (() => void)[] = [];
      const tx = {
        get: async (ref: { path: string }) => snap(ref.path),
        update: (ref: { path: string }, value: Record<string, unknown>) => writes.push(() => documents.set(ref.path, { ...documents.get(ref.path), ...value })),
        create: (ref: { path: string }, value: Record<string, unknown>) => writes.push(() => documents.set(ref.path, value)),
      };
      const result = await callback(tx);
      if (fail) throw new Error('Synthetic commit failure');
      writes.forEach(write => write());
      return result;
    },
  };
  const verify = async (header: string | null) => {
    const uid = header?.startsWith('Bearer ') ? header.slice(7) : null;
    return uid ? { verified: true, decoded: { uid, email: uid + '@example.test', auth_time: Math.floor(Date.now()/1000) } } : { verified: false, decoded: null };
  };
  return { documents, db, verify, fail: (v: boolean) => { fail = v; } };
});
vi.mock('../lib/firebase-admin', () => ({ getAdminDb: () => fixture.db, verifyBearerIdToken: fixture.verify, getAdminStorage: vi.fn(() => { throw new Error('No storage calls allowed in test.'); }) }));
vi.mock('../lib/server-quota', () => ({ consumeRequestQuota: vi.fn(async () => {}) }));

import { GET, POST } from '../app/api/complaints/report/route';
import { GET as evidence } from '../app/api/complaints/evidence/route';

const get = (uid: string | null, url = 'http://localhost/api/complaints/report') => new Request(url, { headers: uid ? { authorization: 'Bearer ' + uid } : {} });
const post = (uid: string | null, value: Record<string, unknown>) => new Request('http://localhost/api/complaints/report', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(uid ? { authorization: 'Bearer ' + uid } : {}) }, body: JSON.stringify(value),
});
const count = (prefix: string) => [...fixture.documents.keys()].filter(k => k.startsWith(prefix + '/')).length;
const document = (path: string) => fixture.documents.get(path);
let report: Record<string, unknown>;
beforeEach(async () => {
  fixture.documents.clear(); fixture.fail(false);
  for (const [uid, role] of [['alice','citizen'],['bob','citizen'],['officer','authority'],['other','authority'],['admin','admin']]) {
    fixture.documents.set('users/' + uid, { uid, role, email: uid + '@example.test' });
  }
  const jpeg = await sharp(Buffer.from([0,10,20,100,200,255,40,90,30,200,10,80]), { raw: { width: 2, height: 2, channels: 3 } }).resize(32,32).jpeg().toBuffer();
  report = { title: 'Pothole on road', description: 'Deep pothole', severity: 'Medium', category: 'Roads & Infrastructure',
    issueType: 'Pothole', location: { latitude: 28.6, longitude: 77.2, address: 'Private exact address', city: 'Test City' },
    imageUrl: 'data:image/jpeg;base64,' + jpeg.toString('base64') };
  fixture.documents.set('issues/existing', { ...report, ticketId: 'TEST-123', status: 'Submitted', userId: 'bob', userEmail: 'bob@example.test',
    assignedAuthorityUid: 'officer', supporters: ['bob'], supportersCount: 1, upvotes: 1, duplicateCount: 0, createdAt: new Date().toISOString(),
    rveOutcome: 'Rejected', isDisputed: true, resolutionAiAudit: { secret: true } });
});
describe('Citizen reporting and private community evidence', () => {
  it('rejects missing bearer and wrong role, rejects invalid GPS/image', async () => {
    const action = { action: 'create', requestId: 'test-1', report };
    expect((await POST(post(null, action))).status).toBe(401);
    expect((await POST(post('officer', action))).status).toBe(403);
    expect((await POST(post('alice', { ...action, report: { ...report, location: { latitude: 180, longitude: 0 } } }))).status).toBe(400);
    expect((await POST(post('alice', { ...action, report: { ...report, imageUrl: 'https://example.test/secret.jpg' } }))).status).toBe(400);
    expect(count('issues')).toBe(1);
  });
  it('creates only server-owned fields and replays the same id without duplicate writes', async () => {
    const action = { action: 'create', requestId: 'test-2', report: { ...report, userId: 'bob', status: 'Resolved', rveOutcome: 'Verified', assignedAuthorityUid: 'other', imageHash: 'invalid' } };
    const response = await POST(post('alice', action));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.report).toMatchObject({ userId: 'alice', status: 'Submitted' });
    expect(payload.report.rveOutcome).toBeUndefined();
    expect(payload.report.assignedAuthorityUid).toBeUndefined();
    expect(payload.report.imageHash).toMatch(/^[0-9a-f]{16}$/);
    expect(count('notifications')).toBe(1);
    expect(count('auditLogs')).toBe(1);
    expect((await (await POST(post('alice', action))).json()).report.id).toBe(payload.report.id);
    expect(count('issues')).toBe(2);
    expect(count('notifications')).toBe(1);
    expect((await POST(post('alice', { ...action, report: { ...report, title: 'Different' } }))).status).toBe(409);
  });
  it('binds saved AI metadata to an actual receipt, user, image digest and freshness', async () => {
    const digest = createHash('sha256').update(Buffer.from(String(report.imageUrl).split(',')[1], 'base64')).digest('hex');
    const receipt = { userId: 'alice', imageSha256: digest, analysis: { isCivicIssue: true, confidenceScore: 87, rfdetrDetections: [{ class: 'pothole', confidence: .9 }] }, createdAt: new Date().toISOString() };
    fixture.documents.set('intakeAnalyses/receipt', receipt);
    const body = { action: 'create', requestId: 'analyzed', analysisId: 'receipt', report: { ...report, aiAnalysis: { confidenceScore: 100 } } };
    expect((await POST(post('bob', body))).status).toBe(409);
    fixture.documents.set('intakeAnalyses/receipt', { ...receipt, imageSha256: 'bad' });
    expect((await POST(post('alice', body))).status).toBe(409);
    fixture.documents.set('intakeAnalyses/receipt', { ...receipt, createdAt: new Date(Date.now()-20*60_000).toISOString() });
    expect((await POST(post('alice', body))).status).toBe(409);
    fixture.documents.set('intakeAnalyses/receipt', { ...receipt, analysis: { isCivicIssue: false } });
    expect((await POST(post('alice', body))).status).toBe(400);
    fixture.documents.set('intakeAnalyses/receipt', receipt);
    const response = await POST(post('alice', body));
    expect(response.status).toBe(200);
    expect((await response.json()).report.aiAnalysis).toEqual(receipt.analysis);
  });
  it('does not claim success if the synthetic transaction fails', async () => {
    fixture.fail(true);
    expect((await POST(post('alice', { action: 'create', requestId: 'fail', report }))).status).toBe(503);
    expect(count('issues')).toBe(1);
    expect(count('auditLogs')).toBe(0);
    expect(count('notifications')).toBe(0);
  });
  it('joins duplicate child and parent support atomically, repeated support is idempotent', async () => {
    const joined = await POST(post('alice', { action: 'join', requestId: 'join', complaintId: 'existing', report }));
    expect(joined.status).toBe(200);
    expect(document('issues/existing')).toMatchObject({ supportersCount: 2, duplicateCount: 1, status: 'Submitted' });
    expect((await joined.json()).report).toMatchObject({ parentId: 'existing', isDuplicate: true, userId: 'alice' });
    expect((await POST(post('alice', { action: 'support', complaintId: 'existing' }))).status).toBe(200);
    expect(document('issues/existing')?.supportersCount).toBe(2);
    expect((await POST(post('alice', { action: 'join', requestId: 'other-join', complaintId: 'existing', report }))).status).toBe(409);
    expect(count('issues')).toBe(2);
  });
  it('redacts unrelated evidence, emails, GPS and official audit from feed', async () => {
    expect((await GET(get(null))).status).toBe(401);
    const data = await (await GET(get('alice'))).json();
    const item = data.reports[0];
    expect(item).toMatchObject({ userId: '', userEmail: '', location: { latitude: null, longitude: null } });
    expect(item.imageUrl).not.toBe(report.imageUrl);
    expect(item.description).toBe('');
    expect(item.resolutionAiAudit).toBeUndefined();
    expect(item.assignedAuthorityUid).toBeUndefined();
  });
  it('allows one separate community vote only after closure, never changes RVE status or evidence', async () => {
    expect((await POST(post('alice', { action: 'vote', complaintId: 'existing', vote: 'no' }))).status).toBe(409);
    const prior = document('issues/existing')!;
    fixture.documents.set('issues/existing', { ...prior, status: 'Resolved', rveOutcome: 'Verified', isDisputed: false });
    expect((await POST(post('alice', { action: 'vote', complaintId: 'existing', vote: 'no' }))).status).toBe(200);
    expect(document('issues/existing')).toMatchObject({ status: 'Resolved', rveOutcome: 'Verified', isDisputed: false, communityDisputed: false, voteStats: { no: 1, yes: 0 } });
    expect((await POST(post('alice', { action: 'vote', complaintId: 'existing', vote: 'yes' }))).status).toBe(409);
    expect(count('communityVerifications')).toBe(1);
  });
  it('prevents cross-account archive and allows owner archive only for unassigned standalone submission', async () => {
    expect((await POST(post('alice', { action: 'delete', complaintId: 'existing' }))).status).toBe(403);
    expect((await POST(post('bob', { action: 'delete', complaintId: 'existing' }))).status).toBe(403);
    fixture.documents.set('issues/existing', { ...document('issues/existing'), assignedAuthorityUid: null });
    expect((await POST(post('bob', { action: 'delete', complaintId: 'existing' }))).status).toBe(200);
    expect(document('issues/existing')?.archivedBy).toBe('bob');
    expect(count('issues')).toBe(1);
  });
  it('checks private evidence access with caller UID/role/assignment, no remote URL fetch', async () => {
    const url = 'http://localhost/api/complaints/evidence?issueId=existing&kind=image';
    for (const uid of ['alice','other']) expect((await evidence(get(uid,url))).status).toBe(404);
    for (const uid of ['bob','officer','admin']) {
      const res = await evidence(get(uid,url));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/jpeg');
    }
    fixture.documents.set('issues/existing', { ...document('issues/existing'), imageUrl: 'https://example.test/redirect.jpg' });
    expect((await evidence(get('bob',url))).status).toBe(404);
  });
});
