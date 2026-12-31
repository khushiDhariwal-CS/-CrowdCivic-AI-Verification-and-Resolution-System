import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initializeTestEnvironment, assertSucceeds, assertFails, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, doc, getDoc, getDocs, query, setDoc, updateDoc, deleteDoc, where } from 'firebase/firestore';
import { getBytes, getMetadata, ref, uploadBytes, deleteObject } from 'firebase/storage';
import { readFileSync } from 'node:fs';

const projectId = 'demo-crowdcivic-rules';
const expectedFirestoreHost = '127.0.0.1:18080';
const expectedStorageHost = '127.0.0.1:19199';
// Fail before initializing any SDK if this command is not running against
// the explicitly configured disposable loopback emulators.
if (process.env.FIRESTORE_EMULATOR_HOST !== expectedFirestoreHost ||
    process.env.FIREBASE_STORAGE_EMULATOR_HOST !== expectedStorageHost ||
    process.env.GCLOUD_PROJECT && process.env.GCLOUD_PROJECT !== projectId) {
  throw new Error('Run via the demo-crowdcivic-rules Firebase emulator configuration only.');
}

let env: RulesTestEnvironment;
const identities = {
  citizen: 'citizen-a',
  otherCitizen: 'citizen-b',
  authority: 'authority-a',
  otherAuthority: 'authority-b',
  admin: 'admin-a',
  unregistered: 'unregistered-a',
};
type Identity = keyof typeof identities;
function ctx(identity: Identity, claims: Record<string, unknown> = {}) {
  const uid = identities[identity];
  return env.authenticatedContext(uid, { email: uid + '@example.test', ...claims });
}
const store = (identity: Identity) => ctx(identity).firestore();
const sample = { uid: identities.citizen, email: identities.citizen + '@example.test', role: 'citizen', name: 'Synthetic' };
const ticket = 'ticket-a';
const proof = { userId: identities.citizen, assignedAuthorityUid: identities.authority, status: 'In Progress', title: 'Synthetic issue' };

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId,
    firestore: { host: '127.0.0.1', port: 18080, rules: readFileSync('firestore.rules', 'utf8') },
    storage: { host: '127.0.0.1', port: 19199, rules: readFileSync('storage.rules', 'utf8') },
  });
  await env.clearFirestore();
  await env.clearStorage();
  await env.withSecurityRulesDisabled(async admin => {
    const db = admin.firestore();
    for (const identity of ['citizen', 'otherCitizen', 'authority', 'otherAuthority', 'admin'] as const) {
      const uid = identities[identity];
      await setDoc(doc(db, 'users', uid), {
        uid, email: uid + '@example.test',
        role: identity === 'admin' ? 'admin' : identity.includes('uthority') ? 'authority' : 'citizen',
        name: 'Synthetic',
      });
    }
    await setDoc(doc(db, 'issues', ticket), proof);
    await setDoc(doc(db, 'issues', 'ticket-b'), {
      userId: identities.otherCitizen, assignedAuthorityUid: identities.otherAuthority, status: 'In Progress',
    });
    await setDoc(doc(db, 'assignments', 'assignment-a'), { complaintId: ticket, authorityUid: identities.authority });
    await setDoc(doc(db, 'resolutionVerifications', 'verification-a'), { complaintId: ticket, authorityUid: identities.authority });
    await setDoc(doc(db, 'manualVerificationQueue', 'queue-a'), { complaintId: ticket, authorityUid: identities.authority, reviewStatus: 'Pending Review' });
    await setDoc(doc(db, 'communityVerifications', 'community-a'), { complaintId: ticket, userId: identities.citizen });
    await setDoc(doc(db, 'auditLogs', 'audit-a'), { complaintId: ticket, actorId: identities.admin });
    await setDoc(doc(db, 'notifications', 'notice-a'), { recipientUid: identities.citizen, read: false, title: 'Synthetic update' });
    await setDoc(doc(db, 'privateUnknown', 'secret-a'), { fake: true });
    const bucket = admin.storage('gs://' + projectId + '.appspot.com');
    await uploadBytes(ref(bucket, 'complaint_photos/synthetic-proof.txt'), new Uint8Array([1, 2, 3]), { contentType: 'text/plain' });
  });
});
afterAll(async () => {
  if (env) await env.cleanup();
});

describe('Firestore rules: actual loopback emulator with synthetic claims and records', () => {
  it('permits own profile read but prevents cross-account get/list except authorized admin', async () => {
    await assertSucceeds(getDoc(doc(store('citizen'), 'users', identities.citizen)));
    await assertFails(getDoc(doc(store('citizen'), 'users', identities.otherCitizen)));
    await assertFails(getDocs(collection(store('citizen'), 'users')));
    await assertSucceeds(getDocs(collection(store('admin'), 'users')));
  });
  it('allows exact own citizen signup only; forged role/UID/email/custom privileges rejected', async () => {
    const db = store('unregistered');
    const uid = identities.unregistered;
    const profile = { uid, email: uid + '@example.test', role: 'citizen', name: 'Synthetic' };
    await assertFails(setDoc(doc(db, 'users', uid), { ...profile, role: 'admin' }));
    await assertFails(setDoc(doc(db, 'users', uid), { ...profile, email: 'foreign@example.test' }));
    await assertFails(setDoc(doc(db, 'users', 'someone-else'), profile));
    await assertFails(setDoc(doc(db, 'users', uid), { ...profile, approvedBy: 'forged' }));
    await assertSucceeds(setDoc(doc(db, 'users', uid), profile));
  });
  it('profile owner may update name but not role, UID, email or arbitrary authorization field', async () => {
    const db = store('citizen');
    const self = doc(db, 'users', identities.citizen);
    await assertSucceeds(updateDoc(self, { name: 'Updated synthetic' }));
    for (const data of [{ role: 'admin' }, { uid: identities.admin }, { email: 'forged@example.test' }, { approvedBy: identities.admin }]) {
      await assertFails(updateDoc(self, data));
    }
    await assertFails(updateDoc(doc(store('admin'), 'users', identities.citizen), { role: 'admin' }));
  });
  it('complaint read limited to owner, assigned authority, and admin; fake custom claim insufficient', async () => {
    for (const identity of ['citizen', 'authority', 'admin'] as const) {
      await assertSucceeds(getDoc(doc(store(identity), 'issues', ticket)));
    }
    for (const identity of ['otherCitizen', 'otherAuthority'] as const) {
      await assertFails(getDoc(doc(store(identity), 'issues', ticket)));
    }
    await assertFails(getDoc(doc(ctx('otherCitizen', { role: 'admin', admin: true }).firestore(), 'issues', ticket)));
    await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), 'issues', ticket)));
  });
  it('supports proper scoped portal queries but refuses unscoped owner/authority collection listing', async () => {
    await assertFails(getDocs(collection(store('citizen'), 'issues')));
    await assertFails(getDocs(collection(store('authority'), 'issues')));
    const own = await assertSucceeds(getDocs(query(collection(store('citizen'), 'issues'), where('userId', '==', identities.citizen))));
    const assigned = await assertSucceeds(getDocs(query(collection(store('authority'), 'issues'), where('assignedAuthorityUid', '==', identities.authority))));
    expect(own.docs.map(item => item.id)).toEqual([ticket]);
    expect(assigned.docs.map(item => item.id)).toEqual([ticket]);
    await assertSucceeds(getDocs(collection(store('admin'), 'issues')));
  });
  it('denies client lifecycle mutations, complaint creation, audit spoof and evidence deletion even for admin', async () => {
    for (const identity of ['citizen', 'authority', 'admin'] as const) {
      const db = store(identity);
      await assertFails(updateDoc(doc(db, 'issues', ticket), { status: 'Resolved', rveOutcome: 'Verified' }));
      await assertFails(deleteDoc(doc(db, 'issues', ticket)));
      await assertFails(setDoc(doc(db, 'issues', 'forged'), proof));
      await assertFails(setDoc(doc(db, 'auditLogs', 'forged'), { actorId: identities.admin }));
      await assertFails(updateDoc(doc(db, 'resolutionVerifications', 'verification-a'), { outcome: 'Verified' }));
      await assertFails(setDoc(doc(db, 'communityVerifications', 'forged'), { userId: identities.citizen, verdict: 'verified' }));
    }
  });
  it('manual queue and audit read admin-only; direct queue verdict write impossible', async () => {
    for (const identity of ['citizen', 'authority', 'otherAuthority'] as const) {
      await assertFails(getDoc(doc(store(identity), 'manualVerificationQueue', 'queue-a')));
      await assertFails(getDoc(doc(store(identity), 'auditLogs', 'audit-a')));
    }
    await assertSucceeds(getDoc(doc(store('admin'), 'manualVerificationQueue', 'queue-a')));
    await assertSucceeds(getDoc(doc(store('admin'), 'auditLogs', 'audit-a')));
    await assertFails(updateDoc(doc(store('admin'), 'manualVerificationQueue', 'queue-a'), { reviewStatus: 'Approved by Admin' }));
  });
  it('assignments, RVE and community records read only by intended portal or admin', async () => {
    for (const collectionName of ['assignments', 'resolutionVerifications'] as const) {
      const id = collectionName === 'assignments' ? 'assignment-a' : 'verification-a';
      await assertSucceeds(getDoc(doc(store('authority'), collectionName, id)));
      await assertSucceeds(getDoc(doc(store('admin'), collectionName, id)));
      await assertFails(getDoc(doc(store('otherAuthority'), collectionName, id)));
      await assertFails(getDoc(doc(store('citizen'), collectionName, id)));
    }
    await assertSucceeds(getDoc(doc(store('citizen'), 'communityVerifications', 'community-a')));
    await assertFails(getDoc(doc(store('otherCitizen'), 'communityVerifications', 'community-a')));
    await assertFails(getDoc(doc(store('authority'), 'communityVerifications', 'community-a')));
  });
  it('notification read exact recipient; owner can set only read=true, not redirect/edit/create', async () => {
    const own = doc(store('citizen'), 'notifications', 'notice-a');
    await assertSucceeds(getDoc(own));
    await assertFails(getDoc(doc(store('otherCitizen'), 'notifications', 'notice-a')));
    await assertFails(getDoc(doc(store('admin'), 'notifications', 'notice-a')));
    await assertFails(updateDoc(own, { read: true, title: 'Forged title' }));
    await assertFails(updateDoc(own, { recipientUid: identities.otherCitizen }));
    await assertSucceeds(updateDoc(own, { read: true }));
    await assertFails(updateDoc(own, { read: false }));
    await assertFails(setDoc(doc(store('citizen'), 'notifications', 'forged'), { read: true, recipientUid: identities.citizen }));
    await assertFails(deleteDoc(own));
  });
  it('unknown collection default deny, including admin and unauthenticated guest', async () => {
    await assertFails(getDoc(doc(store('admin'), 'privateUnknown', 'secret-a')));
    await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), 'privateUnknown', 'secret-a')));
    await assertFails(setDoc(doc(store('admin'), 'privateUnknown', 'forged'), sample));
  });
});

describe('Storage rules: all browser object access denied; server broker required', () => {
  it('existing proof and new upload cannot be accessed directly by any portal or guest', async () => {
    for (const context of [ctx('citizen'), ctx('authority'), ctx('admin'), ctx('otherAuthority'), env.unauthenticatedContext()]) {
      const bucket = context.storage('gs://' + projectId + '.appspot.com');
      const proofRef = ref(bucket, 'complaint_photos/synthetic-proof.txt');
      await assertFails(getMetadata(proofRef));
      await assertFails(getBytes(proofRef));
      await assertFails(deleteObject(proofRef));
      await assertFails(uploadBytes(ref(bucket, 'complaint_photos/forged.txt'), new Uint8Array([2]), { contentType: 'text/plain' }));
    }
  });
});
