import { cachedLoginPlan, loginPlanAllows, readLoginPlan } from './billing-account';

export { PLANS, SUBSCRIBE_NOTE } from './billing-plans';
export { newRentalBlockNote } from './billing-account';

export async function refreshSubscription() {
  return { active: false, limit: null as number | null, renewsAt: 0, pendingLimit: null as number | null };
}

export async function subscriptionAllowsNewRental() {
  const local = await cachedLoginPlan();
  if (loginPlanAllows(local)) return true;
  const login = await readLoginPlan();
  return loginPlanAllows(login);
}

export async function purchasePlan(_limit: 5 | 10 | 30) {
  const { SUBSCRIBE_NOTE } = await import('./billing-plans');
  throw new Error(SUBSCRIBE_NOTE);
}

export async function storeIsBilling() {
  return false;
}

export async function storePaysForOtherLogin() {
  return false;
}

export async function restorePlan() {
  if (await subscriptionAllowsNewRental()) return;
  const { SUBSCRIBE_NOTE } = await import('./billing-plans');
  throw new Error(SUBSCRIBE_NOTE);
}

export function watchStorePlan() {
  return () => undefined;
}

/** Unknown or active keeps the files. Only a store answer of not active can delete them. */
export async function trialFilesShouldBeDeleted() {
  return false;
}

export async function trialFileStart() {
  return 0;
}
