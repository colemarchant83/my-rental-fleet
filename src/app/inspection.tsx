import { useEffect, useRef, useState } from 'react';
import { AppState, ScrollView, StyleSheet, Text, Platform } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { InspectionForm } from '../components/inspection-form';
import { emptySide, activeOpenRental, cacheOpenCheckoutMedia, loadCachedVehicles, loadRentals, mergeRentalLists, openRentalFor, saveCheckin, saveCheckout, savedOpenRentals, subscribeFleet, type InspectionSide } from '../fleet-store';
import { goBack } from '../components/back-link';
import { readInspectionDraft, removeInspectionDraft, writeInspectionDraft } from '../unsaved';
import { theme } from '../theme';

function draftKey(vehicleId: string, mode: string) {
  return `fleet-inspection-draft:${vehicleId}:${mode}`;
}

function rememberDraft(vehicleId: string, mode: string, renterName: string, side: InspectionSide, openId: string | null) {
  return writeInspectionDraft(draftKey(vehicleId, mode), JSON.stringify({ renterName, side, openId }));
}

export default function InspectionScreen() {
  const params = useLocalSearchParams<{ vehicleId?: string; type?: string }>();
  const vehicleId = params.vehicleId;
  const mode = params.type === 'checkin' ? 'checkin' : 'checkout';
  const router = useRouter();
  const [nickname, setNickname] = useState('');
  const [renterName, setRenterName] = useState('');
  const [side, setSide] = useState<InspectionSide>(emptySide());
  const [openId, setOpenId] = useState<string | null>(null);
  const [checkoutSide, setCheckoutSide] = useState<InspectionSide | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const sideRef = useRef(side);
  sideRef.current = side;
  const renterRef = useRef(renterName);
  renterRef.current = renterName;
  const openRef = useRef(openId);
  openRef.current = openId;
  const skipDraft = useRef(true);
  const saveTries = useRef(0);
  const savingHere = useRef(false);

  useEffect(() => {
    if (!vehicleId) {
      skipDraft.current = false;
      return;
    }
    let live = true;
    skipDraft.current = true;
    void (async () => {
      try {
        const raw = await readInspectionDraft(draftKey(vehicleId, mode));
        if (!live || !raw) return;
        const saved = JSON.parse(raw) as { renterName?: string; side?: InspectionSide; openId?: string };
        if (saved.side) setSide(saved.side);
        if (saved.renterName) setRenterName(saved.renterName);
        if (saved.openId) setOpenId(saved.openId);
      } catch {
        /* A bad draft should not block the inspection. */
      } finally {
        if (live) skipDraft.current = false;
      }
    })();
    return () => {
      live = false;
    };
  }, [vehicleId, mode]);

  useEffect(() => {
    if (mode !== 'checkin' || !vehicleId) return;
    let live = true;
    let sawOpen = false;
    const check = async () => {
      const local = mergeRentalLists(await loadRentals(), await savedOpenRentals()).filter((rental) => rental.vehicleId === vehicleId);
      if (!live || !local.length) return;
      if (activeOpenRental(local, vehicleId)) {
        sawOpen = true;
        return;
      }
      if (!sawOpen || savingHere.current) return;
      skipDraft.current = true;
      await removeInspectionDraft(draftKey(vehicleId, 'checkin'));
      if (live && !savingHere.current) goBack(router);
    };
    void check();
    const unsub = subscribeFleet(() => { void check(); });
    return () => {
      live = false;
      unsub();
    };
  }, [mode, vehicleId, router]);

  useEffect(() => {
    if (skipDraft.current || !vehicleId) return;
    void rememberDraft(vehicleId, mode, renterName, side, openId);
  }, [vehicleId, mode, renterName, side, openId]);

  useEffect(() => {
    if (!vehicleId) return;
    const flush = () => {
      if (skipDraft.current) return;
      void rememberDraft(vehicleId, mode, renterRef.current, sideRef.current, openRef.current);
    };
    const sub = AppState.addEventListener('change', (next) => {
      if (next !== 'active') flush();
    });
    return () => {
      flush();
      sub.remove();
    };
  }, [vehicleId, mode]);

  useEffect(() => {
    if (!vehicleId) return;
    void loadCachedVehicles().then((saved) => {
      const found = saved.find((item) => item.id === vehicleId);
      if (!found) return;
      setNickname(found.nickname || '');
      if (mode === 'checkin' && found.renterName) setRenterName((current) => current.trim() || found.renterName || '');
    });
    void getDoc(doc(db, 'vehicles', vehicleId)).then((snap) => {
      if (!snap.exists()) return;
      const data = snap.data();
      setNickname(String(data.nickname || ''));
      if (mode === 'checkin' && data.renterName) setRenterName((current) => current.trim() || String(data.renterName));
    }).catch(() => undefined);
    if (mode === 'checkin') {
      void (async () => {
        const rental = await openRentalFor(vehicleId);
        if (!rental) return;
        setOpenId(rental.localId);
        if (rental.renterName) setRenterName((current) => current.trim() || rental.renterName);
        setCheckoutSide(rental.checkout);
        await cacheOpenCheckoutMedia();
        const saved = await openRentalFor(vehicleId);
        if (saved?.checkout) setCheckoutSide(saved.checkout);
      })();
    }
  }, [vehicleId, mode]);

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    const warn = (event: BeforeUnloadEvent) => {
      if (saving) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [saving]);

  const save = async () => {
    if (!vehicleId) {
      setError('Missing machine');
      return;
    }
    if (!renterName.trim()) {
      setError('Enter the renter name');
      return;
    }
    if (!sideRef.current.miles.trim() && !sideRef.current.hours.trim()) {
      setError('Enter the miles or the engine hours before saving.');
      return;
    }
    const currentSide = sideRef.current;
    setSaving(true);
    savingHere.current = true;
    setError('');
    try {
      const openCard = (localId: string) => {
        router.replace({ pathname: '/rental-history', params: { localId } });
      };
      if (mode === 'checkout') {
        const rental = await saveCheckout(vehicleId, renterName, currentSide);
        skipDraft.current = true;
        await removeInspectionDraft(draftKey(vehicleId, mode));
        openCard(rental.localId);
        return;
      }
      const open = await openRentalFor(vehicleId);
      const localId = open?.localId || openId || '';
      if (!localId) {
        saveTries.current += 1;
        setError(`This return is still on this screen. Nothing was erased, and the machine is still out. This phone could not find the open rental card. Tap Save & mark returned again. Try ${saveTries.current}.`);
        savingHere.current = false;
        setSaving(false);
        return;
      }
      await saveCheckin(localId, currentSide);
      skipDraft.current = true;
      await removeInspectionDraft(draftKey(vehicleId, mode));
      openCard(localId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save');
      savingHere.current = false;
      setSaving(false);
    }
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Text style={styles.heading}>{mode === 'checkout' ? 'Pre-rental inspection' : 'Return inspection'}</Text>
      {nickname ? <Text style={styles.machine}>{nickname}</Text> : null}
      <InspectionForm
        mode={mode}
        renterName={renterName}
        renterLocked={mode === 'checkin' && !!openId}
        onRenterName={setRenterName}
        side={side}
        checkout={mode === 'checkin' ? checkoutSide ?? undefined : undefined}
        onChange={setSide}
        onSave={() => void save()}
        onCancel={() => {
          skipDraft.current = true;
          if (vehicleId) void removeInspectionDraft(draftKey(vehicleId, mode));
          goBack(router);
        }}
        saving={saving}
        error={error}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: theme.bg },
  content: { padding: 16, paddingBottom: 48 },
  heading: { fontSize: 28, fontWeight: '800', color: theme.text },
  machine: { color: theme.accent, fontWeight: '800', marginTop: 4, marginBottom: 8 },
});
