import { describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { HttpError } from '../lib/server-auth';
import { calculateHaversineMeters, computeHammingSimilarity, computePerceptualHash, computeTfIdfCosineSimilarity, evaluateDuplicates, tokenizeText, parseTimestampMs } from '../lib/duplicates';
import { executeRVE, runGate1Geofence, runGate2Timestamp, extractKeyframesFromVideoBuffer, parseAndValidateGate3Payload } from '../lib/rve';

const NOW = Date.parse('2026-11-18T12:00:00Z');
const LAT = 28.6, LON = 77.2;
const atDistance = (m: number) => LAT + m / 6371000 * 180 / Math.PI;
const base = { latitude: LAT, longitude: LON, description: 'सड़क पर गहरा गड्ढा', nowMs: NOW };
const candidate = { id: 'synthetic', status: 'Submitted', location: { latitude: LAT, longitude: LON }, description: base.description, createdAt: new Date(NOW - 1000).toISOString() };
async function sample(seed: number) {
  const b = Buffer.alloc(64 * 64 * 3);
  for (let i = 0; i < b.length; i++) b[i] = (i * seed + Math.floor(i / 192) * 17) % 256;
  return (await sharp(b, { raw: { width: 64, height: 64, channels: 3 } }).jpeg().toBuffer()).toString('base64');
}
const verdict = JSON.stringify({ defect_visible: false, manual_review_required: false, repair_quality: 'Good', location_match_confidence: .9, frame_confidence: .9, reasoning: 'synthetic mocked comparison' });
const rveInput = { complaintId: 'synthetic', ticketId: 'test', category: 'roads', title: 'report', description: 'synthetic fixture', complaintLocation: { latitude: LAT, longitude: LON }, authorityLocation: { latitude: LAT, longitude: LON }, serverTimestampIso: new Date(NOW).toISOString(), videoTimestamp: new Date(NOW - 30000).toISOString() };

describe('non-model input and evidence checks', () => {
  it('invalid coordinate values fail closed and exact distance is not rounded into radius', () => {
    expect(calculateHaversineMeters(91, 0, 91, 0)).toBe(Infinity);
    expect(calculateHaversineMeters(0, 200, 0, 200)).toBe(Infinity);
    expect(calculateHaversineMeters('0' as unknown as number, 0, 0, 0)).toBe(Infinity);
    expect(calculateHaversineMeters(LAT, LON, atDistance(20.2), LON)).toBeGreaterThan(20);
    expect(runGate1Geofence({ authorityLat: atDistance(20.2), authorityLon: LON, complaintLat: LAT, complaintLon: LON }).passed).toBe(false);
    expect(runGate1Geofence({ authorityLat: atDistance(19), authorityLon: LON, complaintLat: LAT, complaintLon: LON, authorityAccuracyMeters: 3 }).passed).toBe(false);
  });
  it('malformed hashes do not falsely match, Hindi words are preserved', () => {
    expect(computeHammingSimilarity('not-a-hash', 'not-a-hash')).toBe(0);
    expect(computeHammingSimilarity('0123456789abcdef', '0123456789abcdef')).toBe(1);
    expect(tokenizeText('सड़क पर गहरा गड्ढा')).toContain('गड्ढा');
    expect(computeTfIdfCosineSimilarity(base.description, base.description)).toBeCloseTo(1);
  });
  it('does not fetch arbitrary URLs or accept non-image data', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No network permitted'));
    try {
      expect(await computePerceptualHash('http://127.0.0.1/internal')).toBeNull();
      expect(await computePerceptualHash('data:image/jpeg;base64,ZmFrZWltYWdl')).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { fetchSpy.mockRestore(); }
  });
  it('excludes stale, future, missing, resolved and out-of-radius candidates before scoring', async () => {
    expect(parseTimestampMs({ seconds: 0, nanoseconds: 1000 })).toBe(.001);
    const result = await evaluateDuplicates(base, [
      { ...candidate, id: 'year-old', createdAt: new Date(NOW - 365 * 86400000).toISOString() },
      { ...candidate, id: 'future', createdAt: new Date(NOW + 1).toISOString() },
      { ...candidate, id: 'missing', createdAt: null },
      { ...candidate, id: 'resolved', status: 'Resolved' },
      { ...candidate, id: 'outside', location: { latitude: atDistance(20.2), longitude: LON } },
    ]);
    expect(result.duplicateFound).toBe(false);
    expect(result.allMatches).toEqual([]);
    expect((await evaluateDuplicates(base, [candidate])).duplicateFound).toBe(true);
  });
  it('exact timestamp tolerance rejects fractional excess and future timestamps', () => {
    const gate = (ms: number) => runGate2Timestamp({ videoTimestamp: new Date(ms).toISOString(), serverTimestampIso: new Date(NOW).toISOString(), frameCount: 3 });
    expect(gate(NOW - 300000).passed).toBe(true);
    expect(gate(NOW - 300200).passed).toBe(false);
    expect(gate(NOW + 1000).passed).toBe(false);
  });
  it('missing original, repeated frames, caller-supplied frames and short duration always skip model', async () => {
    const frames = await Promise.all([1,2,3,4].map(sample));
    const original = await sample(7);
    const gate3 = vi.fn(async () => verdict);
    const common = { ...rveInput, keyframesBase64: frames, originalImageBase64: original, framesDerivedFromVideo: true, videoDurationSeconds: 30, gate3Caller: gate3 };
    for (const invalid of [
      { ...common, originalImageBase64: null },
      { ...common, keyframesBase64: Array(4).fill(frames[0]) },
      { ...common, framesDerivedFromVideo: false },
      { ...common, videoDurationSeconds: 8 },
      { ...common, keyframesBase64: Array(4).fill('fake') },
    ]) {
      const result = await executeRVE(invalid);
      expect(result.finalOutcome).toBe('Rejected');
      expect(result.gates.gate2_timestamp.passed).toBe(false);
      expect(result.gates.gate3_gemini_keyframe.executed).toBe(false);
    }
    expect(gate3).not.toHaveBeenCalled();
    const result = await executeRVE(common);
    expect(result.finalOutcome).toBe('Verified');
    expect(gate3).toHaveBeenCalledOnce();
  });
  it('invalid media and nonfinite model response fail safely', async () => {
    expect((await extractKeyframesFromVideoBuffer(Buffer.from('file:///some/unsafe/path'))).ok).toBe(false);
    expect(parseAndValidateGate3Payload(verdict.replace('0.9', '1e999')).valid).toBe(false);
  });
});

// Route entrypoint uses mocked auth/storage only. No Firebase/model requests.
const routeMocks = vi.hoisted(() => ({ requireActor: vi.fn(), quota: vi.fn() }));
vi.mock('../lib/server-auth', async importOriginal => ({ ...await importOriginal<typeof import('../lib/server-auth')>(), requireActor: routeMocks.requireActor }));
vi.mock('../lib/server-quota', () => ({ consumeRequestQuota: routeMocks.quota }));

describe('authenticated duplicate endpoint', () => {
  const request = (payload: unknown) => new NextRequest('http://localhost/api/check-duplicates', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  it('denies no-token callers before reading data or consuming quota', async () => {
    const { POST } = await import('../app/api/check-duplicates/route');
    routeMocks.requireActor.mockRejectedValueOnce(new HttpError(401, 'Valid sign-in required.'));
    routeMocks.quota.mockClear();
    const response = await POST(request({ actorUid: 'spoof', actorRole: 'admin', newIssue: base, candidateIssues: [] }));
    expect(response.status).toBe(401);
    expect(routeMocks.requireActor).toHaveBeenLastCalledWith(expect.any(NextRequest), ['citizen']);
    expect(routeMocks.quota).not.toHaveBeenCalled();
  });
  it('uses stored candidates, not forged config or candidate list, and withholds their private evidence', async () => {
    const { POST } = await import('../app/api/check-duplicates/route');
    const photo = await sample(2);
    const hash = await computePerceptualHash(photo);
    const stored = { ...candidate, userId: 'differentCitizen', createdAt: new Date(Date.now()-1000).toISOString(), imageHash: hash, imageUrl: 'https://private.invalid/token', description: 'सड़क पर गहरा गड्ढा' };
    const query = { where: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), get: vi.fn(async () => ({ size: 2, docs: [{ id: 'real', data: () => stored }, { id: 'archived', data: () => ({ ...stored, archivedAt: Date.now() }) }] })) };
    routeMocks.requireActor.mockResolvedValueOnce({ uid: 'requestingCitizen', role: 'citizen', db: { collection: vi.fn().mockReturnValue(query) } });
    routeMocks.quota.mockResolvedValue(undefined);
    const response = await POST(request({ newIssue: { ...base, imageBase64: photo, imageHash: 'notvalid' }, candidateIssues: [], config: { threshold: 0.999999 } }));
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.duplicateFound).toBe(true);
    expect(data.newImageHash).toBe(hash);
    expect(data.topMatch.candidateId).toBe('real');
    expect(data.topMatch.description).toBe('');
    expect(data.topMatch.imageUrl).toContain('Private%20evidence');
    expect(data.allMatches.map((m: {candidateId: string}) => m.candidateId)).toEqual(['real']);
    expect(JSON.stringify(data)).not.toContain('private.invalid');
    expect(query.limit).toHaveBeenCalledWith(201);
    expect(query.select.mock.calls.flat()).not.toContain('imageUrl');
  });
  it('fails closed if bounded query cannot cover the entire candidate area', async () => {
    const { POST } = await import('../app/api/check-duplicates/route');
    const q = { where: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), get: vi.fn(async () => ({ size: 201, docs: [] })) };
    routeMocks.requireActor.mockResolvedValueOnce({ uid: 'citizen', role: 'citizen', db: { collection: vi.fn().mockReturnValue(q) } });
    routeMocks.quota.mockResolvedValue(undefined);
    const response = await POST(request({ newIssue: { ...base, imageBase64: await sample(1) } }));
    expect(response.status).toBe(503);
    expect((await response.json()).success).toBe(false);
  });
});

function ffmpegAvailable() {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); return true; }
  catch { return false; }
}

it.skipIf(!ffmpegAvailable())('decodes real synthetic 30-second video and rejects a short recording', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rve-test-'));
  try {
    const record = async (seconds: number) => {
      const output = path.join(dir, `${seconds}.webm`);
      execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=5', '-t', String(seconds), '-c:v', 'libvpx-vp9', '-threads', '2', '-y', output], { timeout: 15000 });
      return readFile(output);
    };
    const valid = await extractKeyframesFromVideoBuffer(await record(30));
    expect(valid.ok).toBe(true);
    expect(valid.durationSeconds).toBeCloseTo(30);
    expect(valid.framesBase64.length).toBeGreaterThanOrEqual(3);
    const short = await extractKeyframesFromVideoBuffer(await record(5));
    expect(short.ok).toBe(false);
    expect(short.framesBase64).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 45000);
