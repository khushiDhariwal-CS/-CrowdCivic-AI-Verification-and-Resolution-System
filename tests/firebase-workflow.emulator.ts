import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import sharp from 'sharp';
import { deleteApp } from 'firebase-admin/app';

const demo = 'demo-crowdcivic-rules';
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:18080' ||
    process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:19099' ||
    process.env.FIREBASE_STORAGE_EMULATOR_HOST !== '127.0.0.1:19199' ||
    process.env.GCLOUD_PROJECT && process.env.GCLOUD_PROJECT !== demo) {
  throw new Error('Actual workflow runs only in explicit isolated demo Auth/Firestore/Storage emulators.');
}
// No provider credentials and a model constructor that fails if ever reached.
const model = vi.hoisted(() => ({
  instantiate: vi.fn(() => { throw new Error('Model call forbidden in emulator workflow.'); }),
}));
vi.mock('@google/genai', async importOriginal => ({
  ...await importOriginal<typeof import('@google/genai')>(),
  GoogleGenAI: model.instantiate,
}));

const suffix = randomUUID().slice(0, 10);
const password = randomUUID() + '-SyntheticOnly!';
const accounts = {
  citizen: { uid: 'citizen-' + suffix, email: 'citizen-' + suffix + '@example.test', role: 'citizen' },
  otherCitizen: { uid: 'other-citizen-' + suffix, email: 'other-citizen-' + suffix + '@example.test', role: 'citizen' },
  authority: { uid: 'authority-' + suffix, email: 'authority-' + suffix + '@example.test', role: 'authority' },
  otherAuthority: { uid: 'other-authority-' + suffix, email: 'other-authority-' + suffix + '@example.test', role: 'authority' },
  admin: { uid: 'admin-' + suffix, email: 'admin-' + suffix + '@example.test', role: 'admin' },
};
type Persona = keyof typeof accounts;
let sdk: typeof import('../lib/firebase-admin');
let db: ReturnType<typeof import('../lib/firebase-admin').getAdminDb>;
let token: Record<string, string> = {};

async function signIn(email: string) {
  const response = await fetch('http://127.0.0.1:19099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-only', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(typeof result.idToken).toBe('string');
  return result.idToken as string;
}

beforeAll(async () => {
  vi.stubEnv('NEXT_PUBLIC_FIREBASE_PROJECT_ID', demo);
  vi.stubEnv('NEXT_PUBLIC_FIREBASE_DATABASE_ID', '(default)');
  vi.stubEnv('NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET', demo + '.appspot.com');
  vi.stubEnv('FIREBASE_SERVICE_ACCOUNT', '');
  vi.stubEnv('FIREBASE_USE_APPLICATION_DEFAULT', '');
  vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('ROBOFLOW_API_KEY', '');
  sdk = await import('../lib/firebase-admin');
  db = sdk.getAdminDb();
  for (const persona of Object.keys(accounts) as Persona[]) {
    const account = accounts[persona];
    // Trusted operator fixtures only. Auth emulator actually creates password credentials;
    // persistent Firestore profiles are seeded by the Admin SDK, never fabricated in request bodies.
    await sdk.getAdminAuth().createUser({ uid: account.uid, email: account.email, password });
    await db.collection('users').doc(account.uid).create({ ...account, name: 'Synthetic ' + persona, department: 'Roads' });
    token[persona] = await signIn(account.email);
  }
});
afterAll(async () => {
  if (sdk && db) {
    await Promise.allSettled(Object.values(accounts).map(account => sdk.getAdminAuth().deleteUser(account.uid)));
    await db.terminate();
    await deleteApp(sdk.getAdminApp());
  }
  vi.unstubAllEnvs();
});

function req(persona: Persona | null, method: string, body?: Record<string, unknown>, path = '/api/test') {
  const headers: Record<string, string> = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (persona) headers.Authorization = 'Bearer ' + token[persona];
  return new NextRequest('http://localhost' + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
}
async function responseJson(response: Response, expectedStatus: number) {
  const data = await response.json();
  expect(response.status, JSON.stringify(data)).toBe(expectedStatus);
  return data;
}

describe('Actual Auth/Firestore emulator lifecycle using route entrypoints', () => {
  it('signs in five synthetic accounts; creates, assigns, verifies failure, manually resolves and preserves audit', async () => {
    const report = await import('../app/api/complaints/report/route');
    const transition = await import('../app/api/complaints/transition/route');
    const rve = await import('../app/api/verify-resolution/route');
    const manual = await import('../app/api/admin/manual-review/route');
    const evidence = await import('../app/api/complaints/evidence/route');
    const image = await sharp({ create: { width: 96, height: 96, channels: 3, background: '#556677' } }).jpeg().toBuffer();
    const requestId = randomUUID();
    const body = { action: 'create', requestId, report: {
      title: 'Synthetic road issue', category: 'Roads & Infrastructure', issueType: 'pothole',
      description: 'Synthetic pothole fixture, not an actual incident', severity: 'Medium',
      imageUrl: 'data:image/jpeg;base64,' + image.toString('base64'),
      location: { latitude: 0, longitude: 0, address: 'Synthetic', city: 'Fixture' },
      userId: accounts.admin.uid, status: 'Resolved', userEmail: accounts.admin.email,
      aiAnalysis: { confidenceScore: 100 }, assignedAuthorityUid: accounts.otherAuthority.uid,
    } };
    await responseJson(await report.POST(req(null, 'POST', body)), 401);
    await responseJson(await report.POST(req('authority', 'POST', body)), 403);
    const created = await responseJson(await report.POST(req('citizen', 'POST', body)), 200);
    const issueId = created.report.id as string;
    const issueRef = db.collection('issues').doc(issueId);
    expect((await issueRef.get()).data()).toMatchObject({ userId: accounts.citizen.uid, status: 'Submitted', aiAnalysis: { confidenceScore: 0 } });
    expect((await issueRef.get()).data()?.assignedAuthorityUid).toBeUndefined();
    const replay = await responseJson(await report.POST(req('citizen', 'POST', body)), 200);
    expect(replay.report.id).toBe(issueId);
    const ownedPhoto = await evidence.GET(req('citizen', 'GET', undefined, '/api/complaints/evidence?kind=image&issueId=' + issueId));
    expect(ownedPhoto.status).toBe(200);
    expect(ownedPhoto.headers.get('content-type')).toBe('image/jpeg');
    expect((await ownedPhoto.arrayBuffer()).byteLength).toBeGreaterThan(10);
    expect((await evidence.GET(req('otherCitizen', 'GET', undefined, '/api/complaints/evidence?kind=image&issueId=' + issueId))).status).toBe(404);

    const assign = { complaintId: issueId, targetStatus: 'Assigned', assignedAuthorityUid: accounts.authority.uid };
    await responseJson(await transition.POST(req('citizen', 'POST', { ...assign, actorRole: 'admin' })), 403);
    await responseJson(await transition.POST(req('admin', 'POST', assign)), 200);
    expect((await issueRef.get()).data()).toMatchObject({ status: 'Assigned', assignedAuthorityUid: accounts.authority.uid });
    expect((await evidence.GET(req('authority', 'GET', undefined, '/api/complaints/evidence?kind=image&issueId=' + issueId))).status).toBe(200);
    expect((await evidence.GET(req('otherAuthority', 'GET', undefined, '/api/complaints/evidence?kind=image&issueId=' + issueId))).status).toBe(404);

    await responseJson(await transition.POST(req('otherAuthority', 'POST', { complaintId: issueId, targetStatus: 'Acknowledged', actorUid: accounts.authority.uid })), 403);
    await responseJson(await transition.POST(req('authority', 'POST', { complaintId: issueId, targetStatus: 'Acknowledged' })), 200);
    await responseJson(await transition.POST(req('authority', 'POST', { complaintId: issueId, targetStatus: 'In Progress' })), 200);
    await responseJson(await transition.POST(req('authority', 'POST', { complaintId: issueId, targetStatus: 'Resolved' })), 403);

    // Intentionally far GPS + no media ensures sequential failure at Gate 1;
    // no model, video decode, or external object storage call is needed.
    const recording = { issueId, authorityLocation: { latitude: 1, longitude: 1, accuracy: 2 } };
    await responseJson(await rve.PUT(req('otherAuthority', 'PUT', recording)), 403);
    const attempt = await responseJson(await rve.PUT(req('authority', 'PUT', recording)), 200);
    expect(typeof attempt.attemptId).toBe('string');
    const submission = { issueId, attemptId: attempt.attemptId, outcome: 'Verified' };
    await responseJson(await rve.POST(req('otherAuthority', 'POST', submission)), 403);
    const rejection = await responseJson(await rve.POST(req('authority', 'POST', submission)), 200);
    expect(rejection.finalOutcome).toBe('Rejected');
    expect(rejection.rveResult.failureGate).toBe('Gate 1: GPS Geofencing');
    expect(rejection.rveResult.gates.gate3_gemini_keyframe.executed).toBe(false);
    expect(model.instantiate).not.toHaveBeenCalled();
    expect((await issueRef.get()).data()).toMatchObject({ status: 'Rejected', manualReviewQueue: true, manualQueueItemId: attempt.attemptId });
    const queueRef = db.collection('manualVerificationQueue').doc(attempt.attemptId);
    expect((await queueRef.get()).data()).toMatchObject({ complaintId: issueId, authorityUid: accounts.authority.uid, reviewStatus: 'Pending Review' });
    expect((await db.collection('resolutionVerifications').doc(attempt.attemptId).get()).data()).toMatchObject({ finalOutcome: 'Rejected', attemptId: attempt.attemptId });
    await responseJson(await rve.POST(req('authority', 'POST', submission)), 409);

    const review = { complaintId: issueId, queueItemId: attempt.attemptId, decision: 'approve', reviewNotes: 'Synthetic operator decision; not real repair evidence.' };
    await responseJson(await manual.POST(req('authority', 'POST', review)), 403);
    await responseJson(await manual.POST(req('admin', 'POST', { ...review, reviewNotes: '' })), 400);
    const approved = await responseJson(await manual.POST(req('admin', 'POST', review)), 200);
    expect(approved.newStatus).toBe('Resolved');
    expect((await issueRef.get()).data()).toMatchObject({ status: 'Resolved', manualReviewQueue: false, manualQueueItemId: null, rveOutcome: 'Rejected' });
    expect((await queueRef.get()).data()).toMatchObject({ reviewStatus: 'Approved by Admin', reviewedByUid: accounts.admin.uid, reviewNotes: review.reviewNotes });
    await responseJson(await manual.POST(req('admin', 'POST', review)), 409);

    const beforeVote = (await issueRef.get()).data()!;
    await responseJson(await report.POST(req('otherCitizen', 'POST', { complaintId: issueId, action: 'vote', vote: 'no', comment: 'Synthetic dissent' })), 200);
    const afterVote = (await issueRef.get()).data()!;
    expect(afterVote.status).toBe(beforeVote.status);
    expect(afterVote.rveOutcome).toBe(beforeVote.rveOutcome);
    expect(afterVote.manualReviewDecision).toEqual(beforeVote.manualReviewDecision);
    expect(afterVote.voteStats.no).toBe(1);

    const audits = await db.collection('auditLogs').where('complaintId', '==', issueId).get();
    const events = audits.docs.map(item => item.data());
    for (const [action, uid] of [['COMPLAINT_REGISTERED', accounts.citizen.uid], ['COMPLAINT_ASSIGNED', accounts.admin.uid],
      ['ISSUE_STATUS_UPDATED', accounts.authority.uid], ['RVE_REJECTED', accounts.authority.uid], ['ADMIN_MANUAL_REVIEW_APPROVED', accounts.admin.uid]]) {
      expect(events.some(event => event.action === action && event.actorId === uid), action).toBe(true);
    }
    expect(events.filter(event => event.action === 'COMPLAINT_REGISTERED')).toHaveLength(1);
    expect(events.filter(event => event.action === 'RVE_REJECTED')).toHaveLength(1);
    expect(events.filter(event => event.action === 'ADMIN_MANUAL_REVIEW_APPROVED')).toHaveLength(1);
    const notificationSnap = await db.collection('notifications').where('complaintId', '==', issueId).get();
    const notifications = notificationSnap.docs.map(item => item.data());
    expect(notifications.filter(item => item.type === 'MANUAL_REVIEW_DECISION').map(item => item.recipientUid).sort()).toEqual([accounts.citizen.uid, accounts.authority.uid].sort());
    expect(notifications.some(item => item.type === 'COMPLAINT_ASSIGNED' && item.recipientUid === accounts.authority.uid)).toBe(true);
    expect(notifications.every(item => item.recipientUid === accounts.citizen.uid || item.recipientUid === accounts.authority.uid)).toBe(true);
    expect(model.instantiate).not.toHaveBeenCalled();
  });
});
