import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { collection, deleteField, doc, getDoc, getDocs, increment, onSnapshot, query, setDoc, updateDoc, where } from 'firebase/firestore';
import { db } from './firebase';
import { currentOwnerId } from './account';

export const PLAN_SIZES = [5, 10, 30] as const;

export type PlanAccount = { limit: number | null; hold: boolean; credits: number; subscribed: boolean };

export function readPlanLimit(value: unknown) {
  return value === 5 || value === 10 || value === 30 ? value : null;
}

export function machineOnPlan(vehicle: { onPlan?: boolean }) {
  return vehicle.onPlan !== false;
}

function accountFrom(data: Record<string, unknown> | undefined): PlanAccount {
  const credits = data?.reactivationCredits;
  const expiresAt = Number(data?.subscriptionExpiresAt || 0);
  return {
    limit: readPlanLimit(data?.planLimit),
    hold: data?.planHold === true,
    credits: typeof credits === 'number' && credits > 0 ? credits : 0,
    subscribed: data?.subscriptionActive === true && expiresAt > Date.now(),
  };
}

const PLAN_OVER_KEY = 'mrf-plan-over';

async function cachedOverPlan() {
  return (await AsyncStorage.getItem(PLAN_OVER_KEY).catch(() => null)) === '1';
}

export async function fleetOverPlan() {
  const uid = currentOwnerId();
  if (!uid) return false;
  const state = await NetInfo.fetch().catch(() => null);
  if (!state || state.isConnected === false) return cachedOverPlan();
  try {
    const over = await Promise.race([
      readFleetOverPlan(uid),
      new Promise<boolean>((_, reject) => setTimeout(() => reject(new Error('plan-check-timeout')), 2500)),
    ]);
    await AsyncStorage.setItem(PLAN_OVER_KEY, over ? '1' : '0').catch(() => undefined);
    return over;
  } catch {
    return cachedOverPlan();
  }
}

async function readFleetOverPlan(uid: string) {
  const snap = await getDoc(doc(db, 'accounts', uid));
  const plan = accountFrom(snap.data());
  if (!plan.limit || !plan.hold) return false;
  const vehicles = await getDocs(query(collection(db, 'vehicles'), where('ownerId', '==', uid)));
  if (vehicles.size <= plan.limit) {
    await clearPlanHold();
    return false;
  }
  return true;
}

export async function loadPlanLimit() {
  const uid = currentOwnerId();
  if (!uid) return null;
  const snap = await getDoc(doc(db, 'accounts', uid));
  return readPlanLimit(snap.data()?.planLimit);
}

export function watchPlanLimit(onChange: (limit: number | null) => void) {
  return watchPlanAccount((plan) => onChange(plan.limit));
}

export function watchPlanAccount(onChange: (plan: PlanAccount) => void) {
  const uid = currentOwnerId();
  if (!uid) {
    onChange({ limit: null, hold: false, credits: 0, subscribed: false });
    return () => undefined;
  }
  return onSnapshot(doc(db, 'accounts', uid), (snap) => {
    onChange(accountFrom(snap.data()));
  }, () => onChange({ limit: null, hold: false, credits: 0, subscribed: false }));
}

export async function savePlanLimit(limit: number | null) {
  const uid = currentOwnerId();
  if (!uid) throw new Error('Sign in first.');
  await setDoc(doc(db, 'accounts', uid), { ownerId: uid, planLimit: limit ?? 0, planHold: false }, { merge: true });
}

/** The smaller plan has started and the extra machines are still here. New rentals stop until they are deleted. */
export async function startDowngradeHold(limit: number) {
  const uid = currentOwnerId();
  if (!uid) throw new Error('Sign in first.');
  await setDoc(doc(db, 'accounts', uid), { ownerId: uid, planLimit: limit, planHold: true }, { merge: true });
}

export async function clearPlanHold() {
  const uid = currentOwnerId();
  if (!uid) return;
  await setDoc(doc(db, 'accounts', uid), { ownerId: uid, planHold: false }, { merge: true });
}

export async function savePlanChoices(items: { id: string; onPlan: boolean; planLock?: number | null }[]) {
  await Promise.all(items.map((item) => updateDoc(doc(db, 'vehicles', item.id), {
    onPlan: item.onPlan,
    planLock: item.planLock == null ? deleteField() : item.planLock,
  })));
}

export async function noteActiveMachineDeleted() {
  const uid = currentOwnerId();
  if (!uid) return;
  await setDoc(doc(db, 'accounts', uid), { ownerId: uid, reactivationCredits: increment(1) }, { merge: true });
}

export async function useReactivationCredits(count: number) {
  const uid = currentOwnerId();
  if (!uid || count <= 0) return;
  await setDoc(doc(db, 'accounts', uid), { ownerId: uid, reactivationCredits: increment(-count) }, { merge: true });
}
