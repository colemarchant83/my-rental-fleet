export { PLANS, SUBSCRIBE_NOTE } from './billing-plans';

export async function refreshSubscription() {
  return { active: false, limit: null as number | null };
}

export async function subscriptionAllowsNewRental() {
  return false;
}

export async function purchasePlan(_limit: 5 | 10 | 30) {
  const { SUBSCRIBE_NOTE } = await import('./billing-plans');
  throw new Error(SUBSCRIBE_NOTE);
}

export async function restorePlan() {
  const { SUBSCRIBE_NOTE } = await import('./billing-plans');
  throw new Error(SUBSCRIBE_NOTE);
}

/** Unknown or active keeps the files. Only a store answer of not active can delete them. */
export async function trialFilesShouldBeDeleted() {
  return false;
}

export async function trialFileStart() {
  return 0;
}
