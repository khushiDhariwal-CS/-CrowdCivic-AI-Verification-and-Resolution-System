import { GoogleGenAI, Type } from '@google/genai';
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createHash } from 'crypto';
import sharp from 'sharp';
import { calculateHaversineMeters, decodeImageBytes } from '../duplicates';
import {
  RepairQuality,
  RFDETRDetection,
  RVEGate1Result,
  RVEGate2Result,
  RVEGate3GeminiPayload,
  RVEGate3Result,
  RVEResult,
} from '../types/civic';

const execFileAsync = promisify(execFile);

function boundedPositive(value: unknown, fallback: number, max: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= max ? n : fallback;
}
export const DEFAULT_RVE_GEOFENCE_MAX_METERS = boundedPositive(process.env.RVE_GEOFENCE_MAX_METERS, 20, 20);
export const DEFAULT_RVE_TIMESTAMP_TOLERANCE_SECONDS = boundedPositive(process.env.RVE_TIMESTAMP_TOLERANCE_SECONDS, 300, 300);
const MIN_REQUIRED_KEYFRAMES = 3;
const VALID_REPAIR_QUALITIES: RepairQuality[] = ['Excellent', 'Good', 'Partial', 'Poor'];

/**
 * Extracts representative keyframes from an uploaded 30-second video buffer using /usr/bin/ffmpeg.
 */
export const MAX_RVE_VIDEO_BYTES = 12 * 1024 * 1024;
export function validRveDuration(value: unknown): value is number {
  // Browser encoders/timers may differ slightly from 30s; anything substantially
  // shorter or longer is sent to human review, not treated as a successful capture.
  return typeof value === 'number' && Number.isFinite(value) && value >= 29 && value <= 35;
}

export async function extractKeyframesFromVideoBuffer(
  videoBuffer: Buffer,
  _filename = 'resolution.webm',
  targetCount = 6
): Promise<{ ok: boolean; framesBase64: string[]; durationSeconds?: number; error?: string }> {
  if (!Buffer.isBuffer(videoBuffer) || videoBuffer.length < 12 || videoBuffer.length > MAX_RVE_VIDEO_BYTES) {
    return { ok: false, framesBase64: [], error: 'Resolution video is empty or exceeds the verification size limit.' };
  }
  // Recognize expected video container signatures before invoking the decoder;
  // do not let a submitted filename choose arbitrary formats/protocols.
  const webm = videoBuffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  const mp4 = videoBuffer.toString('ascii', 4, 8) === 'ftyp';
  if (!webm && !mp4) return { ok: false, framesBase64: [], error: 'Unsupported resolution video container.' };
  const format = webm ? 'matroska' : 'mov';
  const target = Math.min(6, Math.max(3, Number.isFinite(targetCount) ? Math.floor(targetCount) : 6));
  let tmpDir: string | undefined;
  try {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rve-frames-'));
    const inputPath = path.join(tmpDir, webm ? 'input.webm' : 'input.mp4');
    const outPattern = path.join(tmpDir, 'frame-%02d.jpg');
    await fs.writeFile(inputPath, videoBuffer, { mode: 0o600 });
    const { stdout: probe } = await execFileAsync('ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file', '-f', format,
      '-select_streams', 'v:0', '-show_entries', 'stream=width,height:packet=pts_time,duration_time',
      '-show_packets', '-of', 'json', inputPath,
    ], { timeout: 8000, maxBuffer: 4 * 1024 * 1024 });
    const parsed = JSON.parse(probe);
    const stream = parsed.streams?.[0];
    if (!(stream?.width > 0 && stream?.height > 0 && stream.width * stream.height <= 8_294_400)) {
      return { ok: false, framesBase64: [], error: 'Video dimensions are missing or excessive.' };
    }
    // Browser-generated WebM files may omit container duration. Use actual video
    // packet timestamps instead, not client metadata or a claimed duration.
    let first = Infinity;
    let last = -Infinity;
    for (const packet of parsed.packets || []) {
      const pts = Number(packet.pts_time);
      const duration = Number(packet.duration_time);
      if (!Number.isFinite(pts)) continue;
      first = Math.min(first, pts);
      last = Math.max(last, pts + (Number.isFinite(duration) && duration > 0 ? duration : 0));
    }
    const durationSeconds = last - first;
    if (!validRveDuration(durationSeconds)) return { ok: false, framesBase64: [], error: 'Video must contain approximately 30 seconds of recorded evidence.' };
    // No fallback that accepts a shorter recording or caller-supplied keyframes.
    await execFileAsync('ffmpeg', [
      '-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file', '-f', format,
      '-threads', '2', '-i', inputPath, '-map', '0:v:0', '-vf', 'fps=0.2,scale=512:-1',
      '-vframes', String(target), '-q:v', '5', outPattern,
    ], { timeout: 15000, maxBuffer: 1024 * 1024 });
    const files = (await fs.readdir(tmpDir)).filter(f => /^frame-\d+\.jpg$/.test(f)).sort();
    const framesBase64 = await Promise.all(files.map(async f => (await fs.readFile(path.join(tmpDir!, f))).toString('base64')));
    if (framesBase64.length < MIN_REQUIRED_KEYFRAMES) return { ok: false, framesBase64: [], durationSeconds, error: 'Insufficient decoded video keyframes.' };
    return { ok: true, framesBase64, durationSeconds };
  } catch {
    return { ok: false, framesBase64: [], error: 'Server could not safely decode the uploaded video; manual review is required.' };
  } finally {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Validate actual decoded pixels rather than trusting MIME, base64 strings, or repeat counts. */
async function canonicalImage(input?: string | null): Promise<{ jpeg: string; fingerprint: string } | null> {
  const bytes = input ? decodeImageBytes(input) : null;
  if (!bytes) return null;
  try {
    const image = sharp(bytes, { limitInputPixels: 12_000_000, failOn: 'error' }).rotate().removeAlpha().resize(800, 800, { fit: 'inside', withoutEnlargement: true });
    const jpeg = await image.clone().jpeg({ quality: 85 }).toBuffer();
    const pixels = await image.resize(64, 64, { fit: 'fill' }).raw().toBuffer();
    return { jpeg: jpeg.toString('base64'), fingerprint: createHash('sha256').update(pixels).digest('hex') };
  } catch { return null; }
}

/**
 * GATE 1: GPS Geofencing (Strict <= 20 metres threshold)
 */
export function runGate1Geofence(params: {
  authorityLat?: number | null;
  authorityLon?: number | null;
  complaintLat?: number | null;
  complaintLon?: number | null;
  maxMeters?: number;
  authorityAccuracyMeters?: number | null;
}): RVEGate1Result {
  const thresholdMeters = boundedPositive(params.maxMeters, DEFAULT_RVE_GEOFENCE_MAX_METERS, 20);
  const distanceMeters = calculateHaversineMeters(
    params.authorityLat,
    params.authorityLon,
    params.complaintLat,
    params.complaintLon
  );

  if (!Number.isFinite(distanceMeters)) {
    return {
      gateNumber: 1,
      name: 'GPS Geofencing',
      passed: false,
      distanceMeters: -1,
      thresholdMeters,
      reason: 'Missing valid GPS coordinates on authority submission or complaint record.',
    };
  }

  const accuracy = params.authorityAccuracyMeters;
  const validAccuracy = accuracy === undefined || accuracy === null || (Number.isFinite(accuracy) && accuracy >= 0 && distanceMeters + accuracy <= thresholdMeters);
  const passed = distanceMeters <= thresholdMeters && validAccuracy;
  return {
    gateNumber: 1,
    name: 'GPS Geofencing',
    passed,
    distanceMeters,
    thresholdMeters,
    reason: passed
      ? `PASS: Authority GPS is ${distanceMeters.toFixed(2)}m from complaint site (within ${thresholdMeters}m geofence).`
      : `FAIL: Authority GPS distance ${distanceMeters.toFixed(2)}m or reported uncertainty exceeds the strict ${thresholdMeters}m geofence limit.`,
  };
}

/**
 * GATE 2: Timestamp & Liveness Validation
 */
export function runGate2Timestamp(params: {
  videoTimestamp?: string | null;
  serverTimestampIso: string;
  frameCount: number;
  toleranceSeconds?: number;
}): RVEGate2Result {
  const toleranceSeconds = boundedPositive(params.toleranceSeconds, DEFAULT_RVE_TIMESTAMP_TOLERANCE_SECONDS, 300);

  if (!params.videoTimestamp || typeof params.videoTimestamp !== 'string') {
    return {
      gateNumber: 2,
      name: 'Timestamp & Liveness Validation',
      passed: false,
      executed: true,
      clientTimestamp: null,
      serverTimestamp: params.serverTimestampIso,
      driftSeconds: null,
      toleranceSeconds,
      potentiallyTamperedEvidence: true,
      frameCount: params.frameCount,
      reason: 'FAIL: Missing video capture timestamp metadata — flagged as potentially tampered evidence.',
    };
  }

  const clientMs = new Date(params.videoTimestamp).getTime();
  const serverMs = new Date(params.serverTimestampIso).getTime();

  if (Number.isNaN(clientMs) || Number.isNaN(serverMs)) {
    return {
      gateNumber: 2,
      name: 'Timestamp & Liveness Validation',
      passed: false,
      executed: true,
      clientTimestamp: params.videoTimestamp,
      serverTimestamp: params.serverTimestampIso,
      driftSeconds: null,
      toleranceSeconds,
      potentiallyTamperedEvidence: true,
      frameCount: params.frameCount,
      reason: 'FAIL: Malformed video timestamp metadata — flagged as potentially tampered evidence.',
    };
  }

  const driftSeconds = Math.abs(serverMs - clientMs) / 1000;
  const withinTolerance = clientMs <= serverMs && driftSeconds <= toleranceSeconds;
  const hasKeyframes = params.frameCount >= MIN_REQUIRED_KEYFRAMES;

  if (!withinTolerance) {
    return {
      gateNumber: 2,
      name: 'Timestamp & Liveness Validation',
      passed: false,
      executed: true,
      clientTimestamp: params.videoTimestamp,
      serverTimestamp: params.serverTimestampIso,
      driftSeconds,
      toleranceSeconds,
      potentiallyTamperedEvidence: true,
      frameCount: params.frameCount,
      reason: `FAIL: Timestamp drift ${driftSeconds}s exceeds ${toleranceSeconds}s tolerance — flagged as potentially tampered or replay evidence.`,
    };
  }

  if (!hasKeyframes) {
    return {
      gateNumber: 2,
      name: 'Timestamp & Liveness Validation',
      passed: false,
      executed: true,
      clientTimestamp: params.videoTimestamp,
      serverTimestamp: params.serverTimestampIso,
      driftSeconds,
      toleranceSeconds,
      potentiallyTamperedEvidence: false,
      frameCount: params.frameCount,
      reason: `FAIL: Insufficient keyframes (${params.frameCount}); minimum ${MIN_REQUIRED_KEYFRAMES} keyframes required from 30s live video.`,
    };
  }

  return {
    gateNumber: 2,
    name: 'Timestamp & Liveness Validation',
    passed: true,
    executed: true,
    clientTimestamp: params.videoTimestamp,
    serverTimestamp: params.serverTimestampIso,
    driftSeconds,
    toleranceSeconds,
    potentiallyTamperedEvidence: false,
    frameCount: params.frameCount,
    reason: `PASS: Timestamp drift ${driftSeconds}s is within ${toleranceSeconds}s tolerance with ${params.frameCount} live keyframes.`,
  };
}

/**
 * Strict runtime validator for Gate 3 Gemini 2.5 Flash JSON response
 */
export function parseAndValidateGate3Payload(rawText: string): {
  valid: boolean;
  payload?: RVEGate3GeminiPayload;
  error?: string;
} {
  try {
    const parsed = JSON.parse(rawText);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof parsed.defect_visible !== 'boolean' ||
      typeof parsed.manual_review_required !== 'boolean' ||
      typeof parsed.reasoning !== 'string' ||
      typeof parsed.location_match_confidence !== 'number' ||
      typeof parsed.frame_confidence !== 'number' ||
      !VALID_REPAIR_QUALITIES.includes(parsed.repair_quality)
    ) {
      return { valid: false, error: 'Gemini JSON response failed strict RVE schema field validation.' };
    }

    if (
      !Number.isFinite(parsed.location_match_confidence) || !Number.isFinite(parsed.frame_confidence) ||
      parsed.location_match_confidence < 0 ||
      parsed.location_match_confidence > 1 ||
      parsed.frame_confidence < 0 ||
      parsed.frame_confidence > 1
    ) {
      return { valid: false, error: 'Gemini confidence scores out of strict [0, 1] bounds.' };
    }

    if (!parsed.reasoning.trim()) {
      return { valid: false, error: 'Gemini reasoning cannot be empty.' };
    }

    return {
      valid: true,
      payload: {
        defect_visible: parsed.defect_visible,
        location_match_confidence: parsed.location_match_confidence,
        repair_quality: parsed.repair_quality,
        frame_confidence: parsed.frame_confidence,
        reasoning: parsed.reasoning.trim(),
        manual_review_required: parsed.manual_review_required,
      },
    };
  } catch (err: any) {
    return { valid: false, error: `Malformed JSON from Gemini: ${err?.message || String(err)}` };
  }
}

export function evaluateGate3Decision(payload: RVEGate3GeminiPayload): RVEGate3Result {
  const passed =
    payload.defect_visible === false &&
    payload.manual_review_required === false &&
    payload.location_match_confidence >= 0.65 &&
    payload.frame_confidence >= 0.6 &&
    (payload.repair_quality === 'Excellent' || payload.repair_quality === 'Good');

  let reason = '';
  if (passed) {
    reason = `PASS: Repair quality '${payload.repair_quality}', defect resolved, location match ${Math.round(
      payload.location_match_confidence * 100
    )}%. ${payload.reasoning}`;
  } else if (payload.manual_review_required) {
    reason = `FAIL: Gemini flagged submission for manual review (unclear/ambiguous or insufficient evidence). ${payload.reasoning}`;
  } else if (payload.defect_visible) {
    reason = `FAIL: Original civic defect is still visible (Repair quality: ${payload.repair_quality}). ${payload.reasoning}`;
  } else {
    reason = `FAIL: Location match (${Math.round(
      payload.location_match_confidence * 100
    )}%), frame confidence (${Math.round(payload.frame_confidence * 100)}%), or repair quality (${
      payload.repair_quality
    }) did not satisfy verification criteria.`;
  }

  return {
    gateNumber: 3,
    name: 'Gemini 2.5 Flash Keyframe Analysis',
    passed,
    executed: true,
    defect_visible: payload.defect_visible,
    location_match_confidence: payload.location_match_confidence,
    repair_quality: payload.repair_quality,
    frame_confidence: payload.frame_confidence,
    manual_review_required: payload.manual_review_required,
    reasoning: payload.reasoning,
    reason,
  };
}

export type Gate3ModelCaller = (params: {
  prompt: string;
  originalImageBase64?: string | null;
  keyframesBase64: string[];
}) => Promise<string>;

export async function defaultGeminiGate3Caller(params: {
  prompt: string;
  originalImageBase64?: string | null;
  keyframesBase64: string[];
}): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { timeout: 25000, headers: { 'User-Agent': 'aistudio-build' } },
  });

  const mediaParts: any[] = [];
  if (params.originalImageBase64) {
    const cleanOrig = params.originalImageBase64.replace(/^data:image\/\w+;base64,/, '').trim();
    if (cleanOrig) {
      mediaParts.push({ inlineData: { data: cleanOrig, mimeType: 'image/jpeg' } });
    }
  }
  // Evenly sample up to 4 representative frames across the recording to keep Gemini latency fast
  const totalFrames = params.keyframesBase64.length;
  const sampledFrames: string[] = [];
  if (totalFrames <= 4) {
    sampledFrames.push(...params.keyframesBase64);
  } else {
    const indices = [
      0,
      Math.floor((totalFrames - 1) / 3),
      Math.floor(((totalFrames - 1) * 2) / 3),
      totalFrames - 1,
    ];
    for (const idx of indices) {
      sampledFrames.push(params.keyframesBase64[idx]);
    }
  }

  for (const frame of sampledFrames) {
    const cleanFrame = frame.replace(/^data:image\/\w+;base64,/, '').trim();
    if (cleanFrame) {
      mediaParts.push({ inlineData: { data: cleanFrame, mimeType: 'image/jpeg' } });
    }
  }

  const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: { parts: [...mediaParts, { text: params.prompt }] },
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            defect_visible: { type: Type.BOOLEAN },
            location_match_confidence: { type: Type.NUMBER },
            repair_quality: {
              type: Type.STRING,
              enum: ['Excellent', 'Good', 'Partial', 'Poor'],
            },
            frame_confidence: { type: Type.NUMBER },
            reasoning: { type: Type.STRING },
            manual_review_required: { type: Type.BOOLEAN },
          },
          required: [
            'defect_visible',
            'location_match_confidence',
            'repair_quality',
            'frame_confidence',
            'reasoning',
            'manual_review_required',
          ],
        },
      },
    });

  if (!response?.text) {
    throw new Error('Gemini 2.5 Flash returned an empty response.');
  }
  return response.text;
}

export interface ExecuteRVEInput {
  complaintId: string;
  ticketId: string;
  category: string;
  title: string;
  description: string;
  originalImageBase64?: string | null;
  originalDetections?: RFDETRDetection[];
  detectedDefectClass?: string;
  complaintLocation: { latitude?: number | null; longitude?: number | null; address?: string };
  authorityLocation: { latitude?: number | null; longitude?: number | null; address?: string; accuracy?: number | null };
  videoTimestamp?: string | null;
  serverTimestampIso?: string;
  keyframesBase64: string[];
  /** Set ONLY from the server decoder, never from client metadata. */
  framesDerivedFromVideo?: boolean;
  videoDurationSeconds?: number;
  geofenceMaxMeters?: number;
  timestampToleranceSeconds?: number;
  gate3Caller?: Gate3ModelCaller;
}

/**
 * Strictly executes the THREE SEQUENTIAL BINARY CHECKS of the Resolution Verification Engine (RVE).
 * - Short-circuits immediately if Gate 1 fails (does NOT execute Gate 2 or Gate 3).
 * - Short-circuits immediately if Gate 2 fails (does NOT execute Gate 3).
 * - Zero weighted scoring: ALL 3 PASS = Verified; ANY FAIL = Rejected -> Manual Review Queue.
 */
export async function executeRVE(input: ExecuteRVEInput): Promise<RVEResult> {
  const serverTimestampIso = input.serverTimestampIso || new Date().toISOString();

  const skippedGate2: RVEGate2Result = {
    gateNumber: 2,
    name: 'Timestamp & Liveness Validation',
    passed: false,
    executed: false,
    clientTimestamp: input.videoTimestamp || null,
    serverTimestamp: serverTimestampIso,
    driftSeconds: null,
    toleranceSeconds: input.timestampToleranceSeconds ?? DEFAULT_RVE_TIMESTAMP_TOLERANCE_SECONDS,
    potentiallyTamperedEvidence: false,
    frameCount: input.keyframesBase64.length,
    reason: 'Not executed: RVE halted at Gate 1 (GPS Geofencing failed).',
  };

  const skippedGate3: RVEGate3Result = {
    gateNumber: 3,
    name: 'Gemini 2.5 Flash Keyframe Analysis',
    passed: false,
    executed: false,
    defect_visible: null,
    location_match_confidence: null,
    repair_quality: null,
    frame_confidence: null,
    manual_review_required: true,
    reasoning: 'Not executed: RVE halted at an earlier sequential verification gate.',
    reason: 'Not executed: RVE halted before Gate 3.',
  };

  // CHECK 1: GPS GEOFENCING
  const gate1 = runGate1Geofence({
    authorityLat: input.authorityLocation.latitude,
    authorityLon: input.authorityLocation.longitude,
    complaintLat: input.complaintLocation.latitude,
    complaintLon: input.complaintLocation.longitude,
    maxMeters: input.geofenceMaxMeters,
    authorityAccuracyMeters: input.authorityLocation.accuracy,
  });

  if (!gate1.passed) {
    return {
      finalOutcome: 'Rejected',
      allGatesPassed: false,
      failureGate: 'Gate 1: GPS Geofencing',
      summary: `RVE Rejected at Gate 1 (GPS Geofencing): ${gate1.reason}`,
      gates: {
        gate1_geofence: gate1,
        gate2_timestamp: skippedGate2,
        gate3_gemini_keyframe: skippedGate3,
      },
      extractedKeyframesCount: input.keyframesBase64.length,
      verificationTimestamp: serverTimestampIso,
    };
  }

  // CHECK 2: TIMESTAMP VALIDATION
  const gate2 = runGate2Timestamp({
    videoTimestamp: input.videoTimestamp,
    serverTimestampIso,
    frameCount: input.keyframesBase64.length,
    toleranceSeconds: input.timestampToleranceSeconds,
  });

  let verifiedOriginal: Awaited<ReturnType<typeof canonicalImage>> = null;
  const verifiedFrames: string[] = [];
  if (gate2.passed) {
    if (input.framesDerivedFromVideo === true && validRveDuration(input.videoDurationSeconds) && input.keyframesBase64.length <= 6) {
      verifiedOriginal = await canonicalImage(input.originalImageBase64);
      const fingerprints = new Set<string>();
      for (const frame of input.keyframesBase64) {
        const validated = await canonicalImage(frame);
        if (validated && validated.fingerprint !== verifiedOriginal?.fingerprint && !fingerprints.has(validated.fingerprint)) {
          fingerprints.add(validated.fingerprint);
          verifiedFrames.push(validated.jpeg);
        }
      }
    }
    if (!verifiedOriginal || verifiedFrames.length < MIN_REQUIRED_KEYFRAMES) {
      gate2.passed = false;
      gate2.potentiallyTamperedEvidence = true;
      gate2.reason = 'FAIL: Original image and at least three distinct server-decoded keyframes from an approximately 30-second video are required. Manual review is required.';
    }
  }
  if (!gate2.passed) {
    return {
      finalOutcome: 'Rejected',
      allGatesPassed: false,
      failureGate: 'Gate 2: Timestamp & Liveness Validation',
      summary: `RVE Rejected at Gate 2 (Timestamp Validation): ${gate2.reason}`,
      gates: {
        gate1_geofence: gate1,
        gate2_timestamp: gate2,
        gate3_gemini_keyframe: skippedGate3,
      },
      extractedKeyframesCount: input.keyframesBase64.length,
      verificationTimestamp: serverTimestampIso,
    };
  }

  // CHECK 3: GEMINI 2.5 FLASH KEYFRAME ANALYSIS
  const bboxSummary =
    input.originalDetections && input.originalDetections.length > 0
      ? input.originalDetections
          .map(
            (d) =>
              `${d.class} (conf ${(d.confidence * 100).toFixed(1)}%, bbox [x1:${d.bbox.x1}, y1:${d.bbox.y1}, x2:${d.bbox.x2}, y2:${d.bbox.y2}])`
          )
          .join('; ')
      : 'No RF-DETR bounding box recorded';

  const prompt = `You are the Resolution Verification Engine (RVE) for CrowdCivic AI.

TASK:
1. First image (if attached): Original Citizen Complaint Photo (BEFORE repair).
2. Remaining images: Extracted keyframes from the Field Authority's mandatory 30-second live verification video (AFTER repair).
3. Compare ONLY what is visibly observable in the images against the complaint context:
   - Ticket: ${input.ticketId}
   - Category: ${input.category}
   - Title: ${input.title}
   - Description: ${input.description}
   - Original RF-DETR Detected Defect Class: ${input.detectedDefectClass || input.category}
   - Original RF-DETR Bounding Boxes: ${bboxSummary}
   - Complaint Location: ${input.complaintLocation.address || 'N/A'} (${input.complaintLocation.latitude}, ${input.complaintLocation.longitude})
   - Authority Capture GPS: ${input.authorityLocation.latitude}, ${input.authorityLocation.longitude} (Distance: ${gate1.distanceMeters}m)
   - Capture Timestamp: ${input.videoTimestamp} (Server: ${serverTimestampIso})

STRICT INSTRUCTIONS:
- Never assume an issue has been repaired without clear visual evidence.
- Never infer missing information.
- Do not treat an unclear, blurry, dark, or occluded video as successful evidence.
- If keyframes are insufficient or cannot be reliably compared to the original complaint location/defect, return "manual_review_required": true.
- Set "defect_visible": true if the original defect is still present or only partially fixed.
- "repair_quality" must be strictly one of: "Excellent", "Good", "Partial", "Poor".
- Return strictly valid JSON with fields: defect_visible, location_match_confidence (0..1), repair_quality, frame_confidence (0..1), reasoning, manual_review_required.`;

  let gate3: RVEGate3Result;
  try {
    const caller = input.gate3Caller ?? defaultGeminiGate3Caller;
    const rawJson = await caller({
      prompt,
      originalImageBase64: verifiedOriginal!.jpeg,
      keyframesBase64: verifiedFrames,
    });

    const validation = parseAndValidateGate3Payload(rawJson);
    if (!validation.valid || !validation.payload) {
      gate3 = {
        gateNumber: 3,
        name: 'Gemini 2.5 Flash Keyframe Analysis',
        passed: false,
        executed: true,
        defect_visible: null,
        location_match_confidence: null,
        repair_quality: null,
        frame_confidence: null,
        manual_review_required: true,
        reasoning: validation.error || 'Malformed Gemini JSON response.',
        reason: `FAIL: ${validation.error || 'Gemini response failed schema validation.'}`,
      };
    } else {
      gate3 = evaluateGate3Decision(validation.payload);
    }
  } catch (err: any) {
    gate3 = {
      gateNumber: 3,
      name: 'Gemini 2.5 Flash Keyframe Analysis',
      passed: false,
      executed: true,
      defect_visible: null,
      location_match_confidence: null,
      repair_quality: null,
      frame_confidence: null,
      manual_review_required: true,
      reasoning: err?.message || 'Gemini 2.5 Flash service failure.',
      reason: `FAIL: AI keyframe verification could not complete (${err?.message || 'service unavailable'}). Routed to Manual Review.`,
    };
  }

  const allGatesPassed = gate1.passed && gate2.passed && gate3.passed;
  return {
    finalOutcome: allGatesPassed ? 'Verified' : 'Rejected',
    allGatesPassed,
    failureGate: allGatesPassed ? null : 'Gate 3: Gemini 2.5 Flash Keyframe Analysis',
    summary: allGatesPassed
      ? 'RVE Verified: All 3 sequential binary gates passed (GPS <= 20m, Live Timestamp valid, Gemini 2.5 Flash confirmed repair). Issue automatically resolved and closed.'
      : `RVE Rejected at Gate 3 (Gemini Keyframe Analysis): ${gate3.reason}`,
    gates: {
      gate1_geofence: gate1,
      gate2_timestamp: gate2,
      gate3_gemini_keyframe: gate3,
    },
    extractedKeyframesCount: input.keyframesBase64.length,
    verificationTimestamp: serverTimestampIso,
  };
}
