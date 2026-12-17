import AsyncStorage from '@react-native-async-storage/async-storage';
import { deleteField, doc, getDoc, setDoc } from 'firebase/firestore';
import { db } from './firebase';
import { currentOwnerId } from './account';
import { SUBSCRIBE_NOTE } from './billing-plans';

const LOGIN_KEY = 'mrf-login-plan';

export type LoginPlan = { active: boolean; expiresAt: number; limit: number | null; known: boolean; uid: string };

function withTimeout<T>(work: Promise<T>, ms: number) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('login-plan-timeout')), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function empty(): LoginPlan {
  return { active: false, expiresAt: 0, limit: null, known: false, uid: '' };
}

export function loginPlanAllows(plan: LoginPlan, now = Date.now()) {
  return plan.known && plan.active && plan.expiresAt > now;
}

export async function cachedLoginPlan(): Promise<LoginPlan> {
  const uid = currentOwnerId();
  const raw = await AsyncStorage.getItem(LOGIN_KEY).catch(() => null);
  if (!uid || !raw) return empty();
  try {
    const parsed = JSON.parse(raw) as LoginPlan;
    if (!parsed || parsed.uid !== uid || typeof parsed.active !== 'boolean') return empty();
    const limit = parsed.limit === 5 || parsed.limit === 10 || parsed.limit === 30 ? parsed.limit : null;
    return { active: parsed.active, expiresAt: Number(parsed.expiresAt) || 0, limit, known: true, uid };
  } catch {
    return empty();
  }
}

async function writeCachedLogin(plan: LoginPlan) {
  await AsyncStorage.setItem(LOGIN_KEY, JSON.stringify(plan)).catch(() => undefined);
}

export async function readLoginPlan(): Promise<LoginPlan> {
  const uid = currentOwnerId();
  const cached = await cachedLoginPlan();
  if (!uid) return empty();
  try {
    const snap = await withTimeout(getDoc(doc(db, 'accounts', uid)), 2500);
    const rawLimit = snap.get('planLimit');
    const limit = rawLimit === 5 || rawLimit === 10 || rawLimit === 30 ? rawLimit : null;
    const next: LoginPlan = {
      active: snap.get('subscriptionActive') === true,
      expiresAt: Number(snap.get('subscriptionExpiresAt') || 0),
      limit,
      known: true,
      uid,
    };
    await writeCachedLogin(next);
    return next;
  } catch {
    return cached;
  }
}

export async function saveLoginSubscription(expiresAt: number, limit: number) {
  const uid = currentOwnerId();
  await writeCachedLogin({ active: true, expiresAt, limit, known: true, uid: uid || '' });
  try {
    const uid = currentOwnerId();
    await setDoc(doc(db, 'accounts', uid), {
      ownerId: uid,
      subscriptionActive: true,
      subscriptionExpiresAt: expiresAt,
    }, { merge: true });
  } catch {
    // This phone already has the plan. The other phones see it the next time this save reaches the login.
  }
}

export async function clearLoginSubscription() {
  const uid = currentOwnerId();
  await writeCachedLogin({ active: false, expiresAt: 0, limit: null, known: true, uid: uid || '' });
  try {
    const uid = currentOwnerId();
    await setDoc(doc(db, 'accounts', uid), {
      ownerId: uid,
      subscriptionActive: false,
      planLimit: deleteField(),
      subscriptionExpiresAt: deleteField(),
    }, { merge: true });
  } catch {
    // Leave the login as it was until this phone can reach it.
  }
}

export async function newRentalBlockNote() {
  return SUBSCRIBE_NOTE;
}
