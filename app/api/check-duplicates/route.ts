import { NextRequest, NextResponse } from 'next/server';
import { calculateHaversineMeters, computePerceptualHash, evaluateDuplicates, getDuplicateConfig, isValidCoordinate, isValidImageHash, parseTimestampMs, type DuplicateCandidateInput } from '@/lib/duplicates';
import { apiError, HttpError, readJson, readText, requireActor } from '@/lib/server-auth';
import { consumeRequestQuota } from '@/lib/server-quota';

export const dynamic = 'force-dynamic';
const MAX_CANDIDATES = 200;
// Match the public community preview policy: complaint evidence/photos are private.
const PRIVATE_EVIDENCE = 'data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%20width=%22320%22%20height=%22180%22%3E%3Crect%20width=%22320%22%20height=%22180%22%20fill=%22%23e2e8f0%22/%3E%3Ctext%20x=%22160%22%20y=%2290%22%20text-anchor=%22middle%22%20fill=%22%23475569%22%20font-size=%2214%22%3EPrivate%20evidence%3C/text%3E%3C/svg%3E';

/** The server owns candidate selection, scoring config and the newly calculated image hash. */
export async function POST(req: NextRequest) {
  try {
    const actor = await requireActor(req, ['citizen']);
    const { newIssue } = await readJson(req, 6 * 1024 * 1024);
    if (!newIssue || typeof newIssue !== 'object' || Array.isArray(newIssue)) throw new HttpError(400, 'New issue is required.');
    const issue = newIssue as Record<string, unknown>;
    if (!isValidCoordinate(issue.latitude, 90) || !isValidCoordinate(issue.longitude, 180)) throw new HttpError(400, 'Valid GPS coordinates are required.');
    const description = readText(issue.description, 'description', 4000, true);
    const title = readText(issue.title, 'title', 300);
    const category = readText(issue.category, 'category', 200);
    const issueType = readText(issue.issueType, 'issueType', 200);
    const image = readText(issue.imageBase64, 'imageBase64', 6 * 1024 * 1024, true);
    await consumeRequestQuota(actor, 'duplicates', 15, 60000);
    const imageHash = await computePerceptualHash(image);
    if (!imageHash) throw new HttpError(400, 'A valid bounded JPEG, PNG or WebP complaint image is required.');
    // A latitude range is a conservative prefilter; exact Haversine scoring occurs below.
    // Never silently truncate dense areas, as that would claim no duplicate on a partial search.
    const cfg = getDuplicateConfig();
    const radiusDegrees = cfg.radiusMeters / 6371000 * 180 / Math.PI;
    const snapshot = await actor.db.collection('issues')
      .where('location.latitude', '>=', Math.max(-90, issue.latitude - radiusDegrees))
      .where('location.latitude', '<=', Math.min(90, issue.latitude + radiusDegrees))
      .select('userId', 'ticketId', 'title', 'issueType', 'category', 'description', 'status', 'isDuplicate', 'archivedAt', 'imageHash', 'location.latitude', 'location.longitude', 'createdAt', 'supportersCount')
      .limit(MAX_CANDIDATES + 1).get();
    if (snapshot.size > MAX_CANDIDATES) throw new HttpError(503, 'Too many nearby records for a complete duplicate check. Please retry later.');
    const str = (value: unknown, max: number) => typeof value === 'string' ? value.slice(0, max) : '';
    const now = Date.now();
    const candidates: DuplicateCandidateInput[] = [];
    const owned = new Set<string>();
    for (const doc of snapshot.docs) {
      const d = doc.data();
      if (d.archivedAt) continue;
      if (d.userId === actor.uid) owned.add(doc.id);
      const createdAt = parseTimestampMs(d.createdAt);
      if (createdAt === null || createdAt > now || now - createdAt > cfg.recencyHours * 3600000) continue;
      const latitude = d.location?.latitude;
      const longitude = d.location?.longitude;
      if (calculateHaversineMeters(issue.latitude, issue.longitude, latitude, longitude) > cfg.radiusMeters) continue;
      const count = Number.isSafeInteger(d.supportersCount) && d.supportersCount > 0 ? d.supportersCount : 1;
      // Project only fields needed for the citizen duplicate preview, never account/private audit details.
      candidates.push({ id: doc.id, ticketId: str(d.ticketId, 100), title: str(d.title, 300),
        issueType: str(d.issueType, 200), category: str(d.category, 200), description: str(d.description, 4000),
        status: str(d.status, 100), isDuplicate: d.isDuplicate === true,
        imageHash: isValidImageHash(d.imageHash) ? d.imageHash : undefined,
        location: { latitude, longitude }, createdAt, supportersCount: count });
    }
    const result = await evaluateDuplicates({ latitude: issue.latitude, longitude: issue.longitude,
      description, title, category, issueType, imageHash, nowMs: now }, candidates);
    // Do not expose another citizen's free text, original evidence, or storage URL.
    const preview = (m: NonNullable<typeof result.topMatch>) => ({ ...m, description: owned.has(m.candidateId) ? m.description : '', imageUrl: PRIVATE_EVIDENCE });
    const allMatches = result.allMatches.map(preview);
    return NextResponse.json({ success: true, duplicateFound: result.duplicateFound,
      threshold: result.threshold, newImageHash: result.newImageHash, topMatch: result.topMatch ? preview(result.topMatch) : null,
      allMatches, matches: allMatches }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) { return apiError(error); }
}
