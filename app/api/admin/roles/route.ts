import { NextResponse } from 'next/server';
import { getAdminAuth } from '@/lib/firebase-admin';
import { apiError, assertActorRole, HttpError, readId, readJson, requireActor, requireRecentAuth } from '@/lib/server-auth';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    const actor = await requireActor(req, ['admin']);
    requireRecentAuth(actor);
    const body = await readJson(req);
    const targetUid = readId(body.targetUid, 'targetUid');
    const role = body.newRole;
    if (role !== 'citizen' && role !== 'authority' && role !== 'admin') throw new HttpError(400, 'Valid account role required.');
    if (targetUid === actor.uid) throw new HttpError(403, 'You cannot modify your own role.');
    const targetAuth = await getAdminAuth().getUser(targetUid).catch(error => {
      if (error?.code === 'auth/user-not-found') throw new HttpError(404, 'Target account not found.');
      throw error;
    });
    if (targetAuth.disabled) throw new HttpError(409, 'Target account is disabled.');
    const timestamp = new Date().toISOString();
    await actor.db.runTransaction(async tx => {
      await assertActorRole(tx, actor, ['admin']);
      const userRef = actor.db.collection('users').doc(targetUid);
      const target = await tx.get(userRef);
      if (!target.exists) throw new HttpError(404, 'Target profile not found.');
      if (target.data()?.role === role) throw new HttpError(409, 'Account already has that role.');
      tx.update(userRef, { role, updatedAt: timestamp });
      tx.create(actor.db.collection('auditLogs').doc(), {
        timestamp, userId: actor.uid, actorId: actor.uid, email: actor.email,
        role: 'admin', actorRole: 'admin', action: 'ROLE_PERMISSIONS_CHANGED',
        portal: 'admin', status: 'SUCCESS', details: 'Changed role of ' + targetUid + ' to ' + role,
      });
    });
    return NextResponse.json({ success: true, uid: targetUid, role });
  } catch (error: unknown) {
    return apiError(error);
  }
}
