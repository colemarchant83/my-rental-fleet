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

export type BillingStore = 'apple' | 'google';

const BILLING_KEY = 'mrf-billing-record';

type BillingRecord = { uid: string; store: BillingStore | null; code: string };

function isBillingStore(value: unknown): value is BillingStore {
  return value === 'apple' || value === 'google';
}

function isBillingCode(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function newBillingCode() {
  const bytes = new Uint8Array(16);
  const cryptoRef = globalThis.crypto;
  if (cryptoRef?.getRandomValues) cryptoRef.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function readBillingCache() {
  const raw = await AsyncStorage.getItem(BILLING_KEY).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as BillingRecord;
    if (!parsed || typeof parsed.uid !== 'string') return null;
    return {
      uid: parsed.uid,
      store: isBillingStore(parsed.store) ? parsed.store : null,
      code: isBillingCode(parsed.code) ? parsed.code : '',
    };
  } catch {
    return null;
  }
}

async function writeBillingCache(record: BillingRecord) {
  await AsyncStorage.setItem(BILLING_KEY, JSON.stringify(record)).catch(() => undefined);
}

export async function readBillingStore(): Promise<BillingStore | null> {
  let uid = '';
  try {
    uid = currentOwnerId();
  } catch {
    return null;
  }
  try {
    const snap = await withTimeout(getDoc(doc(db, 'accounts', uid)), 2500);
    const store = snap.get('billingStore');
    const code = snap.get('billingCode');
    const next = isBillingStore(store) ? store : null;
    await writeBillingCache({ uid, store: next, code: isBillingCode(code) ? code : '' });
    return next;
  } catch {
    const cached = await readBillingCache();
    return cached?.uid === uid ? cached.store : null;
  }
}

export async function ensureBillingCode() {
  const uid = currentOwnerId();
  const cached = await readBillingCache();
  try {
    const ref = doc(db, 'accounts', uid);
    const snap = await getDoc(ref);
    const existing = snap.get('billingCode');
    const store = isBillingStore(snap.get('billingStore')) ? snap.get('billingStore') : null;
    if (isBillingCode(existing)) {
      await writeBillingCache({ uid, store, code: existing });
      return existing;
    }
    const code = cached?.uid === uid && isBillingCode(cached.code) ? cached.code : newBillingCode();
    await setDoc(ref, { ownerId: uid, billingCode: code }, { merge: true });
    await writeBillingCache({ uid, store, code });
    return code;
  } catch {
    if (cached?.uid === uid && isBillingCode(cached.code)) return cached.code;
    const code = newBillingCode();
    await writeBillingCache({ uid, store: null, code });
    return code;
  }
}

export async function saveBillingStore(store: BillingStore) {
  const uid = currentOwnerId();
  const code = await ensureBillingCode();
  await writeBillingCache({ uid, store, code });
  try {
    await setDoc(doc(db, 'accounts', uid), { ownerId: uid, billingStore: store, billingCode: code }, { merge: true });
  } catch {
    // This phone already has the paying store. The other phones see it the next time this save reaches the login.
  }
}

export async function clearBillingStore() {
  const uid = currentOwnerId();
  const cached = await readBillingCache();
  await writeBillingCache({ uid, store: null, code: cached?.uid === uid ? cached.code : '' });
  try {
    await setDoc(doc(db, 'accounts', uid), { ownerId: uid, billingStore: deleteField() }, { merge: true });
  } catch {
    // Leave the saved store until this phone can reach the login.
  }
}
