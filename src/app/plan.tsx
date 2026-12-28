import { useEffect, useState } from 'react';
import { AppState, Linking, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Pressable } from '@/components/pressable';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { db } from '../firebase';
import { currentOwnerId } from '../account';
import { readBillingStore } from '../billing-account';
import { PLANS, purchasePlan, refreshSubscription, restorePlan, storePaysForOtherLogin, trialFileStart } from '../billing';
import { watchPlanLimit } from '../plan';
import { theme } from '../theme';

type Machine = { id: string; nickname?: string; yearMakeModel?: string };

export default function PlanScreen() {
  const [limit, setLimit] = useState<number | null>(null);
  const [pendingLimit, setPendingLimit] = useState<number | null>(null);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [usedTrial, setUsedTrial] = useState(false);
  const [tick, setTick] = useState(0);
  const [planKnown, setPlanKnown] = useState(false);
  const [otherPay, setOtherPay] = useState(false);

  useEffect(() => {
    const stop = watchPlanLimit((next) => {
      setLimit(next);
      setPlanKnown(true);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      if (timer) clearTimeout(timer);
      void refreshSubscription().then((state) => {
        const waiting = state.pendingLimit && state.limit && state.pendingLimit < state.limit ? state.pendingLimit : null;
        setPendingLimit((currentPending) => {
          if (waiting) return waiting;
          if (state.limit && currentPending && currentPending < state.limit) return currentPending;
          return null;
        });
        if (!state.renewsAt || state.renewsAt <= Date.now()) return;
        const delay = Math.min(state.renewsAt - Date.now() + 1500, 60 * 60 * 1000);
        timer = setTimeout(look, delay);
      }).catch(() => undefined);
    };
    look();
    const active = AppState.addEventListener('change', (next) => {
      if (next === 'active') look();
    });
    void trialFileStart().then((started) => setUsedTrial(started > 0)).catch(() => undefined);
    void getDocs(query(collection(db, 'vehicles'), where('ownerId', '==', currentOwnerId())))
      .then((snap) => setMachines(snap.docs.map((item) => ({ id: item.id, ...item.data() }) as Machine)))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Could not load machines'));
    return () => {
      stop();
      active.remove();
      if (timer) clearTimeout(timer);
    };
  }, [tick]);

  useEffect(() => {
    if (Platform.OS === 'web' || !planKnown || limit != null) {
      setOtherPay(false);
      return;
    }
    let stop = false;
    void (async () => {
      try {
        const savedStore = await readBillingStore();
        if (stop) return;
        if (savedStore) {
          setOtherPay(false);
          return;
        }
        const blocked = await storePaysForOtherLogin();
        if (!stop) setOtherPay(blocked);
      } catch {
        if (!stop) setOtherPay(false);
      }
    })();
    return () => {
      stop = true;
    };
  }, [planKnown, limit, tick]);

  const buy = async (size: 5 | 10 | 30) => {
    setBusy(true);
    setError('');
    setSaved('');
    const already = usedTrial || limit != null;
    const otherStore = 'This email already has a plan. It works on this phone. Buying here would start a second charge. Cancel the other store first if you want to switch.';
    try {
      if (Platform.OS !== 'web') {
        const savedStore = await readBillingStore();
        const here = Platform.OS === 'ios' ? 'apple' : 'google';
        if (savedStore && savedStore !== here) {
          setError(otherStore);
          return;
        }
        try {
          if (await storePaysForOtherLogin()) {
            setError('This store account already pays for a different login.');
            return;
          }
        } catch {
          if (savedStore !== here) {
            setError('This store account already pays for a different login.');
            return;
          }
        }
      }
      await purchasePlan(size);
      setUsedTrial(true);
      if (limit != null && size < limit) setPendingLimit(size);
      if (!(limit != null && size < limit)) {
        setSaved(already
          ? 'The store confirmed the change. The current plan above is the one this login will use. This does not start another free trial.'
          : 'The store confirmed the plan. The current plan above is the one this login will use. It includes a 14-day free trial. The store does not charge during those 14 days.');
      }
      setTick((value) => value + 1);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'The purchase did not finish.';
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  const restore = async () => {
    setBusy(true);
    setError('');
    setSaved('');
    try {
      await restorePlan();
      setSaved('The store plan is active on this phone.');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'The plan could not be restored.';
      if (message !== 'The store did not answer.') setError(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.title}>Plan</Text>
      <Text style={styles.body}>{limit || usedTrial
        ? 'A plan is billed by the App Store or Google Play, not by this app. Buy it on one phone. Every phone signed in to this same email can use it. Changing plans does not start another free trial. The one free trial is used the first time a plan is bought.'
        : 'A plan is billed by the App Store or Google Play, not by this app. Buy it on one phone. Every phone signed in to this same email can use it. A new subscription includes a 14-day free trial. The store does not charge during those 14 days. Unless you cancel at least 24 hours before the trial ends, the store starts the paid plan.'}</Text>
      {otherPay ? <Text style={styles.ownerNote}>If this phone already pays for another login, it cannot buy a new plan until that subscription is canceled.</Text> : null}
      <Text style={styles.current}>{limit ? `Current plan: up to ${limit} machines` : 'No plan yet'} · You have {machines.length}</Text>
      <View style={styles.row}>
        {PLANS.map((plan) => (
          <Pressable key={plan.limit} style={[styles.choice, limit === plan.limit && styles.choiceOn]} disabled={busy} onPress={() => void buy(plan.limit)}>
            <Text style={styles.choiceText}>Up to {plan.limit} machines</Text>
            <Text style={styles.price}>{plan.price}/month</Text>
            {limit || usedTrial ? null : <Text style={styles.trial}>14-day free trial</Text>}
            {pendingLimit === plan.limit && limit ? <Text style={styles.pending}>Purchase confirmed. This plan starts at renewal. This login stays on {limit} until then.</Text> : null}
          </Pressable>
        ))}
      </View>
      <Pressable style={styles.restore} disabled={busy} onPress={() => void restore()}>
        <Text style={styles.restoreText}>Restore a plan bought on this store</Text>
      </Pressable>
      {Platform.OS === 'ios' ? (
        <Pressable style={styles.restore} disabled={busy} onPress={() => void Linking.openURL('https://apps.apple.com/account/subscriptions')}>
          <Text style={styles.restoreText}>Manage subscriptions</Text>
        </Pressable>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {saved ? <Text style={styles.saved}>{saved}</Text> : null}
      {limit && machines.length > limit ? (
        <Text style={styles.error}>This plan covers {limit} machines. You have {machines.length}. Delete the extra machines or move to a larger plan. New rentals stop while the extra machines are still here. You can still open old cards, save any you need, and check in a machine that is already out.</Text>
      ) : null}
      <Text style={styles.changeNote}>Moving to a lower plan keeps the higher plan until the billing period renews. Moving to a higher plan starts that plan right away.</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: theme.bg },
  content: { padding: 22, paddingBottom: 48, maxWidth: 640, width: '100%', alignSelf: 'center' },
  title: { color: theme.text, fontSize: 32, fontWeight: '800' },
  current: { color: theme.text, fontWeight: '800', marginTop: 16 },
  body: { color: theme.muted, fontSize: 16, lineHeight: 22, marginTop: 8 },
  ownerNote: { color: theme.text, fontWeight: '800', marginTop: 12, lineHeight: 22 },
  row: { gap: 8, marginTop: 14 },
  choice: { backgroundColor: theme.card, borderWidth: 1, borderColor: theme.line, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12 },
  choiceOn: { borderColor: theme.accent, borderWidth: 2 },
  choiceText: { color: theme.text, fontWeight: '800', fontSize: 18 },
  price: { color: theme.text, marginTop: 4 },
  trial: { color: theme.muted, marginTop: 2 },
  pending: { color: theme.text, marginTop: 8, lineHeight: 20 },
  restore: { marginTop: 14, alignSelf: 'flex-start' },
  restoreText: { color: theme.action, fontWeight: '800' },
  changeNote: { color: theme.text, fontWeight: '800', marginTop: 22, lineHeight: 22 },
  error: { color: theme.danger, marginTop: 14, lineHeight: 20 },
  saved: { color: theme.text, marginTop: 14, lineHeight: 20 },
});
