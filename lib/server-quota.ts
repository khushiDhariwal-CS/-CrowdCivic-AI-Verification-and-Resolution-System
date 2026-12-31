import { Actor, HttpError } from './server-auth';
/** Fixed-window per-user quota in shared Firestore, checked before paid inference. */
export async function consumeRequestQuota(actor: Actor, action: 'analysis' | 'duplicates' | 'recording' | 'evidence-read' | 'report-mutation' | 'feed-read', limit: number, periodMs: number) {
  const ref = actor.db.collection('requestQuotas').doc(`${actor.uid}_${action}`);
  const now = Date.now();
  await actor.db.runTransaction(async tx => {
    const snapshot = await tx.get(ref);
    const previous = snapshot.data();
    const current = previous && typeof previous.windowStart === 'number' && now >= previous.windowStart && now - previous.windowStart < periodMs;
    const count = current && Number.isSafeInteger(previous?.count) ? previous!.count : 0;
    if (count >= limit) throw new HttpError(429, 'Too many requests. Please wait and try again.');
    tx.set(ref, {windowStart: current ? previous!.windowStart : now,count:count+1});
  });
}
