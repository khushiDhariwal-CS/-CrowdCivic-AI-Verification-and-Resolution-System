import { NextResponse } from 'next/server';
import { apiError, assertActorRole, HttpError, readId, readJson, readText, requireActor, requireRecentAuth } from '@/lib/server-auth';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    const actor = await requireActor(req, ['admin']);
    requireRecentAuth(actor);
    const body = await readJson(req);
    const queueItemId = readId(body.queueItemId, 'queueItemId');
    const complaintId = readId(body.complaintId, 'complaintId');
    const decision = body.decision;
    if (decision !== 'approve' && decision !== 'reject_rework') throw new HttpError(400, 'Valid review decision required.');
    const reviewNotes = readText(body.reviewNotes, 'reviewNotes', 1500, true);
    const timestamp = new Date().toISOString();
    const result = await actor.db.runTransaction(async tx => {
      await assertActorRole(tx, actor, ['admin']);
      const issueRef = actor.db.collection('issues').doc(complaintId);
      const queueRef = actor.db.collection('manualVerificationQueue').doc(queueItemId);
      const [issueSnap, queueSnap] = await Promise.all([tx.get(issueRef), tx.get(queueRef)]);
      const issue = issueSnap.data();
      const queue = queueSnap.data();
      if (!issueSnap.exists || !queueSnap.exists || !issue || !queue) throw new HttpError(404, 'Complaint or review record not found.');
      if (queue.complaintId !== complaintId || queue.reviewStatus !== 'Pending Review' ||
        !['Rejected', 'Under Verification'].includes(issue.status) || issue.manualReviewQueue !== true ||
        issue.archivedAt || (issue.manualQueueItemId && issue.manualQueueItemId !== queueItemId) ||
        queue.authorityUid !== issue.assignedAuthorityUid) {
        throw new HttpError(409, 'This review is no longer pending for the specified complaint.');
      }
      // Require the server-generated queue linkage; legacy client-authored records need fresh verification.
      if (issue.manualQueueItemId !== queueItemId) throw new HttpError(409, 'Legacy review must be resubmitted using the trusted verification workflow.');
      const approved = decision === 'approve';
      const newStatus = approved ? 'Resolved' : 'In Progress';
      const reviewStatus = approved ? 'Approved by Admin' : 'Returned for Rework';
      const ticketId = String(issue.ticketId || complaintId);
      const issueUpdate: Record<string, unknown> = {
        status: newStatus, manualReviewQueue: false, manualQueueItemId: null,
        isDisputed: !approved, updatedAt: timestamp,
        manualReviewDecision: { decision, reviewedBy: actor.email, reviewedAt: timestamp, notes: reviewNotes },
        statusHistory: [
          ...(Array.isArray(issue.statusHistory) ? issue.statusHistory.slice(-99) : []),
          { previousStatus: issue.status, newStatus, actorUid: actor.uid, actorEmail: actor.email, actorRole: actor.role, notes: reviewNotes, timestamp },
        ],
      };
      if (approved) {
        issueUpdate.resolvedAt = timestamp;
        issueUpdate.resolvedBy = 'Admin Override (' + actor.email + ')';
      }
      tx.update(queueRef, { reviewStatus, reviewedBy: actor.email, reviewedByUid: actor.uid, reviewedAt: timestamp, reviewNotes });
      tx.update(issueRef, issueUpdate);
      tx.create(actor.db.collection('auditLogs').doc(), {
        timestamp, userId: actor.uid, actorId: actor.uid, email: actor.email, role: 'admin', actorRole: 'admin',
        complaintId, ticketId, previousState: issue.status, newState: newStatus,
        action: approved ? 'ADMIN_MANUAL_REVIEW_APPROVED' : 'ADMIN_MANUAL_REVIEW_REJECTED',
        portal: 'admin', status: approved ? 'SUCCESS' : 'WARNING',
        details: reviewNotes,
      });
      const recipients = [{ uid: issue.assignedAuthorityUid, role: 'authority' }, { uid: issue.userId, role: 'citizen' }];
      for (const recipient of recipients) {
        if (typeof recipient.uid !== 'string' || !recipient.uid) continue;
        tx.create(actor.db.collection('notifications').doc(), {
          recipientUid: recipient.uid, recipientRole: recipient.role, complaintId, ticketId,
          title: approved ? 'Manual Review Approved: ' + ticketId : 'Rework Required: ' + ticketId,
          message: approved ? 'Admin completed manual verification.' : 'Admin requested additional repair work.',
          type: 'MANUAL_REVIEW_DECISION', read: false, createdAt: timestamp,
        });
      }
      return { complaintId, newStatus, reviewStatus };
    });
    return NextResponse.json({ success: true, ...result });
  } catch (error: unknown) {
    return apiError(error);
  }
}
