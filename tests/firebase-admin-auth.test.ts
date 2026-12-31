import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => {
  const verifyIdToken = vi.fn();
  return {
    verifyIdToken,
    initializeApp: vi.fn((_options: unknown, name: string) => ({ name })),
    cert: vi.fn(() => ({})), applicationDefault: vi.fn(() => ({})), getApps: vi.fn(() => []),
    getAuth: vi.fn(() => ({ verifyIdToken })),
  };
});
vi.mock('firebase-admin/app', () => ({
  initializeApp: mock.initializeApp, getApps: mock.getApps, getApp: vi.fn(), cert: mock.cert, applicationDefault: mock.applicationDefault,
}));
vi.mock('firebase-admin/auth', () => ({ getAuth: mock.getAuth }));
vi.mock('firebase-admin/firestore', () => ({ getFirestore: vi.fn() }));
vi.mock('firebase-admin/storage', () => ({ getStorage: vi.fn() }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_FIREBASE_PROJECT_ID', 'demo-crowdcivic-test');
  vi.stubEnv('FIREBASE_SERVICE_ACCOUNT', '');
  vi.stubEnv('FIREBASE_USE_APPLICATION_DEFAULT', '');
  vi.stubEnv('FIREBASE_AUTH_EMULATOR_HOST', '');
  vi.stubEnv('FIRESTORE_EMULATOR_HOST', '');
  vi.stubEnv('FIREBASE_STORAGE_EMULATOR_HOST', '');
});
afterEach(() => vi.unstubAllEnvs());

describe('Firebase server-only token verification', () => {
  it('does not initialize or accept missing bearer', async () => {
    const { verifyBearerIdToken } = await import('../lib/firebase-admin');
    expect(await verifyBearerIdToken(null)).toMatchObject({ verified: false, decoded: null });
    expect(mock.initializeApp).not.toHaveBeenCalled();
  });
  it('fails closed when server credentials absent', async () => {
    const { verifyBearerIdToken } = await import('../lib/firebase-admin');
    expect(await verifyBearerIdToken('Bearer synthetic')).toMatchObject({ verified: false, decoded: null, unavailable: true });
    expect(mock.initializeApp).not.toHaveBeenCalled();
  });
  it('malformed explicit credentials cannot fall back to ADC', async () => {
    vi.stubEnv('FIREBASE_SERVICE_ACCOUNT', '{not-json');
    vi.stubEnv('FIREBASE_USE_APPLICATION_DEFAULT', 'true');
    const { verifyBearerIdToken } = await import('../lib/firebase-admin');
    expect(await verifyBearerIdToken('Bearer synthetic')).toMatchObject({ verified: false, unavailable: true });
    expect(mock.applicationDefault).not.toHaveBeenCalled();
  });
  it('does not initialize wrong-project credentials', async () => {
    vi.stubEnv('FIREBASE_SERVICE_ACCOUNT', JSON.stringify({ project_id: 'different-demo-project' }));
    const { getAdminApp } = await import('../lib/firebase-admin');
    expect(() => getAdminApp()).toThrow('does not match');
    expect(mock.cert).not.toHaveBeenCalled();
  });
  it('rejects partial emulator configuration', async () => {
    vi.stubEnv('FIREBASE_AUTH_EMULATOR_HOST', '127.0.0.1:9099');
    vi.stubEnv('FIREBASE_USE_APPLICATION_DEFAULT', 'true');
    const { getAdminApp } = await import('../lib/firebase-admin');
    expect(() => getAdminApp()).toThrow('Emulator mode');
    expect(mock.initializeApp).not.toHaveBeenCalled();
  });
  it('requests revoked token check and distinguishes invalid token from provider outage', async () => {
    vi.stubEnv('FIREBASE_USE_APPLICATION_DEFAULT', 'true');
    const { verifyBearerIdToken } = await import('../lib/firebase-admin');
    mock.verifyIdToken.mockResolvedValueOnce({ uid: 'synthetic-user' });
    expect(await verifyBearerIdToken('Bearer synthetic')).toMatchObject({ verified: true, decoded: { uid: 'synthetic-user' } });
    expect(mock.verifyIdToken).toHaveBeenCalledWith('synthetic', true);
    mock.verifyIdToken.mockRejectedValueOnce({ code: 'auth/id-token-revoked' });
    expect(await verifyBearerIdToken('Bearer revoked')).toMatchObject({ verified: false, unavailable: false });
    mock.verifyIdToken.mockRejectedValueOnce({ code: 'auth/internal-error' });
    expect(await verifyBearerIdToken('Bearer synthetic')).toMatchObject({ verified: false, unavailable: true });
  });
});
