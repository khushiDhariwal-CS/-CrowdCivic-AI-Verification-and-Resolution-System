import { EmailAuthProvider, reauthenticateWithCredential, type User } from 'firebase/auth';
import { doc, getDocFromServer, setDoc } from 'firebase/firestore';
import { auth, db } from './firebase';
import type { UserRole } from './types/civic';

export async function readPortalRole(user: User): Promise<UserRole> {
  if (auth.currentUser?.uid !== user.uid || !user.email) throw new Error('Sign in required.');
  const ref = doc(db, 'users', user.uid);
  const snapshot = await getDocFromServer(ref);
  if (auth.currentUser?.uid !== user.uid) throw new Error('Session changed.');
  if (!snapshot.exists()) {
    const now = new Date().toISOString();
    // Rules allow only this authenticated UID, exact token email, and citizen default.
    await setDoc(ref, {
      uid: user.uid, email: user.email, role: 'citizen',
      name: (user.displayName || user.email.split('@')[0]).slice(0, 120),
      createdAt: now, updatedAt: now,
    });
    if (auth.currentUser?.uid !== user.uid) throw new Error('Session changed.');
    return 'citizen';
  }
  const role = snapshot.data().role;
  if (role !== 'citizen' && role !== 'authority' && role !== 'admin') throw new Error('Invalid account role.');
  if (auth.currentUser?.uid !== user.uid) throw new Error('Session changed.');
  return role;
}

export async function authHeaders(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in required.');
  const token = await user.getIdToken();
  if (auth.currentUser?.uid !== user.uid) throw new Error('Session changed.');
  return { Authorization: 'Bearer ' + token };
}

export async function reauthenticatePassword(password: string): Promise<string> {
  const user = auth.currentUser;
  if (!user?.email || !password) throw new Error('Enter your account password.');
  await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));
  if (auth.currentUser?.uid !== user.uid) throw new Error('Session changed.');
  return user.getIdToken(true);
}
