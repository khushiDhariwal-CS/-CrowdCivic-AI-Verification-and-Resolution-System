import { db } from './firebase';
import { collection, getDocs, query, orderBy, limit } from 'firebase/firestore';

export interface AuditLogEntry {
  id?: string;
  timestamp: string;
  userId: string;
  actorId?: string;
  email: string;
  role: 'citizen' | 'authority' | 'admin' | 'guest' | 'rve';
  actorRole?: 'citizen' | 'authority' | 'admin' | 'guest' | 'rve';
  complaintId?: string;
  ticketId?: string;
  previousState?: string;
  newState?: string;
  action:
    | 'LOGIN_SUCCESS'
    | 'SIGNUP_SUCCESS'
    | 'LOGIN_FAILED'
    | 'LOGIN_CREDENTIAL_MISMATCH'
    | 'UNAUTHORIZED_PORTAL_ATTEMPT'
    | 'SECURITY_PIN_VERIFIED'
    | 'SECURITY_PIN_FAILED'
    | 'COMPLAINT_REGISTERED'
    | 'COMPLAINT_ASSIGNED'
    | 'ISSUE_STATUS_UPDATED'
    | 'RVE_VERIFIED'
    | 'RVE_REJECTED'
    | 'RVE_BYPASS_BLOCKED'
    | 'ADMIN_MANUAL_REVIEW_APPROVED'
    | 'ADMIN_MANUAL_REVIEW_REJECTED'
    | 'ROLE_PERMISSIONS_CHANGED'
    | 'AUTHORITY_ACCOUNT_PROVISIONED'
    | 'SESSION_LOCKED'
    | 'ADMIN_ISSUE_FLAGGED'
    | 'ADMIN_ISSUE_UNFLAGGED'
    | 'ADMIN_DELETE_ISSUE'
    | 'AUTHORITY_DELETE_RESOLVED_ISSUE';
  portal: 'auth' | 'citizen' | 'authority' | 'admin' | 'rve';
  status: 'SUCCESS' | 'DENIED' | 'WARNING';
  details: string;
  verificationDetails?: Record<string, any>;
  deviceInfo?: string;
}

// Audit is server-owned; browser-supplied logs are not authoritative.
export async function getSecurityAuditLogs(maxEntries = 50): Promise<AuditLogEntry[]> {
  const q = query(collection(db, 'auditLogs'), orderBy('timestamp', 'desc'), limit(maxEntries));
  const snapshot = await getDocs(q);
  return snapshot.docs.map(d => ({ ...(d.data() as AuditLogEntry), id: d.id }));
}
