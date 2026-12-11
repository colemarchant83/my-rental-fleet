import AsyncStorage from '@react-native-async-storage/async-storage';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { db } from './firebase';
import { currentOwnerId } from './account';
import { SUBSCRIBE_NOTE } from './billing-plans';

const LOGIN_KEY = 'mrf-login-plan';

export type LoginPlan = { active: boolean; expiresAt: number; limit: number | null; known: boolean };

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
  return { active: false, expiresAt: 0, limit: null, known: false };
}

export function loginPlanAllows(plan: LoginPlan, now = Date.now()) {
  return plan.known && plan.active && plan.expiresAt > now;
}

export async function cachedLoginPlan(): Promise<LoginPlan> {
  const raw = await AsyncStorage.getItem(LOGIN_KEY).catch(() => null);
  if (!raw) return empty();
  try {
    const parsed = JSON.parse(raw) as LoginPlan;
    if (!parsed || typeof parsed.active !== 'boolean') return empty();
    const limit = parsed.limit === 5 || parsed.limit === 10 || parsed.limit === 30 ? parsed.limit : null;
    return { active: parsed.active, expiresAt: Number(parsed.expiresAt) || 0, limit, known: true };
  } catch {
    return empty();
  }
}

async function writeCachedLogin(plan: LoginPlan) {
  await AsyncStorage.setItem(LOGIN_KEY, JSON.stringify(plan)).catch(() => undefined);
}

export async function readLoginPlan(): Promise<LoginPlan> {
  const cached = await cachedLoginPlan();
  try {
    const snap = await withTimeout(getDoc(doc(db, 'accounts', currentOwnerId())), 2500);
    const rawLimit = snap.get('planLimit');
    const limit = rawLimit === 5 || rawLimit === 10 || rawLimit === 30 ? rawLimit : null;
    const next: LoginPlan = {
      active: snap.get('subscriptionActive') === true,
      expiresAt: Number(snap.get('subscriptionExpiresAt') || 0),
      limit,
      known: true,
    };
    await writeCachedLogin(next);
    return next;
  } catch {
    return cached;
  }
}

export async function saveLoginSubscription(expiresAt: number, limit: number) {
  await writeCachedLogin({ active: true, expiresAt, limit, known: true });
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
  const existing = await cachedLoginPlan();
  await writeCachedLogin({ active: false, expiresAt: existing.expiresAt, limit: existing.limit, known: true });
  try {
    const uid = currentOwnerId();
    await setDoc(doc(db, 'accounts', uid), { ownerId: uid, subscriptionActive: false }, { merge: true });
  } catch {
    // Leave the login as it was until this phone can reach it.
  }
}

export async function newRentalBlockNote() {
  const login = await readLoginPlan();
  if (login.known && login.expiresAt > 0) {
    return 'This login already has a plan. Open the app on the phone that bought it so the store can update the date. Do not buy a second plan.';
  }
  return SUBSCRIBE_NOTE;
}
