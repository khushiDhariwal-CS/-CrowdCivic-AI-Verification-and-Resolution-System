import { initializeApp, getApps, getApp, cert, applicationDefault, App } from 'firebase-admin/app';
import { getFirestore, Firestore } from 'firebase-admin/firestore';
import { getAuth, Auth, DecodedIdToken } from 'firebase-admin/auth';
import { getStorage } from 'firebase-admin/storage';
import defaultConfig from '../firebase-applet-config.json';

let cachedAdminApp: App | null = null;

/** Never fall back to the client SDK; production needs explicit server credentials. */
export function getAdminApp(): App {
  if (cachedAdminApp) return cachedAdminApp;
  const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || defaultConfig.projectId;
  const emulator = Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST && process.env.FIRESTORE_EMULATOR_HOST);
  const anyEmulator = Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST || process.env.FIRESTORE_EMULATOR_HOST || process.env.FIREBASE_STORAGE_EMULATOR_HOST);
  if (anyEmulator && (process.env.NODE_ENV === 'production' || !emulator || !projectId.startsWith('demo-'))) {
    throw new Error('Emulator mode requires isolated demo project and both Auth/Firestore emulators; production forbids emulators.');
  }
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  let credential;
  if (raw) {
    const json = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    const account = JSON.parse(json);
    if (!account.project_id || account.project_id !== projectId) {
      throw new Error('Firebase server credential project does not match frontend project.');
    }
    if (typeof account.private_key === 'string') account.private_key = account.private_key.replace(/\\n/g, '\n');
    credential = cert(account);
  } else if (!emulator) {
    // Workload identity/ADC must be opted in explicitly, not silently substituted.
    if (process.env.FIREBASE_USE_APPLICATION_DEFAULT !== 'true') {
      throw new Error('Firebase server credentials are not configured.');
    }
    credential = applicationDefault();
  }
  const name = 'crowdcivic-server';
  cachedAdminApp = getApps().some(app => app.name === name)
    ? getApp(name)
    : initializeApp({ projectId, ...(credential ? { credential } : {}) }, name);
  return cachedAdminApp;
}

export function getAdminDb(): Firestore {
  const app = getAdminApp();
  const databaseId = process.env.NEXT_PUBLIC_FIREBASE_DATABASE_ID || defaultConfig.firestoreDatabaseId;
  return databaseId && databaseId !== '(default)' ? getFirestore(app, databaseId) : getFirestore(app);
}

export function getAdminAuth(): Auth {
  return getAuth(getAdminApp());
}

/** Revoked/disabled tokens must not authorize privileged actions. */
export async function verifyBearerIdToken(authHeader: string | null): Promise<{
  verified: boolean;
  decoded: DecodedIdToken | null;
  unavailable?: boolean;
}> {
  if (!authHeader?.startsWith('Bearer ')) return { verified: false, decoded: null };
  const token = authHeader.slice(7).trim();
  if (!token || token.length > 16000 || /\s/.test(token)) return { verified: false, decoded: null };
  try {
    const decoded = await getAdminAuth().verifyIdToken(token, true);
    return { verified: true, decoded };
  } catch (error: unknown) {
    const code = (error as { code?: string })?.code;
    const invalid = new Set(['auth/argument-error', 'auth/id-token-expired', 'auth/id-token-revoked', 'auth/invalid-id-token', 'auth/user-disabled', 'auth/user-not-found']);
    return { verified: false, decoded: null, unavailable: !code || !invalid.has(code) };
  }
}

/** Caller-supplied URLs/buckets are never accepted as storage destinations. */
export function getAdminStorage() {
  const bucket = process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || defaultConfig.storageBucket;
  if (!bucket || !/^[a-z0-9][a-z0-9.-]+$/.test(bucket)) throw new Error('Firebase storage bucket is not configured.');
  if (process.env.FIREBASE_AUTH_EMULATOR_HOST && !process.env.FIREBASE_STORAGE_EMULATOR_HOST) throw new Error('Storage emulator is required for isolated emulator tests.');
  return getStorage(getAdminApp()).bucket(bucket);
}
