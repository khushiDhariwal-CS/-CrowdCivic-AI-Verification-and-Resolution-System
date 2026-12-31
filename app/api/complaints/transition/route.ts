import { NextResponse } from 'next/server';
import { apiError, assertActorRole, assertAssigned, HttpError, readId, readJson, readText, requireActor, requireRecentAuth } from '@/lib/server-auth';
import { validateStatusTransition } from '@/lib/lifecycle';
import type { ComplaintStatus } from '@/lib/types/civic';

export const dynamic = 'force-dynamic';

/** All lifecycle/assignment writes, audit and notifications commit together. */
export async function POST(req: Request) {
  try {
    const actor = await requireActor(req, ['admin', 'authority']);
    const body = await readJson(req);
    const complaintId = readId(body.complaintId, 'complaintId');
    const notes = readText(body.notes, 'notes', 1500);
    const action = body.action === undefined ? 'transition' : body.action;
    if (!['transition', 'flag', 'delete'].includes(String(action))) throw new HttpError(400, 'Invalid action.');
    const timestamp = new Date().toISOString();
    const result = await actor.db.runTransaction(async tx => {
      await assertActorRole(tx, actor, ['admin', 'authority']);
      const issueRef = actor.db.collection('issues').doc(complaintId);
      const issueSnap = await tx.get(issueRef);
      const issue = issueSnap.data();
      if (!issueSnap.exists || !issue || issue.archivedAt) throw new HttpError(404, 'Complaint not found.');
      if (actor.role === 'authority') assertAssigned(actor, issue);
      const previousStatus = issue.status as ComplaintStatus;
      const ticketId = String(issue.ticketId || complaintId);
      let targetStatus = previousStatus;
      let auditAction = 'ISSUE_STATUS_UPDATED';
      let auditDetails: string;
      let assignment: Record<string, unknown> | null = null;
      const notifications: Record<string, unknown>[] = [];
      const update: Record<string, unknown> = { updatedAt: timestamp };
      if (action === 'flag') {
        if (actor.role !== 'admin') throw new HttpError(403, 'Admin access required.');
        requireRecentAuth(actor);
        if (typeof body.flag !== 'boolean') throw new HttpError(400, 'Boolean flag required.');
        update.adminFlagged = body.flag;
        update.adminFlaggedAt = timestamp;
        // A moderation flag must not alter verification verdict or review state.
        auditAction = body.flag ? 'ADMIN_ISSUE_FLAGGED' : 'ADMIN_ISSUE_UNFLAGGED';
        auditDetails = notes || 'Admin changed moderation flag.';
      } else if (action === 'delete') {
        requireRecentAuth(actor);
        if (!['Resolved', 'Closed'].includes(previousStatus) || issue.manualReviewQueue) {
          throw new HttpError(409, 'Only completed complaints without pending review can be archived.');
        }
        const reason = readText(body.reason, 'reason', 1500, true);
        update.archivedAt = timestamp;
        update.archivedBy = actor.uid;
        auditAction = actor.role === 'admin' ? 'ADMIN_DELETE_ISSUE' : 'AUTHORITY_DELETE_RESOLVED_ISSUE';
        auditDetails = 'Archived without deleting evidence. Reason: ' + reason;
      } else {
        targetStatus = body.targetStatus as ComplaintStatus;
        if (actor.role === 'admin') {
          requireRecentAuth(actor);
          // Resolved/Closed can only arise from the verification/manual-review endpoint.
          if (targetStatus !== 'Assigned' || !['Submitted', 'Assigned'].includes(previousStatus)) {
            throw new HttpError(409, 'Assignment is permitted only for submitted or assigned complaints.');
          }
          const assignedUid = readId(body.assignedAuthorityUid, 'assignedAuthorityUid');
          const assigned = await tx.get(actor.db.collection('users').doc(assignedUid));
          if (!assigned.exists || assigned.data()?.role !== 'authority') throw new HttpError(400, 'Selected account is not a Field Authority.');
          const details = assigned.data()!;
          update.assignedAuthorityUid = assignedUid;
          update.assignedAuthorityEmail = String(details.email || '');
          update.assignedAt = timestamp;
          update.department = String(details.department || issue.department || 'Municipal Dept');
          auditAction = 'COMPLAINT_ASSIGNED';
          notifications.push({
            recipientUid: assignedUid, recipientRole: 'authority', complaintId, ticketId,
            title: 'New Complaint Assigned: ' + ticketId,
            message: 'A complaint has been assigned to your account.',
            type: 'COMPLAINT_ASSIGNED', read: false, createdAt: timestamp,
          });
        } else {
          // Under Verification is server-owned; no direct bypass, reassignment or claim.
          if (!['Acknowledged', 'In Progress'].includes(targetStatus) || issue.manualReviewQueue) {
            throw new HttpError(403, 'Submit resolution evidence through the verification workflow.');
          }
          const validation = validateStatusTransition({ actorRole: 'authority', currentStatus: previousStatus, targetStatus, viaRve: false });
          if (!validation.allowed) throw new HttpError(409, validation.reason || 'Invalid complaint status transition.');
          if (targetStatus === 'Acknowledged') {
            update.acknowledgedBy = actor.email;
            update.acknowledgedAt = timestamp;
          }
        }
        update.status = targetStatus;
        update.statusHistory = [
          ...(Array.isArray(issue.statusHistory) ? issue.statusHistory.slice(-99) : []),
          { previousStatus, newStatus: targetStatus, actorUid: actor.uid, actorEmail: actor.email, actorRole: actor.role, notes, timestamp },
        ];
        assignment = {
          complaintId, ticketId, department: update.department || issue.department || 'Municipal Dept',
          authorityUid: update.assignedAuthorityUid || issue.assignedAuthorityUid || '',
          authorityEmail: update.assignedAuthorityEmail || issue.assignedAuthorityEmail || '',
          status: targetStatus, notes, updatedAt: timestamp,
        };
        if (typeof issue.userId === 'string' && issue.userId) notifications.push({
          recipientUid: issue.userId, recipientRole: 'citizen', complaintId, ticketId,
          title: 'Update on ' + ticketId + ': ' + targetStatus,
          message: 'Your complaint is now ' + targetStatus + '.',
          type: targetStatus === 'In Progress' ? 'WORK_STARTED' : 'COMPLAINT_ASSIGNED',
          read: false, createdAt: timestamp,
        });
        auditDetails = 'Complaint transitioned from ' + previousStatus + ' to ' + targetStatus + '. ' + notes;
      }
      tx.update(issueRef, update);
      if (assignment) tx.create(actor.db.collection('assignments').doc(), assignment);
      notifications.forEach(notification => tx.create(actor.db.collection('notifications').doc(), notification));
      tx.create(actor.db.collection('auditLogs').doc(), {
        timestamp, actorId: actor.uid, userId: actor.uid, email: actor.email,
        actorRole: actor.role, role: actor.role, complaintId, ticketId,
        previousState: previousStatus, newState: targetStatus,
        action: auditAction, portal: actor.role, status: 'SUCCESS', details: auditDetails,
      });
      return { complaintId, previousStatus, newStatus: targetStatus, archived: action === 'delete' };
    });
    return NextResponse.json({ success: true, ...result });
  } catch (error: unknown) {
    return apiError(error);
  }
}
