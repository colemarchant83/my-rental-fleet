import AsyncStorage from '@react-native-async-storage/async-storage';
import { collection, doc, getDoc, getDocs, query, setDoc, where } from 'firebase/firestore';
import { Platform } from 'react-native';
import {
  fetchProducts,
  finishTransaction,
  getActiveSubscriptions,
  initConnection,
  isUserCancelledError,
  purchaseErrorListener,
  purchaseUpdatedListener,
  requestPurchase,
  restorePurchases,
  type ActiveSubscription,
  type ProductSubscription,
} from 'expo-iap';
import { db } from './firebase';
import { currentOwnerId } from './account';
import { PLANS } from './billing-plans';
import { clearLoginSubscription, cachedLoginPlan, loginPlanAllows, newRentalBlockNote, readLoginPlan, saveLoginSubscription } from './billing-account';
import { savePlanLimit, startDowngradeHold } from './plan';

export { PLANS, SUBSCRIBE_NOTE } from './billing-plans';
export { newRentalBlockNote } from './billing-account';

const PLAN_IDS = PLANS.map((plan) => plan.id);
const CACHE_KEY = 'mrf-subscription';
const TRIAL_KEY = 'mrf-trial-started';
const DAY = 24 * 60 * 60 * 1000;

type Cache = { active: boolean; limit: number | null; checkedAt: number };
type SubscriptionState = Cache & { fromStore: boolean };

function withTimeout<T>(work: Promise<T>, ms: number) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The store did not answer.')), ms);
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

function periodEnd(sub: ActiveSubscription) {
  const ios = Number(sub.expirationDateIOS || 0);
  if (ios > 0) {
    const ms = ios < 1e12 ? ios * 1000 : ios;
    if (ms > Date.now()) return ms;
  }
  const days = Number(sub.daysUntilExpirationIOS || 0);
  if (days > 0) return Date.now() + days * DAY;
  return Date.now() + 31 * DAY;
}

function limitFor(productId: string) {
  return PLANS.find((plan) => plan.id === productId)?.limit ?? null;
}

async function readCache(): Promise<Cache | null> {
  const raw = await AsyncStorage.getItem(CACHE_KEY).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Cache;
    return parsed && typeof parsed.active === 'boolean' ? parsed : null;
  } catch {
    return null;
  }
}

async function writeCache(next: Cache) {
  await AsyncStorage.setItem(CACHE_KEY, JSON.stringify(next)).catch(() => undefined);
}

export async function trialFileStart() {
  const local = Number(await AsyncStorage.getItem(TRIAL_KEY).catch(() => null) || 0);
  if (local > 0) return local;
  try {
    const snap = await getDoc(doc(db, 'accounts', currentOwnerId()));
    const stored = Number(snap.get('trialStartedAt') || 0);
    if (stored > 0) await AsyncStorage.setItem(TRIAL_KEY, String(stored)).catch(() => undefined);
    return stored > 0 ? stored : 0;
  } catch {
    return 0;
  }
}

async function rememberTrialStart(at: number) {
  if (!at) return;
  const existing = await trialFileStart();
  const started = existing > 0 ? Math.min(existing, at) : at;
  await AsyncStorage.setItem(TRIAL_KEY, String(started)).catch(() => undefined);
  try {
    const uid = currentOwnerId();
    const ref = doc(db, 'accounts', uid);
    const snap = await getDoc(ref);
    if (snap.get('trialStartedAt')) return;
    await setDoc(ref, { ownerId: uid, trialStartedAt: started }, { merge: true });
  } catch {
    // The phone copy is enough until the account can be reached.
  }
}

function currentSubscription(subs: ActiveSubscription[]) {
  return subs
    .filter((item) => item.isActive && limitFor(item.productId))
    .sort((a, b) => b.transactionDate - a.transactionDate)[0];
}

async function holdSmallerPlan(limit: number) {
  try {
    const uid = currentOwnerId();
    const vehicles = await getDocs(query(collection(db, 'vehicles'), where('ownerId', '==', uid)));
    if (vehicles.size > limit) await startDowngradeHold(limit);
  } catch {
    // The machine count is checked again on the plan screen.
  }
}

export async function refreshSubscription(): Promise<SubscriptionState> {
  const previous = await readCache();
  try {
    const subs = await withTimeout((async () => {
      await initConnection();
      return getActiveSubscriptions(PLAN_IDS);
    })(), 8000);
    const current = currentSubscription(subs);
    if (!current) {
      const next = { active: false, limit: null, checkedAt: Date.now(), fromStore: true as const };
      await writeCache({ active: false, limit: null, checkedAt: next.checkedAt });
      if (previous?.active) await clearLoginSubscription();
      return next;
    }
    const limit = limitFor(current.productId);
    if (limit) {
      try {
        await savePlanLimit(limit);
        await holdSmallerPlan(limit);
      } catch {
        // The machine count is checked again on the plan screen.
      }
      await saveLoginSubscription(periodEnd(current), limit);
    }
    await rememberTrialStart(current.transactionDate || Date.now());
    const next = { active: true, limit, checkedAt: Date.now(), fromStore: true as const };
    await writeCache({ active: true, limit, checkedAt: next.checkedAt });
    return next;
  } catch {
    if (previous) return { ...previous, fromStore: false };
    return { active: false, limit: null, checkedAt: 0, fromStore: false };
  }
}

export async function subscriptionAllowsNewRental() {
  const cached = await readCache();
  if (cached?.active) {
    void refreshSubscription();
    return true;
  }
  const local = await cachedLoginPlan();
  if (loginPlanAllows(local)) {
    void refreshSubscription();
    void readLoginPlan();
    return true;
  }
  const login = await readLoginPlan();
  if (loginPlanAllows(login)) {
    void refreshSubscription();
    return true;
  }
  const fresh = await refreshSubscription();
  return fresh.active;
}

async function offerToken(productId: string) {
  const products = await fetchProducts({ skus: [productId], type: 'subs' });
  const product = (products || []).find((item) => item.id === productId) as ProductSubscription | undefined;
  const offers = product && 'subscriptionOffers' in product ? product.subscriptionOffers || [] : [];
  const trial = offers.find((offer) => offer.paymentMode === 'free-trial' && offer.offerTokenAndroid);
  return trial?.offerTokenAndroid || offers.find((offer) => offer.offerTokenAndroid)?.offerTokenAndroid || '';
}

export function purchasePlan(limit: 5 | 10 | 30) {
  const productId = PLANS.find((plan) => plan.limit === limit)?.id;
  if (!productId) return Promise.reject(new Error('That plan is not available.'));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      updated.remove();
      failed.remove();
      if (error) reject(error);
      else resolve();
    };
    const updated = purchaseUpdatedListener((purchase) => {
      if (purchase.productId !== productId) return;
      void finishTransaction({ purchase, isConsumable: false })
        .then(() => refreshSubscription())
        .then((state) => finish(state.active ? undefined : new Error('The store did not activate this plan.')))
        .catch((error: unknown) => finish(error instanceof Error ? error : new Error('The subscription could not be saved.')));
    });
    const failed = purchaseErrorListener((error) => {
      finish(new Error(isUserCancelledError(error) ? 'The purchase was canceled.' : error.message || 'The purchase did not finish.'));
    });
    void (async () => {
      try {
        await withTimeout(initConnection(), 8000);
        const token = await withTimeout(offerToken(productId), 8000);
        if (Platform.OS === 'android' && !token) {
          finish(new Error('This plan is not in Google Play yet. It has to be added there, with the 14-day free trial, before it can be purchased.'));
          return;
        }
        await requestPurchase({
          type: 'subs',
          request: {
            apple: { sku: productId },
            google: {
              skus: [productId],
              subscriptionOffers: token ? [{ sku: productId, offerToken: token }] : undefined,
            },
          },
        });
      } catch (error) {
        finish(error instanceof Error ? error : new Error('The store could not open this plan. The plan has to be set up in the app store before it can be purchased.'));
      }
    })();
  });
}

export async function restorePlan() {
  try {
    await withTimeout((async () => {
      await initConnection();
      await restorePurchases();
    })(), 8000);
  } catch {
    const login = await readLoginPlan();
    if (loginPlanAllows(login)) return;
    throw new Error('The store did not answer.');
  }
  const next = await refreshSubscription();
  if (next.active) return;
  const login = await readLoginPlan();
  if (loginPlanAllows(login)) return;
  throw new Error(await newRentalBlockNote());
}

export async function trialFilesShouldBeDeleted(now = Date.now()) {
  const started = await trialFileStart();
  if (!started || now - started < 20 * DAY) return false;
  const payer = await readCache();
  const state = await refreshSubscription();
  if (!state.fromStore || state.active) return false;
  if (!payer?.active) return false;
  const login = await readLoginPlan();
  if (!login.known || loginPlanAllows(login, now)) return false;
  return true;
}
