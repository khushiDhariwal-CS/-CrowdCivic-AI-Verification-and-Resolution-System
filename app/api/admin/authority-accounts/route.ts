import { NextResponse } from 'next/server';
import { getAdminAuth } from '@/lib/firebase-admin';
import { apiError, assertActorRole, HttpError, readJson, readText, requireActor, requireRecentAuth } from '@/lib/server-auth';

export const dynamic = 'force-dynamic';

/** Provision a disabled Auth account, commit the real UID/role, then enable sign-in. */
export async function POST(req: Request) {
  try {
    const actor = await requireActor(req, ['admin']);
    requireRecentAuth(actor);
    const body = await readJson(req);
    const email = readText(body.email, 'email', 254, true).toLowerCase();
    const name = readText(body.name, 'name', 120) || 'Municipal Field Officer';
    const department = readText(body.department, 'department', 160, true);
    const password = body.password;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      typeof password !== 'string' || password.length < 12 || password.length > 128) {
      throw new HttpError(400, 'Valid email and a password of at least 12 characters are required.');
    }
    const auth = getAdminAuth();
    let uid: string;
    try {
      const record = await auth.createUser({ email, password, displayName: name, emailVerified: false, disabled: true });
      uid = record.uid;
    } catch (error: unknown) {
      if ((error as { code?: string })?.code === 'auth/email-already-exists') {
        throw new HttpError(409, 'Account already exists. Use role management instead.');
      }
      throw error;
    }
    const timestamp = new Date().toISOString();
    const userRef = actor.db.collection('users').doc(uid);
    const auditRef = actor.db.collection('auditLogs').doc();
    // Auth and Firestore cannot participate in one transaction. An incomplete
    // provision remains disabled; never fabricate a profile for an Auth failure.
    try {
      await actor.db.runTransaction(async tx => {
        await assertActorRole(tx, actor, ['admin']);
        tx.create(userRef, {
          uid, email, name, role: 'authority', department, approvedBy: actor.email,
          authAccountCreated: true, createdAt: timestamp, updatedAt: timestamp,
        });
        tx.create(auditRef, {
          timestamp, userId: actor.uid, actorId: actor.uid, email: actor.email,
          role: 'admin', actorRole: 'admin', action: 'AUTHORITY_ACCOUNT_PROVISIONED',
          portal: 'admin', status: 'WARNING', details: 'Authority account prepared; sign-in activation pending for ' + uid,
        });
      });
    } catch (error) {
      await auth.deleteUser(uid).catch(() => console.error('Disabled account requires operator cleanup.'));
      throw error;
    }
    // Recheck permission before activation. Failure leaves disabled account for
    // explicit operator reconciliation rather than pretending it was provisioned.
    await actor.db.runTransaction(async tx => { await assertActorRole(tx, actor, ['admin']); });
    await auth.updateUser(uid, { disabled: false });
    try {
      await actor.db.runTransaction(async tx => {
        await assertActorRole(tx, actor, ['admin']);
        tx.update(auditRef, { status: 'SUCCESS', details: 'Authority account activated for ' + uid });
      });
    } catch (error) {
      await auth.updateUser(uid, { disabled: true }).catch(() => console.error('Authority account requires operator reconciliation.'));
      throw error;
    }
    return NextResponse.json({ success: true, uid, email, role: 'authority', department, authAccountCreated: true, iamNotice: null });
  } catch (error: unknown) {
    return apiError(error);
  }
}
