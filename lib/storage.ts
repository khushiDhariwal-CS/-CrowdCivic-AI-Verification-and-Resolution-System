import { authHeaders } from './client-auth';

// No client-created Firebase download URLs or writes. Storage cannot check roles
// in the named Firestore database; the trusted server authorizes each request.
const PRIVATE_IMAGE = 'data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%20width=%22320%22%20height=%22180%22%3E%3Crect%20width=%22320%22%20height=%22180%22%20fill=%22%23e2e8f0%22/%3E%3Ctext%20x=%22160%22%20y=%2290%22%20text-anchor=%22middle%22%20fill=%22%23475569%22%20font-size=%2214%22%3EPrivate%20evidence%3C/text%3E%3C/svg%3E';

export async function getEvidenceUrl(issueId: string, kind: 'image' | 'video'): Promise<string> {
  const response = await fetch('/api/complaints/evidence?' + new URLSearchParams({ issueId, kind }), {
    cache: 'no-store', headers: await authHeaders(),
  });
  if (!response.ok) throw new Error('Authorized evidence unavailable.');
  const blob = await response.blob();
  if (kind === 'video') return URL.createObjectURL(blob);
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Evidence preview unavailable.'));
    reader.readAsDataURL(blob);
  });
}

export async function hydrateIssueEvidence<T extends { id: string; imageUrl?: string | null; imageStoragePath?: string }>(issue: T): Promise<T> {
  const clean = { ...issue } as T & { resolutionProofUrl?: string; resolutionVideoUrl?: string };
  if (clean.resolutionProofUrl && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(clean.resolutionProofUrl)) delete clean.resolutionProofUrl;
  delete clean.resolutionVideoUrl;
  issue = clean;
  if (typeof issue.imageUrl === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(issue.imageUrl)) return issue;
  // Never expose old public URLs. Legacy records must be migrated to an owner-bound path.
  const imageUrl = issue.imageStoragePath ? await getEvidenceUrl(issue.id, 'image').catch(() => PRIVATE_IMAGE) : PRIVATE_IMAGE;
  return { ...issue, imageUrl };
}

// Deprecated compatibility wrappers. Tests/assertions can verify explicit rejection;
// callers must use authenticated server upload/report routes instead.
export async function uploadComplaintImageToStorage(_input: { complaintId: string; imageDataUrl: string }): Promise<{ ok: false; error: string }> {
  return { ok: false, error: 'Direct client uploads are disabled; use the authenticated report API.' };
}
export async function uploadResolutionVideoToStorage(_input: { complaintId: string; videoBlob: Blob; authorityUid: string }): Promise<{ ok: false; error: string }> {
  return { ok: false, error: 'Direct client uploads are disabled; use the authenticated resolution API.' };
}
