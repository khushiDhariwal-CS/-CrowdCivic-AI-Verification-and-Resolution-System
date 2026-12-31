import { collection, getDocs, query, where, updateDoc, doc } from 'firebase/firestore';
import { getMessaging, getToken, isSupported } from 'firebase/messaging';
import { app, db } from './firebase';
import { NotificationRecord, UserRole } from './types/civic';

/**
 * Notification Layer (Phase 10)
 * Writes persistent Firestore notifications for Citizen & Authority lifecycle events
 * and optionally registers Firebase Cloud Messaging (FCM) Web Push tokens when configured.
 */

export async function fetchUserNotifications(uid: string): Promise<NotificationRecord[]> {
  try {
    const q = query(collection(db, 'notifications'), where('recipientUid', '==', uid));
    const snap = await getDocs(q);
    const list: NotificationRecord[] = snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<NotificationRecord, 'id'>),
    }));
    list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return list.slice(0, 30);
  } catch (err) {
    console.warn('Notification fetch notice:', err);
    return [];
  }
}

export async function fetchRoleNotifications(_role: UserRole, uid?: string): Promise<NotificationRecord[]> {
  return uid ? fetchUserNotifications(uid) : [];
}

export async function markNotificationRead(notificationId: string): Promise<void> {
  try {
    await updateDoc(doc(db, 'notifications', notificationId), { read: true });
  } catch {
    // non-fatal
  }
}

export async function registerFcmPushToken(uid: string): Promise<{
  ok: boolean;
  token?: string;
  reason?: string;
}> {
  if (typeof window === 'undefined') {
    return { ok: false, reason: 'Client browser required for FCM registration.' };
  }
  const vapidKey = process.env.NEXT_PUBLIC_FIREBASE_VAPID_KEY;
  if (!vapidKey) {
    return {
      ok: false,
      reason: 'NEXT_PUBLIC_FIREBASE_VAPID_KEY is not configured; using real-time in-app Firestore notifications.',
    };
  }
  try {
    const supported = await isSupported();
    if (!supported) {
      return { ok: false, reason: 'Firebase Cloud Messaging is not supported in this browser.' };
    }
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      return { ok: false, reason: 'Browser notification permission denied.' };
    }
    const swReg = await navigator.serviceWorker.register('/firebase-messaging-sw.js');
    const messaging = getMessaging(app);
    const token = await getToken(messaging, {
      vapidKey,
      serviceWorkerRegistration: swReg,
    });
    if (token) {
      await updateDoc(doc(db, 'users', uid), {
        fcmToken: token,
        fcmUpdatedAt: new Date().toISOString(),
      }).catch(() => {});
      return { ok: true, token };
    }
    return { ok: false, reason: 'No FCM registration token generated.' };
  } catch (err: any) {
    return { ok: false, reason: err?.message || 'FCM registration error.' };
  }
}
