import { NextRequest, NextResponse } from 'next/server';
import { createHash, randomUUID } from 'node:crypto';
import { getAdminStorage } from '@/lib/firebase-admin';
import { requireActor, assertAssigned, assertActorRole, HttpError, apiError, readId, readJson } from '@/lib/server-auth';
import { executeRVE, extractKeyframesFromVideoBuffer, runGate1Geofence } from '@/lib/rve';
import { validateEvidenceImage } from '@/lib/server-evidence';
import { consumeRequestQuota } from '@/lib/server-quota';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
const MAX_VIDEO = 12 * 1024 * 1024;
const MAX_REQUEST = 4 * 1024 * 1024 + 65536;
const MAX_IMAGE = 2 * 1024 * 1024;
const ATTEMPT_MAX_AGE = 5 * 60 * 1000;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function location(value: unknown) {
  const v = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const valid = (n: unknown, limit: number) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= limit ? n : null;
  return {
    latitude: valid(v.latitude, 90), longitude: valid(v.longitude, 180),
    accuracy: typeof v.accuracy === 'number' && Number.isFinite(v.accuracy) && v.accuracy >= 0 && v.accuracy <= 10000 ? v.accuracy : null,
    address: typeof v.address === 'string' ? v.address.slice(0, 300) : '',
  };
}
function checkState(issue: FirebaseFirestore.DocumentData) {
  if (issue.status !== 'In Progress' || issue.isDuplicate || issue.manualReviewQueue || issue.archivedAt) throw new HttpError(409, 'Complaint is not eligible for a new resolution attempt.');
}
function originalPathAllowed(path: string, issueId: string, issue: FirebaseFirestore.DocumentData) {
  const current = `complaints/${issue.userId}/${issueId}/`;
  return path.startsWith(current) && /^evidence_[\w-]+\.(jpg|jpeg|png|webp)$/.test(path.slice(current.length)) && !path.includes('..');
}
async function downloadBounded(path: string, max: number, mediaPrefix: string) {
  const file = getAdminStorage().file(path);
  const [metadata] = await file.getMetadata();
  const size = Number(metadata.size);
  if (!Number.isFinite(size) || size <= 0 || size > max || !metadata.contentType?.startsWith(mediaPrefix)) throw new Error('Evidence size/type is invalid.');
  // Pin to immutable generation to avoid retrieving different bytes after checking metadata.
  const pinned = getAdminStorage().file(path, { generation: metadata.generation });
  const [bytes] = await pinned.download();
  if (bytes.length !== size || bytes.length > max) throw new Error('Evidence changed during read.');
  return { bytes, metadata };
}
async function originalEvidence(issueId: string, issue: FirebaseFirestore.DocumentData): Promise<Buffer | null> {
  try {
    if (typeof issue.imageStoragePath === 'string' && originalPathAllowed(issue.imageStoragePath, issueId, issue)) {
      const { bytes } = await downloadBounded(issue.imageStoragePath, MAX_IMAGE, 'image/');
      return (await validateEvidenceImage(bytes.toString('base64'), undefined, MAX_IMAGE)).bytes;
    }
    // Legacy inline data is read from the authorized immutable complaint only. Never fetch a URL supplied in a document/body.
    if (typeof issue.imageUrl === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(issue.imageUrl)) {
      return (await validateEvidenceImage(issue.imageUrl, undefined, MAX_IMAGE)).bytes;
    }
  } catch { /* missing/corrupt evidence cannot pass Gate 2 */ }
  return null;
}

// A recording ticket binds an authenticated, currently assigned authority to a server timestamp.
// Ordinary browser GPS and video remain untrusted device inputs; this is not hardware attestation.
export async function PUT(req: NextRequest) {
  try {
    const actor = await requireActor(req, ['authority']);
    const body = await readJson(req);
    const issueId = readId(body.issueId, 'issueId');
    const gps = location(body.authorityLocation);
    const issueRef = actor.db.collection('issues').doc(issueId);
    const attemptRef = actor.db.collection('resolutionAttempts').doc(randomUUID());
    const now = new Date().toISOString();
    await consumeRequestQuota(actor, 'recording', 6, 60_000);
    await actor.db.runTransaction(async tx => {
      await assertActorRole(tx, actor, ['authority']);
      const snap = await tx.get(issueRef);
      if (!snap.exists) throw new HttpError(404, 'Complaint not found.');
      const issue = snap.data()!;
      assertAssigned(actor, issue);
      checkState(issue);
      if (typeof issue.activeRveAttemptId === 'string') {
        const active = await tx.get(actor.db.collection('resolutionAttempts').doc(issue.activeRveAttemptId));
        if (active.data()?.state === 'processing' && Date.now() - Date.parse(active.data()?.serverReceiptTimestamp) < 120000) throw new HttpError(409, 'Verification already running. Please wait.');
      }
      tx.create(attemptRef, { issueId, authorityUid: actor.uid, startedAt: now, authorityLocation: gps, state: 'recording' });
      tx.update(issueRef, {activeRveAttemptId:attemptRef.id});
    });
    return NextResponse.json({ success: true, attemptId: attemptRef.id, captureTimestamp: now });
  } catch (err) { return apiError(err); }
}

export async function POST(req: NextRequest) {
  try {
    const actor = await requireActor(req, ['authority']);
    const received = new Date().toISOString();
    const contentType = req.headers.get('content-type') || '';
    const len = Number(req.headers.get('content-length'));
    if (len > MAX_REQUEST) throw new HttpError(413, 'Resolution request too large. Use private video storage.');
    let meta: Record<string, unknown>;
    let directVideo: File | null = null;
    if (contentType.includes('multipart/form-data')) {
      if (!req.body) throw new HttpError(400, 'Missing video body.');
      const reader = req.body.getReader();
      const chunks: Uint8Array[] = [];
      let total=0;
      try {
        while (true) {
          const {done,value}=await reader.read();
          if(done) break;
          total+=value.byteLength;
          if(total>MAX_REQUEST) {await reader.cancel();throw new HttpError(413,'Resolution request too large.');}
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      let form: FormData;
      try { form=await new Response(Buffer.concat(chunks),{headers:{'Content-Type':contentType}}).formData(); }
      catch {throw new HttpError(400,'Invalid multipart body.');}
      const raw = form.get('metadata');
      if (typeof raw !== 'string' || raw.length > 16384) throw new HttpError(400, 'Invalid metadata.');
      try { meta = JSON.parse(raw); } catch { throw new HttpError(400, 'Invalid metadata JSON.'); }
      const file = form.get('video');
      if (file instanceof File && file.size > 0 && file.size <= 4 * 1024 * 1024 && /^video\/(webm|mp4)(?:;.*)?$/.test(file.type)) directVideo = file;
    } else {
      meta = await readJson(req, 65536);
    }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new HttpError(400, 'Invalid metadata.');
    const issueId = readId(meta.issueId, 'issueId');
    const attemptId = readId(meta.attemptId, 'attemptId');
    const issueRef = actor.db.collection('issues').doc(issueId);
    const attemptRef = actor.db.collection('resolutionAttempts').doc(attemptId);
    // Claim exactly one processing attempt. Concurrent/replayed requests cannot run Gate 3 twice.
    const {issue, attempt} = await actor.db.runTransaction(async tx => {
      await assertActorRole(tx, actor, ['authority']);
      const [issueSnap, attemptSnap] = await Promise.all([tx.get(issueRef), tx.get(attemptRef)]);
      if (!issueSnap.exists) throw new HttpError(404, 'Complaint not found.');
      const issue = issueSnap.data()!;
      assertAssigned(actor, issue);
      checkState(issue);
      const attempt = attemptSnap.data();
      if (!attempt || attempt.authorityUid !== actor.uid || attempt.issueId !== issueId || attempt.state !== 'recording' || issue.activeRveAttemptId !== attemptId) throw new HttpError(409, 'Start a fresh recording before submitting verification.');
      const elapsed = Date.parse(received) - Date.parse(attempt.startedAt);
      if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > ATTEMPT_MAX_AGE) throw new HttpError(409, 'Recording ticket expired. Record again.');
      tx.update(attemptRef, { state: 'processing', serverReceiptTimestamp: received });
      return {issue, attempt};
    });
    const captureTimestamp = attempt.startedAt as string;
    const elapsed = Date.parse(received) - Date.parse(captureTimestamp);
    const gps = location(attempt.authorityLocation);
    const complaintGps = location(issue.location);
    // Insufficient GPS precision cannot be an automatic closure; use invalid effective coordinates to fail Gate 1.
    const eligibleGps = gps.accuracy !== null && gps.accuracy <= 20;
    const authorityLocation = eligibleGps ? gps : {...gps, latitude: null, longitude: null};
    const preview = runGate1Geofence({ authorityLat: authorityLocation.latitude, authorityLon: authorityLocation.longitude, complaintLat: complaintGps.latitude, complaintLon: complaintGps.longitude, authorityAccuracyMeters:authorityLocation.accuracy });
    let videoPath: string | null = null;
    let videoHash: string | null = null;
    let originalHash: string | null = null;
    let frames: string[] = [];
    let duration: number | undefined;
    let extractionError: string | null = null;
    let original: Buffer | null = null;
    let video: Buffer | null = null;
    // Keep authorized bounded evidence even for a rejected geofence so admins can review the actual submission.
    // Client-supplied paths, URLs or keyframes never establish evidence ownership or integrity.
    if (directVideo) {
      try {
        video = Buffer.from(await directVideo.arrayBuffer());
        const webm = video.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]));
        const mp4 = video.subarray(4,8).toString('ascii') === 'ftyp';
        if ((!webm && !mp4) || (webm && !directVideo.type.startsWith('video/webm')) || (mp4 && !directVideo.type.startsWith('video/mp4'))) throw new Error('Invalid video bytes.');
        const mime = webm ? 'video/webm' : 'video/mp4';
        videoPath = `resolutions/${issueId}/resolution_${actor.uid}_${Date.now()}.${webm ? 'webm' : 'mp4'}`;
        await getAdminStorage().file(videoPath).save(video, { resumable: false, metadata: { contentType: mime }, preconditionOpts: { ifGenerationMatch: 0 } });
        videoHash = sha256(video);
      } catch { extractionError = 'Video evidence could not be validated or stored. Manual review required.'; video = null; videoPath = null; videoHash = null; }
    } else { extractionError = 'No bounded server-readable video evidence. Manual review required.'; }
    if (preview.passed && elapsed >= 29_000 && video && videoPath) {
      try {
        const extracted = await extractKeyframesFromVideoBuffer(video, videoPath, 6);
        if (extracted.ok) { frames = extracted.framesBase64; duration = extracted.durationSeconds; }
        else extractionError = extracted.error || 'Unable to decode video.';
      } catch { extractionError = 'Unable to decode video.'; }
      original = await originalEvidence(issueId, issue);
      if (original) originalHash = sha256(original);
    }
    const rveResult = await executeRVE({
      complaintId: issueId, ticketId: issue.ticketId || issueId, category: issue.category || 'Civic Issue',
      title: issue.title || 'Reported Issue', description: issue.description || '',
      originalImageBase64: original?.toString('base64') || null,
      originalDetections: issue.aiAnalysis?.rfdetrDetections || issue.aiAnalysis?.roboflowDetections || [],
      detectedDefectClass: issue.aiAnalysis?.customVisionDetectedClass || issue.category,
      complaintLocation: complaintGps, authorityLocation, videoTimestamp: captureTimestamp,
      serverTimestampIso: received, keyframesBase64: frames, videoDurationSeconds: duration,
      framesDerivedFromVideo: !!videoPath && !!videoHash && elapsed >= 29_000 && !extractionError,
    });
    const verified = rveResult.finalOutcome === 'Verified';
    const newStatus = verified ? 'Resolved' : 'Rejected';
    const ticketId = issue.ticketId || issueId;
    const verification = {...rveResult, final_outcome: rveResult.finalOutcome, isAuthentic: verified, visualResolutionMatch: verified,
      confidenceScore: Math.round((rveResult.gates.gate3_gemini_keyframe.frame_confidence || 0) * 100),
      locationMatchScore: Math.round((rveResult.gates.gate3_gemini_keyframe.location_match_confidence || 0) * 100),
      verificationSummary: rveResult.summary, detectedFixes: verified ? ['All three verification gates passed.'] : [], rejectionReason: verified ? null : rveResult.summary};
    const record = { complaintId: issueId, ticketId, authorityUid: actor.uid, authorityEmail: actor.email, videoStoragePath: videoPath, videoHash, originalHash, attemptId,
      uploadGps: gps, videoTimestamp: captureTimestamp, serverReceiptTimestamp: received, durationSeconds: duration ?? null, extractedKeyframesCount: frames.length,
      keyframeExtractionError: extractionError, rveResult, finalOutcome: rveResult.finalOutcome, createdAt: received };
    const update = {status: newStatus, rveOutcome: rveResult.finalOutcome, resolutionAiAudit: verification, manualReviewQueue: !verified, isDisputed: !verified,
      activeRveAttemptId: null, manualQueueItemId: verified ? null : attemptId, resolutionVideoPath: videoPath, resolutionVideoUrl: null, updatedAt: received, resolvedAt: verified ? received : null, resolvedBy: verified ? actor.email : null,
      statusHistory: [...(Array.isArray(issue.statusHistory) ? issue.statusHistory.slice(-99) : []), {previousStatus: issue.status, newStatus, actorUid: actor.uid, actorEmail: actor.email, actorRole: 'rve', timestamp: received, notes: rveResult.summary}]};
    // All authoritative writes happen in one transaction. Recheck role, ownership, exact state/version and claimed attempt after inference.
    await actor.db.runTransaction(async tx => {
      await assertActorRole(tx, actor, ['authority']);
      const [current, claimed] = await Promise.all([tx.get(issueRef), tx.get(attemptRef)]);
      if (!current.exists || current.data()?.activeRveAttemptId !== attemptId || claimed.data()?.state !== 'processing') throw new HttpError(409, 'Complaint changed during verification. Record again.');
      assertAssigned(actor, current.data()!); checkState(current.data()!);
      // Unrelated community votes/support cannot affect verification; compare only authoritative case/evidence fields.
      const stateKeys = ['status','assignedAuthorityUid','location','imageUrl','imageStoragePath','title','category','description','aiAnalysis','statusHistory'];
      if (stateKeys.some(key => JSON.stringify(current.data()?.[key]) !== JSON.stringify(issue[key]))) throw new HttpError(409,'Complaint evidence changed during verification. Record again.');
      tx.update(issueRef, update);
      tx.update(attemptRef, {state: 'completed', completedAt: received, finalOutcome: rveResult.finalOutcome});
      tx.create(actor.db.collection('resolutionVerifications').doc(attemptId), record);
      tx.create(actor.db.collection('auditLogs').doc(), { timestamp: received,userId: actor.uid,actorId: actor.uid,email: actor.email,role:'authority',actorRole:'authority',complaintId:issueId,ticketId,
        previousState:issue.status,newState:newStatus,action:verified?'RVE_VERIFIED':'RVE_REJECTED',portal:'rve',status:verified?'SUCCESS':'DENIED',details:rveResult.summary });
      if (!verified) tx.create(actor.db.collection('manualVerificationQueue').doc(attemptId), { complaintId:issueId,ticketId,title:issue.title||'',category:issue.category||'',department:issue.department||'Municipal Dept',authorityUid:actor.uid,authorityEmail:actor.email,
        failureGate:rveResult.failureGate,rejectionReason:rveResult.summary,potentiallyTamperedEvidence:rveResult.gates.gate2_timestamp.potentiallyTamperedEvidence,rveResult,videoStoragePath:videoPath,sampleKeyframes:frames.slice(0,1).filter(f=>f.length<=150000).map(f=>`data:image/jpeg;base64,${f}`),keyframeExtractionError:extractionError,reviewStatus:'Pending Review',createdAt:received });
      for (const recipient of [{uid: issue.userId, role:'citizen'}, {uid:actor.uid,role:'authority'}]) {
        if (typeof recipient.uid !== 'string' || !recipient.uid) continue;
        tx.create(actor.db.collection('notifications').doc(), {recipientUid:recipient.uid,recipientRole:recipient.role,complaintId:issueId,ticketId,title: verified ? `Issue ${ticketId} Verified & Resolved` : `Resolution Check Rejected for ${ticketId}`,message:rveResult.summary,type:verified?'RVE_VERIFIED':'RVE_REJECTED',read:false,createdAt:received});
      }
    });
    return NextResponse.json({success:true,verification,rveResult,finalOutcome:rveResult.finalOutcome,statusUpdated:newStatus,distanceMeters:rveResult.gates.gate1_geofence.distanceMeters,extractedKeyframesCount:frames.length,persistedVia:'server'});
  } catch (err) { return apiError(err); }
}
