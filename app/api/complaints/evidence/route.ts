import { NextResponse } from 'next/server';
import { apiError, HttpError, readId, requireActor } from '@/lib/server-auth';
import { getAdminStorage } from '@/lib/firebase-admin';
import { decodeImageBytes } from '@/lib/duplicates';
import { consumeRequestQuota } from '@/lib/server-quota';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const actor = await requireActor(req);
    const params = new URL(req.url).searchParams;
    const issueId = readId(params.get('issueId'), 'issueId');
    const kind = params.get('kind');
    if (kind !== 'image' && kind !== 'video') throw new HttpError(400, 'Invalid evidence kind.');
    const item = await actor.db.collection('issues').doc(issueId).get();
    const report = item.data();
    if (!report || !(actor.role === 'admin' || (actor.role === 'citizen' && report.userId === actor.uid)
      || (actor.role === 'authority' && report.assignedAuthorityUid === actor.uid))) {
      throw new HttpError(404, 'Evidence unavailable.');
    }
    await consumeRequestQuota(actor, 'evidence-read', 60, 60_000);
    let bytes: Buffer;
    let mediaType: string;
    if (kind === 'image' && typeof report.imageUrl === 'string' && report.imageUrl.startsWith('data:image/')) {
      const decoded = decodeImageBytes(report.imageUrl);
      if (!decoded) throw new HttpError(404, 'Evidence unavailable.');
      bytes = decoded;
      mediaType = bytes[0] === 255 ? 'image/jpeg' : bytes[0] === 137 ? 'image/png' : 'image/webp';
    } else {
      const path: unknown = kind === 'image' ? report.imageStoragePath : report.resolutionVideoPath;
      if (typeof path !== 'string' || path.includes('..')) throw new HttpError(404, 'Evidence unavailable.');
      const imagePrefix = 'complaints/' + report.userId + '/' + issueId + '/';
      const videoPrefix = 'resolutions/' + issueId + '/';
      // Legacy ticket-based paths cannot be reliably owner-bound and must be migrated.
      if (kind === 'image' && !(path.startsWith(imagePrefix) && /^evidence_[\w-]+\.(jpg|jpeg|png|webp)$/.test(path.slice(imagePrefix.length))))
        throw new HttpError(404, 'Legacy evidence requires migration.');
      if (kind === 'video' && !(path.startsWith(videoPrefix) && /^resolution_[\w-]+_[\w-]+\.(webm|mp4)$/.test(path.slice(videoPrefix.length))))
        throw new HttpError(404, 'Evidence unavailable.');
      const [meta] = await getAdminStorage().file(path).getMetadata();
      const size = Number(meta.size);
      const max = kind === 'image' ? 2 * 1024 * 1024 : 12 * 1024 * 1024;
      if (!Number.isSafeInteger(size) || size < 1 || size > max || !meta.generation) throw new HttpError(404, 'Evidence unavailable.');
      const [downloaded] = await getAdminStorage().file(path, { generation: meta.generation }).download();
      if (downloaded.length !== size) throw new HttpError(404, 'Evidence unavailable.');
      bytes = downloaded;
      if (kind === 'image') {
        if (!decodeImageBytes(bytes)) throw new HttpError(404, 'Evidence unavailable.');
        mediaType = bytes[0] === 255 ? 'image/jpeg' : bytes[0] === 137 ? 'image/png' : 'image/webp';
      } else {
        const isWebm = bytes.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]));
        const isMp4 = bytes.toString('ascii',4,8) === 'ftyp';
        if (!isWebm && !isMp4) throw new HttpError(404, 'Evidence unavailable.');
        mediaType = isWebm ? 'video/webm' : 'video/mp4';
      }
    }
    return new NextResponse(new Uint8Array(bytes), {
      headers: { 'Content-Type': mediaType, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  } catch (err) { return apiError(err); }
}
