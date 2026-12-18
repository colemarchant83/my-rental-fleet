import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { collection, deleteField, doc, getDoc, getDocs, query, setDoc, where } from 'firebase/firestore';
import { Platform, AppState } from 'react-native';
import {
  fetchProducts,
  finishTransaction,
  getActiveSubscriptions,
  getAvailablePurchases,
  initConnection,
  isUserCancelledError,
  purchaseErrorListener,
  purchaseUpdatedListener,
  requestPurchase,
  restorePurchases,
  type ActiveSubscription,
  type ProductSubscription,
} from 'expo-iap';
import { getPendingTransactionsIOS, subscriptionStatusIOS } from 'expo-iap/build/modules/ios';
import { auth, db } from './firebase';
import { currentOwnerId } from './account';
import { PLANS } from './billing-plans';
import { clearLoginSubscription, cachedLoginPlan, loginPlanAllows, newRentalBlockNote, readLoginPlan, saveLoginSubscription, clearBillingStore, ensureBillingCode, readBillingStore, saveBillingStore } from './billing-account';
import { savePlanLimit, startDowngradeHold, loadPlanLimit } from './plan';
import { decidePlanChange, earlierSchedule, isPlanSize, storeAcceptedChange, type PlanSize, type ScheduledPlan } from './plan-change';

export { PLANS, SUBSCRIBE_NOTE } from './billing-plans';
export { newRentalBlockNote } from './billing-account';

const PLAN_IDS = PLANS.map((plan) => plan.id);
const CACHE_KEY = 'mrf-subscription';
const TRIAL_KEY = 'mrf-trial-started';
const STORE_OWNER_KEY = 'mrf-store-owner';
const NEXT_KEY = 'mrf-plan-next';
const DAY = 24 * 60 * 60 * 1000;

type Cache = { active: boolean; limit: number | null; checkedAt: number; uid: string };
type SubscriptionState = Cache & { fromStore: boolean; blocked?: boolean; storeHasPlan?: boolean; renewsAt?: number; pendingLimit?: number | null };

function waitingLimit(current: number | null | undefined, scheduled: ScheduledPlan | null | undefined) {
  if (!scheduled || scheduled.applied || !current || !isPlanSize(scheduled.limit)) return null;
  return scheduled.limit < current ? scheduled.limit : null;
}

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

function limitFor(productId: string): PlanSize | null {
  const limit = PLANS.find((plan) => plan.id === productId)?.limit ?? null;
  return isPlanSize(limit) ? limit : null;
}

function asMillis(value: number) {
  if (!value || value <= 0) return 0;
  return value < 1e12 ? value * 1000 : value;
}

function expiresAt(sub: ActiveSubscription) {
  const ios = asMillis(Number(sub.expirationDateIOS || 0));
  if (ios > 0) return ios;
  const days = Number(sub.daysUntilExpirationIOS || 0);
  if (days > 0) return Date.now() + days * DAY;
  return 0;
}

function nextProductLimit(sub: ActiveSubscription) {
  const renewal = sub.renewalInfoIOS;
  const pendingId = renewal?.pendingUpgradeProductId || '';
  const preference = renewal?.autoRenewPreference || '';
  const nextId = pendingId && pendingId !== sub.productId ? pendingId : preference && preference !== sub.productId ? preference : '';
  return nextId ? limitFor(nextId) : null;
}

async function googleNextLimit() {
  if (Platform.OS !== 'android') return null;
  const purchases = await getAvailablePurchases({ alsoPublishToEventListenerIOS: false, onlyIncludeActiveItemsIOS: false });
  for (const purchase of purchases) {
    if (!('pendingPurchaseUpdateAndroid' in purchase)) continue;
    const products = purchase.pendingPurchaseUpdateAndroid?.products || [];
    for (const id of products) {
      const limit = limitFor(id);
      if (limit) return limit;
    }
  }
  return null;
}

function renewalMoment(sub: ActiveSubscription | undefined) {
  if (!sub) return 0;
  const exp = expiresAt(sub);
  const renewal = asMillis(Number(sub.renewalInfoIOS?.renewalDate || 0));
  if (exp > 0) return exp;
  if (renewal > 0) return renewal;
  return 0;
}

function asScheduled(value: unknown, uid: string): ScheduledPlan | null {
  if (!value || typeof value !== 'object') return null;
  const parsed = value as ScheduledPlan;
  if (!isPlanSize(parsed.limit) || parsed.uid !== uid) return null;
  const until = Number(parsed.until) || 0;
  if (until < 0) return null;
  return { uid, limit: parsed.limit, until, applied: parsed.applied === true, endsAt: Number(parsed.endsAt) || 0 };
}

async function readLocalNext(uid: string) {
  const raw = await AsyncStorage.getItem(NEXT_KEY).catch(() => null);
  if (!raw) return null;
  try {
    return asScheduled(JSON.parse(raw), uid);
  } catch {
    return null;
  }
}

async function readNextPlan(uid: string): Promise<ScheduledPlan | null> {
  const local = await readLocalNext(uid);
  try {
    const snap = await getDoc(doc(db, 'accounts', uid));
    const remote = asScheduled({
      uid,
      limit: snap.get('planNextLimit'),
      until: snap.get('planNextAt'),
      applied: snap.get('planNextApplied') === true,
      endsAt: snap.get('planNextEndsAt'),
    }, uid);
    return earlierSchedule(local, remote);
  } catch {
    return local;
  }
}

async function writeNextPlan(next: ScheduledPlan | null) {
  const uid = next?.uid || currentOwnerId();
  const kept = next && !next.applied ? earlierSchedule(await readLocalNext(next.uid), next) : next;
  if (!kept) await AsyncStorage.removeItem(NEXT_KEY).catch(() => undefined);
  else await AsyncStorage.setItem(NEXT_KEY, JSON.stringify(kept)).catch(() => undefined);
  if (!uid) return kept;
  try {
    await setDoc(doc(db, 'accounts', uid), kept ? {
      ownerId: uid,
      planNextLimit: kept.limit,
      planNextAt: kept.until,
      planNextApplied: kept.applied,
      planNextEndsAt: kept.endsAt,
    } : {
      ownerId: uid,
      planNextLimit: deleteField(),
      planNextAt: deleteField(),
      planNextApplied: deleteField(),
      planNextEndsAt: deleteField(),
    }, { merge: true });
  } catch {
    // This phone already has the renewal time. The login gets it on the next save.
  }
  return kept;
}

async function attachRenewal(sub: ActiveSubscription | undefined) {
  if (!sub || Platform.OS !== 'ios') return sub;
  const info = sub.renewalInfoIOS;
  if (info && (info.renewalDate || info.autoRenewPreference || info.pendingUpgradeProductId)) return sub;
  try {
    const statuses = await subscriptionStatusIOS(sub.productId);
    const next = statuses.map((item) => item.renewalInfo).find((item) => item && (item.autoRenewPreference || item.pendingUpgradeProductId || item.renewalDate));
    if (!next) return sub;
    return { ...sub, renewalInfoIOS: { ...info, ...next, willAutoRenew: next.willAutoRenew ?? info?.willAutoRenew ?? false } };
  } catch {
    return sub;
  }
}

function pickInForce(subs: ActiveSubscription[]) {
  const now = Date.now();
  return subs
    .filter((item) => {
      if (!limitFor(item.productId)) return false;
      const exp = expiresAt(item);
      if (exp > 0) return exp > now;
      return item.isActive;
    })
    .sort((a, b) => (b.transactionDate || 0) - (a.transactionDate || 0))[0];
}

/** True only when this phone's store, Apple or Google, already has a plan. The other store does not count. */
export async function storeIsBilling() {
  const active = await withTimeout((async () => {
    await initConnection();
    return getActiveSubscriptions(PLAN_IDS);
  })(), 8000);
  return Boolean(pickInForce(active));
}

/** True when the receipt on this phone belongs to a different login, or to no login. Does not change that receipt or this login's plan. */
export async function storePaysForOtherLogin() {
  const uid = currentOwnerId();
  if (!uid) return false;
  const active = await withTimeout((async () => {
    await initConnection();
    return getActiveSubscriptions(PLAN_IDS);
  })(), 8000);
  const current = pickInForce(active);
  const known = active.filter((item) => limitFor(item.productId));
  const latest = [...known].sort((a, b) => (b.transactionDate || 0) - (a.transactionDate || 0))[0];
  const forOwner = current || latest;
  if (!forOwner) return false;
  const tie = await receiptTie(uid, forOwner);
  return tie !== 'mine';
}

function purchaseAccountCode(purchase: { appAccountToken?: string | null; obfuscatedAccountIdAndroid?: string | null; obfuscatedAccountId?: string | null }) {
  return (purchase.appAccountToken || purchase.obfuscatedAccountIdAndroid || purchase.obfuscatedAccountId || '').trim().toLowerCase();
}

async function loginBillingCode(uid: string) {
  try {
    const snap = await getDoc(doc(db, 'accounts', uid));
    const code = snap.get('billingCode');
    return typeof code === 'string' ? code.trim().toLowerCase() : '';
  } catch {
    return '';
  }
}

async function receiptAccountCode() {
  try {
    const purchases = await getAvailablePurchases({ alsoPublishToEventListenerIOS: false, onlyIncludeActiveItemsIOS: true });
    let tag = '';
    for (const purchase of purchases) {
      if (!PLAN_IDS.includes(purchase.productId)) continue;
      const found = purchaseAccountCode(purchase);
      if (found) tag = found;
    }
    return tag;
  } catch {
    return '';
  }
}

/** mine: this login paid. mismatch: the receipt code is a different login. other: the saved receipt owner is a different login. none: this phone has a subscription that is not this login's. */
async function receiptTie(uid: string, sub: ActiveSubscription): Promise<'mine' | 'mismatch' | 'other' | 'none'> {
  const [tag, code] = await Promise.all([receiptAccountCode(), loginBillingCode(uid)]);
  if (tag && code && tag === code) return 'mine';
  if (tag && tag !== code) return 'mismatch';
  const keys = storeKeys(sub);
  let ownedHere = false;
  let ownedOther = false;
  for (const key of keys) {
    try {
      const snap = await getDoc(doc(db, 'storePlans', planDocId(key)));
      const owner = snap.get('ownerId');
      if (owner === uid) ownedHere = true;
      else if (typeof owner === 'string' && owner) ownedOther = true;
    } catch {
      // A missed record does not make this login the owner.
    }
  }
  if (ownedHere) return 'mine';
  if (ownedOther) return 'other';
  return 'none';
}

async function readCache(): Promise<Cache | null> {
  const uid = currentOwnerId();
  const raw = await AsyncStorage.getItem(CACHE_KEY).catch(() => null);
  if (!uid || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as Cache;
    if (!parsed || parsed.uid !== uid || typeof parsed.active !== 'boolean') return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeCache(next: Cache) {
  await AsyncStorage.setItem(CACHE_KEY, JSON.stringify(next)).catch(() => undefined);
}

async function readStoreOwner() {
  return (await AsyncStorage.getItem(STORE_OWNER_KEY).catch(() => null)) || '';
}

async function writeStoreOwner(uid: string) {
  if (!uid) return;
  await AsyncStorage.setItem(STORE_OWNER_KEY, uid).catch(() => undefined);
}

function storeKeys(sub: ActiveSubscription) {
  const extra = sub as ActiveSubscription & { originalTransactionIdentifierIOS?: string | null };
  const found = [extra.originalTransactionIdentifierIOS, sub.purchaseToken, sub.purchaseTokenAndroid, sub.transactionId];
  return [...new Set(found.filter((item): item is string => typeof item === 'string' && item.length > 0).map((item) => `${Platform.OS}:${item}`))];
}

function planDocId(key: string) {
  return key.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 700);
}

/** The store receipt can belong to only one yard login. */
async function claimStorePlan(keys: string[], uid: string, claim: boolean): Promise<'mine' | 'other' | 'open'> {
  if (!keys.length || !uid) return 'open';
  let ownedHere = false;
  const open: string[] = [];
  for (const key of keys) {
    try {
      const snap = await getDoc(doc(db, 'storePlans', planDocId(key)));
      const owner = snap.get('ownerId');
      if (typeof owner === 'string' && owner && owner !== uid) {
        if (!claim) return 'other';
        try {
          await setDoc(doc(db, 'storePlans', planDocId(key)), { ownerId: uid, claimedAt: Date.now() }, { merge: true });
          ownedHere = true;
        } catch {
          return 'other';
        }
      } else if (owner === uid) {
        ownedHere = true;
      } else {
        open.push(key);
      }
    } catch {
      return 'open';
    }
  }
  if (!ownedHere && !claim) return 'open';
  for (const key of open) {
    try {
      await setDoc(doc(db, 'storePlans', planDocId(key)), { ownerId: uid, claimedAt: Date.now() }, { merge: true });
    } catch {
      return ownedHere ? 'mine' : 'open';
    }
  }
  return 'mine';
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

async function holdSmallerPlan(limit: number) {
  try {
    const uid = currentOwnerId();
    const vehicles = await getDocs(query(collection(db, 'vehicles'), where('ownerId', '==', uid)));
    if (vehicles.size > limit) await startDowngradeHold(limit);
  } catch {
    // The machine count is checked again on the plan screen.
  }
}

/** Save a plan the store changed. The same plan leaves the hold alone so the rentals screen does not jump. */
async function saveChangedPlan(limit: number) {
  const saved = await loadPlanLimit().catch(() => null);
  if (saved === limit) return;
  await savePlanLimit(limit);
  await holdSmallerPlan(limit);
}

async function thisPhonePays() {
  const store = await readBillingStore().catch(() => null);
  return (store === 'apple' && Platform.OS === 'ios') || (store === 'google' && Platform.OS === 'android');
}

async function endPaidPlan() {
  await savePlanLimit(null).catch(() => undefined);
  await clearLoginSubscription().catch(() => undefined);
  await clearBillingStore().catch(() => undefined);
}

export async function refreshSubscription(claim = false, purchasedProductId = ''): Promise<SubscriptionState> {
  const uid = currentOwnerId();
  const previous = await readCache();
  try {
    const active = await withTimeout((async () => {
      await initConnection();
      return getActiveSubscriptions(PLAN_IDS);
    })(), 8000);
    const found = pickInForce(active);
    let enriched: ActiveSubscription | undefined = found;
    try {
      enriched = await withTimeout(Promise.resolve(attachRenewal(found)), 3000) ?? found;
    } catch {
      enriched = found;
    }
    const subs = enriched ? active.map((item) => (item === found ? enriched ?? item : item)) : active;
    if (!uid) {
      const next = { active: false, limit: null, checkedAt: Date.now(), uid: '', fromStore: true as const };
      await writeCache({ active: false, limit: null, checkedAt: next.checkedAt, uid: '' });
      return next;
    }
    const current = pickInForce(subs);
    const known = subs.filter((item) => limitFor(item.productId));
    const latest = [...known].sort((a, b) => (b.transactionDate || 0) - (a.transactionDate || 0))[0];
    const forOwner = current || latest;
    const saved = await readNextPlan(uid);
    const bought = limitFor(purchasedProductId);
    const applyChoice = async (activeSub: ActiveSubscription | undefined) => {
      const chosen = decidePlanChange({
        now: Date.now(),
        uid,
        activeLimit: activeSub ? limitFor(activeSub.productId) : null,
        activeUntil: renewalMoment(activeSub),
        activeStarted: activeSub?.transactionDate || 0,
        bought,
        storeNext: (activeSub ? nextProductLimit(activeSub) : null) || await googleNextLimit().catch(() => null),
        saved,
      });
      const kept = await writeNextPlan(chosen.scheduled);
      const renewsAt = kept && !kept.applied && kept.until > Date.now() ? kept.until : chosen.renewsAt;
      return { ...chosen, renewsAt, scheduled: kept };
    };
    if (!forOwner) {
      const chosen = await applyChoice(undefined);
      if (!chosen.limit) {
        if (!claim && await thisPhonePays()) await endPaidPlan();
        else if (chosen.scheduled && chosen.scheduled.until > Date.now() && previous?.limit) {
          const next = { active: true, limit: previous.limit, checkedAt: Date.now(), uid, fromStore: true as const, renewsAt: chosen.renewsAt, pendingLimit: waitingLimit(previous.limit, chosen.scheduled) };
          await writeCache({ active: true, limit: previous.limit, checkedAt: next.checkedAt, uid });
          return next;
        }
        const next = { active: false, limit: null, checkedAt: Date.now(), uid, fromStore: true as const };
        await writeCache({ active: false, limit: null, checkedAt: next.checkedAt, uid });
        return next;
      }
      try {
        await saveChangedPlan(chosen.limit);
      } catch {
        // The machine count is checked again on the plan screen.
      }
      const until = chosen.scheduled?.endsAt && chosen.scheduled.endsAt > Date.now() ? chosen.scheduled.endsAt : Date.now() + 31 * DAY;
      await saveLoginSubscription(until, chosen.limit);
      const next = { active: true, limit: chosen.limit, checkedAt: Date.now(), uid, fromStore: true as const, renewsAt: chosen.renewsAt, pendingLimit: waitingLimit(chosen.limit, chosen.scheduled) };
      await writeCache({ active: true, limit: chosen.limit, checkedAt: next.checkedAt, uid });
      return next;
    }
    const tie = await receiptTie(uid, forOwner);
    if (tie !== 'mine') {
      if (tie === 'mismatch' && await thisPhonePays()) await endPaidPlan();
      const next = { active: false, limit: null, checkedAt: Date.now(), uid, fromStore: true as const, blocked: true, storeHasPlan: true };
      await writeCache({ active: false, limit: null, checkedAt: next.checkedAt, uid });
      return next;
    }
    const owner = await claimStorePlan(storeKeys(forOwner), uid, true);
    if (owner === 'other') {
      const next = { active: false, limit: null, checkedAt: Date.now(), uid, fromStore: true as const, blocked: true, storeHasPlan: true };
      await writeCache({ active: false, limit: null, checkedAt: next.checkedAt, uid });
      return next;
    }
    await writeStoreOwner(uid);
    const chosen = await applyChoice(current);
    const limit = chosen.limit;
    if (!limit) {
      if (chosen.scheduled && chosen.scheduled.until > Date.now() && previous?.limit) {
        const next = { active: true, limit: previous.limit, checkedAt: Date.now(), uid, fromStore: true as const, renewsAt: chosen.renewsAt, pendingLimit: waitingLimit(previous.limit, chosen.scheduled) };
        await writeCache({ active: true, limit: previous.limit, checkedAt: next.checkedAt, uid });
        return next;
      }
      const expired = known.length > 0 && known.every((item) => item.isActive === false || (expiresAt(item) > 0 && expiresAt(item) <= Date.now()));
      if (expired && !claim && await thisPhonePays()) await endPaidPlan();
      const next = { active: false, limit: null, checkedAt: Date.now(), uid, fromStore: true as const };
      await writeCache({ active: false, limit: null, checkedAt: next.checkedAt, uid });
      return next;
    }
    try {
      await saveChangedPlan(limit);
    } catch {
      // The machine count is checked again on the plan screen.
    }
    const storeUntil = current && expiresAt(current) > Date.now() ? expiresAt(current) : 0;
    const appliedUntil = chosen.scheduled?.applied && chosen.scheduled.endsAt > Date.now() ? chosen.scheduled.endsAt : 0;
    const until = Math.max(storeUntil, appliedUntil) || Date.now() + 31 * DAY;
    await saveLoginSubscription(until, limit);
    await saveBillingStore(Platform.OS === 'ios' ? 'apple' : 'google');
    await rememberTrialStart(forOwner.transactionDate || Date.now());
    const next = { active: true, limit, checkedAt: Date.now(), uid, fromStore: true as const, renewsAt: chosen.renewsAt, pendingLimit: waitingLimit(limit, chosen.scheduled) };
    await writeCache({ active: true, limit, checkedAt: next.checkedAt, uid });
    return next;
  } catch {
    if (uid && purchasedProductId) {
      const bought = limitFor(purchasedProductId);
      const currentLimit = isPlanSize(previous?.limit) ? previous.limit : await loadPlanLimit().catch(() => null);
      if (bought && currentLimit && bought < currentLimit) {
        const saved = await readNextPlan(uid).catch(() => null);
        const until = saved?.until && saved.until > Date.now() ? saved.until : 0;
        await writeNextPlan({ uid, limit: bought, until, applied: false, endsAt: 0 });
      }
    }
    if (previous?.uid === uid) {
      const pending = limitFor(purchasedProductId);
      const currentLimit = isPlanSize(previous.limit) ? previous.limit : null;
      return { ...previous, fromStore: false, pendingLimit: pending && currentLimit && pending < currentLimit ? pending : null };
    }
    return { active: false, limit: null, checkedAt: 0, uid: uid || '', fromStore: false };
  }
}

async function phoneOffline() {
  const state = await Promise.race([
    NetInfo.fetch().catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 700)),
  ]);
  if (!state || state.isConnected === false || state.isInternetReachable === false) return true;
  return false;
}

async function cachedPlanAllows(uid: string) {
  const cached = await readCache();
  if (cached?.uid === uid && cached.active) return true;
  return loginPlanAllows(await cachedLoginPlan());
}

export async function subscriptionAllowsNewRental() {
  if (await phoneOffline()) return cachedPlanAllows(currentOwnerId());
  try {
    const fresh = await withTimeout(refreshSubscription(false), 4000);
    if (fresh.active) return true;
    if (fresh.blocked) return loginPlanAllows(await readLoginPlan());
  } catch {
    return cachedPlanAllows(currentOwnerId());
  }
  const login = await readLoginPlan();
  return loginPlanAllows(login);
}

async function offerToken(productId: string, preferTrial: boolean) {
  const products = await fetchProducts({ skus: [productId], type: 'subs' });
  const product = (products || []).find((item) => item.id === productId) as ProductSubscription | undefined;
  const offers = product && 'subscriptionOffers' in product ? product.subscriptionOffers || [] : [];
  const trial = offers.find((offer) => offer.paymentMode === 'free-trial' && offer.offerTokenAndroid);
  const paid = offers.find((offer) => offer.paymentMode !== 'free-trial' && offer.offerTokenAndroid);
  if (preferTrial && trial?.offerTokenAndroid) return trial.offerTokenAndroid;
  return paid?.offerTokenAndroid || trial?.offerTokenAndroid || '';
}

async function currentAndroidPlan() {
  const active = await getActiveSubscriptions(PLAN_IDS);
  const current = pickInForce(active);
  const limit = current ? limitFor(current.productId) : null;
  if (!current || !limit) return null;
  return { productId: current.productId, limit, token: current.purchaseTokenAndroid || current.purchaseToken || '' };
}

async function currentStoreLimit() {
  const active = await getActiveSubscriptions(PLAN_IDS);
  const current = pickInForce(active);
  return current ? limitFor(current.productId) : null;
}

/** Finish a plan the store has purchased but not finished. A scheduled change is left alone. */
async function confirmPurchasedPlans() {
  await initConnection();
  if (Platform.OS === 'ios') {
    const pending = await getPendingTransactionsIOS();
    for (const purchase of pending) {
      if (!PLAN_IDS.includes(purchase.productId)) continue;
      if (purchase.purchaseState && purchase.purchaseState !== 'purchased') continue;
      await finishTransaction({ purchase, isConsumable: false });
    }
    return;
  }
  const purchases = await getAvailablePurchases({ alsoPublishToEventListenerIOS: false, onlyIncludeActiveItemsIOS: false });
  for (const purchase of purchases) {
    if (!PLAN_IDS.includes(purchase.productId)) continue;
    if (purchase.purchaseState !== 'purchased' || !('isAcknowledgedAndroid' in purchase) || purchase.isAcknowledgedAndroid !== false) continue;
    await finishTransaction({ purchase, isConsumable: false });
  }
}

export function purchasePlan(limit: 5 | 10 | 30) {
  const productId = PLANS.find((plan) => plan.limit === limit)?.id;
  if (!productId) return Promise.reject(new Error('That plan is not available.'));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let updated = { remove() {} };
    let failed = { remove() {} };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      updated.remove();
      failed.remove();
      if (error) reject(error);
      else resolve();
    };
    void (async () => {
      let before: PlanSize | null = null;
      const outcomeError = (state: SubscriptionState, storeConfirmedProduct: boolean) => {
        if (state.blocked) return new Error('This store account already pays for a different login.');
        const accepted = storeAcceptedChange({
          requested: limit,
          before,
          after: isPlanSize(state.limit) ? state.limit : null,
          renewsAt: state.renewsAt || 0,
          now: Date.now(),
          storeConfirmedProduct,
        });
        if (accepted) return undefined;
        if (before != null && limit > before) {
          return new Error('The store did not switch to the higher plan. Confirm the billing sheet. This login stays on the current plan until the store switches it.');
        }
        return new Error('The store did not activate this plan.');
      };
      const readOutcome = async (storeConfirmedProduct: boolean) => {
        const claimId = storeConfirmedProduct && before != null && limit < before ? productId : '';
        let state = await refreshSubscription(true, claimId);
        for (let attempt = 0; attempt < 3 && outcomeError(state, storeConfirmedProduct); attempt += 1) {
          await new Promise((resolveWait) => setTimeout(resolveWait, 700));
          state = await refreshSubscription(true, claimId);
        }
        return state;
      };
      try {
        const billingCode = await ensureBillingCode();
        await withTimeout(initConnection(), 8000);
        try {
          if (await storePaysForOtherLogin()) {
            finish(new Error('This store account already pays for a different login.'));
            return;
          }
        } catch {
          const saved = await readBillingStore().catch(() => null);
          const here = Platform.OS === 'ios' ? 'apple' : 'google';
          if (saved !== here) {
            finish(new Error('This store account already pays for a different login.'));
            return;
          }
        }
        try {
          await withTimeout(confirmPurchasedPlans(), 8000);
        } catch {
          finish(new Error('A purchase is still finishing. It has to finish before another plan can be bought.'));
          return;
        }
        before = await withTimeout(currentStoreLimit(), 8000).catch(() => null);
        const started = Date.now();
        updated = purchaseUpdatedListener((purchase) => {
          if (purchase.productId !== productId) return;
          const tag = purchaseAccountCode(purchase);
          if (tag && tag !== billingCode.trim().toLowerCase()) {
            void finishTransaction({ purchase, isConsumable: false }).catch(() => undefined);
            return;
          }
          const when = asMillis(Number(purchase.transactionDate || 0));
          if (when > 0 && when < started - 2000) {
            void finishTransaction({ purchase, isConsumable: false }).catch(() => undefined);
            return;
          }
          void finishTransaction({ purchase, isConsumable: false })
            .then(() => readOutcome(true))
            .then(async (state) => {
              if (!outcomeError(state, true)) await saveBillingStore(Platform.OS === 'ios' ? 'apple' : 'google').catch(() => undefined);
              finish(outcomeError(state, true));
            })
            .catch((error: unknown) => finish(error instanceof Error ? error : new Error('The subscription could not be saved.')));
        });
        failed = purchaseErrorListener((error) => {
          finish(new Error(isUserCancelledError(error) ? 'The purchase was canceled.' : error.message || 'The purchase did not finish.'));
        });
        const current = Platform.OS === 'android' ? await withTimeout(currentAndroidPlan(), 8000).catch(() => null) : null;
        const changing = Boolean(current && current.productId !== productId);
        if (changing && !current?.token) {
          finish(new Error('The current plan could not be found to change it.'));
          return;
        }
        const token = await withTimeout(offerToken(productId, !current), 8000);
        if (Platform.OS === 'android' && !token) {
          finish(new Error('This plan is not in Google Play yet. It has to be added there, with the 14-day free trial, before it can be purchased.'));
          return;
        }
        const purchaseCall = requestPurchase({
          type: 'subs',
          request: {
            apple: { sku: productId, appAccountToken: billingCode },
            google: {
              skus: [productId],
              obfuscatedAccountId: billingCode,
              subscriptionOffers: token ? [{ sku: productId, offerToken: token }] : undefined,
              purchaseToken: changing && current ? current.token : undefined,
              subscriptionProductReplacementParams: changing && current ? {
                oldProductId: current.productId,
                replacementMode: limit < current.limit ? 'deferred' : 'charge-prorated-price',
              } : undefined,
            },
          },
        });
        const lowering = before != null && limit < before;
        if (Platform.OS === 'android' && lowering) {
          let purchaseFailed: unknown;
          const settledCall = purchaseCall.then(() => 'done' as const, (error) => {
            purchaseFailed = error;
            return 'error' as const;
          });
          while (!settled) {
            const status = await Promise.race([
              settledCall,
              googleNextLimit().then(async (next) => {
                if (next === limit) return 'seen' as const;
                await new Promise((resolveWait) => setTimeout(resolveWait, 600));
                return 'wait' as const;
              }),
            ]);
            if (status === 'error') throw purchaseFailed;
            if (status === 'done' || status === 'seen') {
              const state = await readOutcome(true);
              if (!outcomeError(state, true)) await saveBillingStore('google').catch(() => undefined);
              finish(outcomeError(state, true));
              return;
            }
          }
        }
        await purchaseCall;
        if (settled) return;
        const downgrading = before != null && limit < before;
        const state = await readOutcome(downgrading);
        if (!outcomeError(state, downgrading)) await saveBillingStore(Platform.OS === 'ios' ? 'apple' : 'google').catch(() => undefined);
        finish(outcomeError(state, downgrading));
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
  const next = await refreshSubscription(true);
  if (next.blocked) throw new Error('This store account already pays for a different login.');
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

/** While this phone is open, confirm a plan the store is waiting on, then read the active product. */
export function watchStorePlan() {
  let checking = false;
  const look = () => {
    if (checking || !auth.currentUser) return;
    checking = true;
    void (async () => {
      const state = await Promise.race([
        NetInfo.fetch().catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 700)),
      ]);
      if (state?.isConnected === false) return;
      await confirmPurchasedPlans();
      await refreshSubscription(false);
    })().catch(() => undefined).finally(() => {
      checking = false;
    });
  };
  const updated = purchaseUpdatedListener((purchase) => {
    if (!PLAN_IDS.includes(purchase.productId) || !auth.currentUser) return;
    if (purchase.purchaseState && purchase.purchaseState !== 'purchased') return;
    if (Platform.OS === 'android' && 'isAcknowledgedAndroid' in purchase && purchase.isAcknowledgedAndroid === true) return;
    void finishTransaction({ purchase, isConsumable: false })
      .then(() => refreshSubscription(false))
      .catch(() => undefined);
  });
  look();
  const unsub = NetInfo.addEventListener((state) => {
    if (state.isConnected !== false) look();
  });
  const active = AppState.addEventListener('change', (next) => {
    if (next === 'active') look();
  });
  const pulse = setInterval(look, 20000);
  return () => {
    updated.remove();
    unsub();
    active.remove();
    clearInterval(pulse);
  };
}
