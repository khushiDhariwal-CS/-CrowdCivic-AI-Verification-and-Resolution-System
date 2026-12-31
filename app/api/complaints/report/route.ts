import { NextResponse } from 'next/server';
import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { apiError, assertActorRole, HttpError, readId, readJson, readText, requireActor } from '@/lib/server-auth';
import { computePerceptualHash, decodeImageBytes, evaluateDuplicates, isValidCoordinate } from '@/lib/duplicates';
import { routeToDepartment } from '@/lib/lifecycle';
import { consumeRequestQuota } from '@/lib/server-quota';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const CATEGORIES = [
  'Roads & Infrastructure','Waste & Sanitation','Water & Drainage','Power & Street Lighting',
  'Traffic & Public Transit','Parks & Public Spaces','Public Safety & Vandalism','Other',
];
const SEVERITIES = ['Low','Medium','High','Critical'];
const OPEN = ['Submitted','Assigned','Acknowledged','In Progress','Under Verification','Rejected'];
const PLACEHOLDER = 'data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%20width=%22320%22%20height=%22180%22%3E%3Crect%20width=%22320%22%20height=%22180%22%20fill=%22%23e2e8f0%22/%3E%3Ctext%20x=%22160%22%20y=%2290%22%20text-anchor=%22middle%22%20fill=%22%23475569%22%20font-size=%2214%22%3EPrivate%20evidence%3C/text%3E%3C/svg%3E';

function list<T>(value: unknown): T[] { return Array.isArray(value) ? value : []; }
function publicIssue(id: string, d: FirebaseFirestore.DocumentData, uid: string) {
  // Return a deliberate allowlist; no location pins, emails, photos, evidence, audit, or other UIDs.
  const own = d.userId === uid;
  return {
    id, ticketId: d.ticketId || id, title: d.title || 'Civic issue',
    category: d.category || 'Other', issueType: d.issueType || '', description: own ? d.description || '' : '',
    department: d.department || 'Municipal Dept', severity: d.severity || 'Medium',
    status: d.status, createdAt: d.createdAt,
    location: { latitude: null, longitude: null, address: d.location?.city || 'City District', city: d.location?.city || '', area: '' },
    imageUrl: PLACEHOLDER, userId: own ? uid : '', userEmail: '',
    upvotes: d.upvotes || 0, supportersCount: d.supportersCount || 0,
    supporters: list<string>(d.supporters).includes(uid) ? [uid] : [],
    duplicateCount: d.duplicateCount || 0, isDuplicate: Boolean(d.isDuplicate),
    voteStats: d.voteStats || { yes: 0, no: 0 }, isDisputed: Boolean(d.isDisputed), communityDisputed: Boolean(d.communityDisputed),
    communityVotes: list<Record<string, unknown>>(d.communityVotes).map(v => ({
      userId: v.userId === uid ? uid : '', userEmail: v.userId === uid ? 'You' : 'Community member',
      vote: v.vote, comment: v.userId === uid && typeof v.comment === 'string' ? v.comment : '', createdAt: v.createdAt,
    })),
  };
}

export async function GET(req: Request) {
  try {
    const actor = await requireActor(req, ['citizen']);
    await consumeRequestQuota(actor, 'feed-read', 60, 60_000);
    const snap = await actor.db.collection('issues').orderBy('createdAt', 'desc').limit(100).get();
    const reports = snap.docs.filter(doc => !doc.data().archivedAt && !doc.data().isDuplicate)
      .map(doc => publicIssue(doc.id, doc.data(), actor.uid));
    return NextResponse.json({ success: true, reports }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) { return apiError(error); }
}

async function prepareReport(value: unknown, actor: Awaited<ReturnType<typeof requireActor>>) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Report details required.');
  const input = value as Record<string, unknown>;
  const title = readText(input.title, 'title', 240, true);
  const category = readText(input.category, 'category', 120, true);
  if (!CATEGORIES.includes(category)) throw new HttpError(400, 'Unknown complaint category.');
  const description = readText(input.description, 'description', 2500, true);
  const issueType = readText(input.issueType, 'issueType', 120);
  const severity = readText(input.severity, 'severity', 20, true);
  if (!SEVERITIES.includes(severity)) throw new HttpError(400, 'Invalid severity.');
  const rawLocation = input.location;
  if (!rawLocation || typeof rawLocation !== 'object' || Array.isArray(rawLocation)) throw new HttpError(400, 'Location required.');
  const loc = rawLocation as Record<string, unknown>;
  if (!isValidCoordinate(loc.latitude, 90) || !isValidCoordinate(loc.longitude, 180)) throw new HttpError(400, 'Invalid coordinates.');
  const location = { latitude: loc.latitude, longitude: loc.longitude, address: readText(loc.address, 'address', 500),
    city: readText(loc.city, 'city', 120), area: readText(loc.area, 'area', 120) };
  if (typeof input.imageUrl !== 'string') throw new HttpError(400, 'An original photograph is required.');
  const bytes = decodeImageBytes(input.imageUrl);
  if (!bytes) throw new HttpError(400, 'Invalid photograph.');
  let normalized: Buffer;
  try {
    normalized = await sharp(bytes, { limitInputPixels: 12_000_000, failOn: 'error' })
      .rotate().resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 78 }).toBuffer();
  } catch { throw new HttpError(400, 'Photograph could not be decoded.'); }
  if (normalized.length > 350_000) throw new HttpError(413, 'Photograph too large. Select a smaller image.');
  const imageHash = await computePerceptualHash(normalized);
  if (!imageHash) throw new HttpError(400, 'Photograph could not be processed.');
  const imageUrl = 'data:image/jpeg;base64,' + normalized.toString('base64');
  // Free-text and suggested classifications are untrusted citizen-submitted details;
  // never copy client AI scores, UID, status, assignment, evidence path, history or RVE data.
  const now = new Date().toISOString();
  const originalSha256 = createHash('sha256').update(bytes).digest('hex');
  return { originalSha256, ticketId: 'CIV-' + randomUUID().slice(0, 12).toUpperCase(),
    userId: actor.uid, userEmail: actor.email, title, category, issueType, description, severity,
    department: routeToDepartment(category), location, imageUrl, imageHash,
    status: 'Submitted', createdAt: now, updatedAt: now, upvotes: 1,
    supportersCount: 1, supporters: [actor.uid], duplicateCount: 0,
    aiAnalysis: { category, issueType, description, severity, department: routeToDepartment(category), confidenceScore: 0 },
  };
}

export async function POST(req: Request) {
  try {
    const actor = await requireActor(req, ['citizen']);
    const body = await readJson(req, 1_500_000);
    await consumeRequestQuota(actor, 'report-mutation', 30, 60_000);
    const action = body.action;
    if (action === 'create' || action === 'join') {
      const requestId = readId(body.requestId, 'requestId');
      const report = await prepareReport(body.report, actor);
      const analysisId = body.analysisId == null ? null : readId(body.analysisId, 'analysisId');
      const fingerprint = createHash('sha256').update(JSON.stringify([action, analysisId, body.complaintId || null, report.title, report.description, report.category, report.issueType, report.severity, report.location, report.imageUrl])).digest('hex');
      const key = actor.db.collection('reportRequests').doc(actor.uid + '_' + requestId);
      const issueRef = actor.db.collection('issues').doc();
      const parentRef = action === 'join' ? actor.db.collection('issues').doc(readId(body.complaintId, 'complaintId')) : null;
      const result = await actor.db.runTransaction(async tx => {
        await assertActorRole(tx, actor, ['citizen']);
        const prior = await tx.get(key);
        if (prior.exists) {
          const data = prior.data()!;
          if (data.action !== action || data.fingerprint !== fingerprint) throw new HttpError(409, 'Request ID already used for another action.');
          return data.result;
        }
        let trustedAnalysis = report.aiAnalysis as FirebaseFirestore.DocumentData;
        let matchedAnalysisId: string | null = null;
        if (analysisId) {
          const receipt = await tx.get(actor.db.collection('intakeAnalyses').doc(analysisId));
          const analysis = receipt.data();
          const age = Date.now() - Date.parse(analysis?.createdAt || '');
          if (!analysis || analysis.userId !== actor.uid || analysis.imageSha256 !== report.originalSha256
            || !Number.isFinite(age) || age < 0 || age > 15*60_000 || !analysis.analysis
            || typeof analysis.analysis !== 'object') {
            throw new HttpError(409, 'Analysis expired or does not match your photograph. Please analyze again.');
          }
          if (analysis.analysis.isCivicIssue === false) throw new HttpError(400, 'The analyzed photograph did not identify a civic issue.');
          if (JSON.stringify(analysis.analysis).length > 180_000) throw new HttpError(413, 'Analysis metadata too large. Please retry.');
          trustedAnalysis = analysis.analysis;
          matchedAnalysisId = analysisId;
        }
        let parent: FirebaseFirestore.DocumentData | undefined;
        let match: any;
        if (parentRef) {
          const snap = await tx.get(parentRef);
          parent = snap.data();
          if (!parent || parent.archivedAt || !OPEN.includes(parent.status) || parent.isDuplicate) throw new HttpError(409, 'Related complaint is no longer available.');
          const evaluated = await evaluateDuplicates({ ...report.location, title: report.title, description: report.description, category: report.category, issueType: report.issueType, imageHash: report.imageHash }, [{ ...parent, id: snap.id }]);
          if (!evaluated.duplicateFound || !evaluated.topMatch) throw new HttpError(409, 'The selected complaint no longer passes duplicate matching.');
          match = evaluated.topMatch;
          if (list<string>(parent.supporters).includes(actor.uid)) throw new HttpError(409, 'You already support this complaint.');
          const supporters = [...new Set([...list<string>(parent.supporters), actor.uid])];
          if (supporters.length > 500) throw new HttpError(409, 'Support limit reached.');
          const severity = supporters.length >= 15 ? 'Critical' : supporters.length >= 5 && parent.severity !== 'Critical' ? 'High' : parent.severity;
          parent = { ...parent, supporters, supportersCount: supporters.length, upvotes: supporters.length,
            duplicateCount: Number(parent.duplicateCount || 0) + 1, severity, updatedAt: report.createdAt };
          tx.update(parentRef, { supporters, supportersCount: supporters.length, upvotes: supporters.length,
            duplicateCount: parent.duplicateCount, severity, updatedAt: report.createdAt });
        }
        const baseReport = { ...report, aiAnalysis: trustedAnalysis, analysisId: matchedAnalysisId,
          publicSafetyAlert: trustedAnalysis.publicSafetyAlert === true,
          estimatedResolutionTime: typeof trustedAnalysis.estimatedResolutionTime === 'string' ? trustedAnalysis.estimatedResolutionTime.slice(0,120) : '' };
        const saved = parentRef && match ? {
          ...baseReport, parentId: parentRef.id, isDuplicate: true,
          duplicateMatchInfo: { overallScore: match.overallScore, locationScore: match.locationScore, imageScore: match.imageScore, textualScore: match.textualScore, reason: match.reason },
        } : baseReport;
        tx.create(issueRef, saved);
        tx.create(actor.db.collection('notifications').doc(), {
          recipientUid: actor.uid, recipientRole: 'citizen', complaintId: issueRef.id, ticketId: report.ticketId,
          title: 'Complaint registered: ' + report.ticketId, message: 'Your report was received.',
          type: 'COMPLAINT_REGISTERED', read: false, createdAt: report.createdAt,
        });
        tx.create(actor.db.collection('auditLogs').doc(), {
          timestamp: report.createdAt, userId: actor.uid, actorId: actor.uid, email: actor.email, role: 'citizen',
          actorRole: 'citizen', complaintId: issueRef.id, ticketId: report.ticketId, previousState: 'NEW', newState: 'Submitted',
          action: 'COMPLAINT_REGISTERED', portal: 'citizen', status: 'SUCCESS', details: parentRef ? 'Duplicate complaint linked.' : 'Complaint registered.',
        });
        // Store only IDs, not bulky photos, in replay ledger.
        const response = { id: issueRef.id, parentId: parentRef?.id || null };
        tx.create(key, { action, fingerprint, result: response, createdAt: report.createdAt });
        return response;
      });
      const snap = await actor.db.collection('issues').doc(result.id).get();
      if (!snap.exists || snap.data()?.userId !== actor.uid) throw new HttpError(409, 'Report no longer available.');
      return NextResponse.json({ success: true, report: { id: snap.id, ...snap.data() }, parentId: result.parentId });
    }

    const ref = actor.db.collection('issues').doc(readId(body.complaintId, 'complaintId'));
    const result = await actor.db.runTransaction(async tx => {
      await assertActorRole(tx, actor, ['citizen']);
      const snap = await tx.get(ref);
      const issue = snap.data();
      if (!issue || issue.archivedAt) throw new HttpError(404, 'Complaint not found.');
      if (action === 'delete') {
        if (issue.userId !== actor.uid || issue.status !== 'Submitted' || issue.assignedAuthorityUid || issue.isDuplicate || (issue.duplicateCount || 0) > 0) {
          throw new HttpError(403, 'Only your own unassigned standalone submitted complaints may be removed.');
        }
        tx.update(ref, { archivedAt: new Date().toISOString(), archivedBy: actor.uid });
        tx.create(actor.db.collection('auditLogs').doc(), { timestamp: new Date().toISOString(), userId: actor.uid, actorId: actor.uid, email: actor.email, role: 'citizen', actorRole: 'citizen', complaintId: ref.id, ticketId: issue.ticketId, action: 'CITIZEN_ARCHIVE_REPORT', portal: 'citizen', status: 'SUCCESS', details: 'Citizen archived their unassigned complaint.' });
        return {};
      }
      if (action === 'support') {
        if (!OPEN.includes(issue.status) || issue.isDuplicate) throw new HttpError(409, 'This ticket is no longer open for support.');
        const previous = list<string>(issue.supporters);
        if (previous.includes(actor.uid)) return publicIssue(ref.id, issue, actor.uid);
        if (previous.length >= 500) throw new HttpError(409, 'Support limit reached.');
        const supporters = [...new Set([...previous, actor.uid])];
        const severity = supporters.length >= 15 ? 'Critical' : supporters.length >= 5 && issue.severity !== 'Critical' ? 'High' : issue.severity;
        const update = { supporters, supportersCount: supporters.length, upvotes: supporters.length, severity };
        tx.update(ref, update);
        return publicIssue(ref.id, { ...issue, ...update }, actor.uid);
      }
      if (action === 'vote') {
        if (issue.isDuplicate || !['Resolved','Closed'].includes(issue.status)) throw new HttpError(409, 'Only completed complaints may be reviewed.');
        if (body.vote !== 'yes' && body.vote !== 'no') throw new HttpError(400, 'Invalid vote.');
        const comment = readText(body.comment, 'comment', 1000);
        const previous = list<Record<string, unknown>>(issue.communityVotes);
        if (previous.some(v => v.userId === actor.uid)) throw new HttpError(409, 'Your vote is already recorded.');
        if (previous.length >= 500) throw new HttpError(409, 'Vote limit reached.');
        const vote = { userId: actor.uid, userEmail: actor.email, vote: body.vote, comment, createdAt: new Date().toISOString() };
        const communityVotes = [...previous, vote];
        const yes = communityVotes.filter(v => v.vote === 'yes').length;
        const no = communityVotes.filter(v => v.vote === 'no').length;
        // Deliberately never change official status, RVE outcome, evidence or audit.
        const update = { communityVotes, voteStats: { yes, no }, communityDisputed: no >= 2 && no >= yes };
        tx.update(ref, update);
        tx.create(actor.db.collection('communityVerifications').doc(ref.id + '_' + actor.uid), { complaintId: ref.id, ticketId: issue.ticketId, ...vote });
        return publicIssue(ref.id, { ...issue, ...update }, actor.uid);
      }
      throw new HttpError(400, 'Unsupported action.');
    });
    return NextResponse.json({ success: true, report: result });
  } catch (error) { return apiError(error); }
}
