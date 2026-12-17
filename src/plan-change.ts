export type PlanSize = 5 | 10 | 30;

/** A smaller plan the store has confirmed but is not billing yet. */
export type ScheduledPlan = {
  uid: string;
  limit: PlanSize;
  /** When the store says the current product's period ends. 0 means the store has not given that time yet. */
  until: number;
  /** Kept so older saved records still load. A local timer never turns this on. */
  applied: boolean;
  /** Kept so older saved records still load. Unused while the store product is the plan in force. */
  endsAt: number;
};

export type PlanDecision = {
  limit: PlanSize | null;
  /** When the store's current period ends and a smaller product is waiting. 0 when nothing is waiting. */
  renewsAt: number;
  scheduled: ScheduledPlan | null;
};

/**
 * An upgrade counts only when the store's active plan is already the higher one.
 * A smaller plan counts when the store kept the current plan and scheduled the
 * change, or when the store already switched to it. Asking for a plan is not enough.
 */
export function storeAcceptedChange(input: {
  requested: PlanSize;
  before: PlanSize | null;
  after: PlanSize | null;
  renewsAt: number;
  now: number;
  storeConfirmedProduct: boolean;
}): boolean {
  const { requested, before, after, renewsAt, now, storeConfirmedProduct } = input;
  if (!after) return false;
  if (before == null || requested === before) return after === requested;
  if (requested > before) return after === requested;
  if (after === requested) return true;
  return after === before && (renewsAt > now || storeConfirmedProduct);
}

export function isPlanSize(value: unknown): value is PlanSize {
  return value === 5 || value === 10 || value === 30;
}

/** Keep the latest renewal time the store has reported. */
export function earlierSchedule(current: ScheduledPlan | null, incoming: ScheduledPlan | null): ScheduledPlan | null {
  if (!current) return incoming;
  if (!incoming) return current;
  if (current.uid !== incoming.uid) return incoming;
  if (incoming.until > 0) return incoming;
  if (current.until > 0 && current.limit === incoming.limit) return { ...incoming, until: current.until };
  return incoming;
}

/**
 * The plan in force is the product the store currently has active.
 * That is the product being billed. A smaller plan stays pending until
 * the store's active product changes to it.
 */
export function decidePlanChange(input: {
  now: number;
  uid: string;
  activeLimit: PlanSize | null;
  activeUntil: number;
  activeStarted: number;
  bought: PlanSize | null;
  storeNext: PlanSize | null;
  saved: ScheduledPlan | null;
}): PlanDecision {
  const saved = input.saved && input.saved.uid === input.uid && isPlanSize(input.saved.limit) ? input.saved : null;
  const { now, uid, activeLimit, activeUntil, bought, storeNext } = input;
  const stay = (limit: PlanSize | null, renewsAt = 0, scheduled: ScheduledPlan | null = null): PlanDecision => ({ limit, renewsAt, scheduled });

  if (bought && activeLimit && bought >= activeLimit) return stay(bought);
  if (bought && !activeLimit) {
    if (saved && saved.limit === bought && saved.until > now) return stay(null, saved.until, { ...saved, applied: false, endsAt: 0 });
    return stay(bought);
  }

  if (!activeLimit) return stay(null);

  const named = [bought, storeNext].find((size) => isPlanSize(size) && size < activeLimit) ?? null;
  const remembered = saved && saved.limit < activeLimit ? saved.limit : null;
  const pending = named ?? remembered;
  if (!isPlanSize(pending)) return stay(activeLimit);

  const storeRenewedHigher = !named && saved != null && saved.limit === pending && saved.until > 0 && saved.until <= now && activeUntil > saved.until;
  if (storeRenewedHigher) return stay(activeLimit);

  const until = activeUntil > now ? activeUntil : saved && saved.limit === pending && saved.until > now ? saved.until : 0;
  return stay(activeLimit, until, { uid, limit: pending, until, applied: false, endsAt: 0 });
}
