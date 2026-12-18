import { createElement, useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Platform, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { Pressable } from '@/components/pressable';
import { Image } from 'expo-image';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import * as ImagePicker from 'expo-image-picker';
import { doc, onSnapshot, updateDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { currentOwnerId } from '../account';
import { formatDay, formatStamp, isOutStatus, loadCachedVehicles, loadCovers, loadRentals, fetchOlderVehicleRentals, fetchOpenRentals, fetchVehicleRentals, forgetRentalsRemovedElsewhere, activeOpenRental, machineShowsOut, mergeRentalLists, openRentalFor, preferCurrentReturn, quietUploadError, rememberCover, rememberRentals, removeDeletedSavedCheckouts, rentalIsReturned, saveCachedVehicles, savedOpenRentals, settleVehicleRentalStatus, subscribeFleet, uploadWaitingNote, vehicleHistoryHasMore, vehicleIdLine, type CachedVehicle, type CoverPhoto, type LocalRental } from '../fleet-store';
import { useDisplayUri, warmDisplayUri } from '../media';
import { theme } from '../theme';
import { removeInspectionDraft, unsavedForVehicle, type UnsavedInspection } from '../unsaved';
import { fleetOverPlan } from '../plan';
import { newRentalBlockNote, SUBSCRIBE_NOTE, subscriptionAllowsNewRental } from '../billing';
import RentalHistory from './rental-history';

type Vehicle = CachedVehicle;

export default function VehicleDetail({ vehicleId }: { vehicleId?: string } = {}) {
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const paramId = Array.isArray(params.id) ? params.id[0] : params.id;
  const id = vehicleId || paramId;
  const router = useRouter();
  const { width } = useWindowDimensions();
  const desktop = Platform.OS === 'web' && width >= 900;
  const [vehicle, setVehicle] = useState<Vehicle | null>(null);
  const [missing, setMissing] = useState(false);
  const [rentals, setRentals] = useState<LocalRental[]>([]);
  const [cover, setCover] = useState<CoverPhoto | undefined>();
  const [editing, setEditing] = useState(false);
  const editingRef = useRef(false);
  const startingCheckout = useRef(false);
  const [nickname, setNickname] = useState('');
  const [nicknameError, setNicknameError] = useState('');
  const [showSpecs, setShowSpecs] = useState(false);
  const [facts, setFacts] = useState<VinFacts | null>(null);
  const [factsError, setFactsError] = useState('');
  const [factsLoading, setFactsLoading] = useState(false);
  const [returnNote, setReturnNote] = useState('');
  const [older, setOlder] = useState<LocalRental[]>([]);
  const [olderLoaded, setOlderLoaded] = useState(false);
  const [moreOnServer, setMoreOnServer] = useState(false);
  const [shownCount, setShownCount] = useState(20);
  const [unsaved, setUnsaved] = useState<UnsavedInspection[]>([]);
  const droppedReturn = useRef('');
  const seenOpen = useRef('');
  const [openRentalId, setOpenRentalId] = useState('');

  useFocusEffect(useCallback(() => {
    if (!id) return undefined;
    let live = true;
    void unsavedForVehicle(id).then((next) => {
      if (!live) return;
      setUnsaved(droppedReturn.current === id ? next.filter((item) => item.mode !== 'checkin') : next);
    });
    void fleetOverPlan().then((over) => {
      if (live && !over) setReturnNote((note) => note.includes('smaller plan') ? '' : note);
    });
    return () => {
      live = false;
    };
  }, [id]));


  useEffect(() => {
    if (!id) {
      setMissing(true);
      return;
    }
    let live = true;
    void loadCachedVehicles().then((saved) => {
      const found = saved.find((item) => item.id === id);
      if (!live || !found) return;
      setVehicle(found);
      if (!editingRef.current) setNickname(found.nickname || '');
      setMissing(false);
    });
    const unsub = onSnapshot(doc(db, 'vehicles', id), (snap) => {
      if (!snap.exists()) {
        if (snap.metadata.fromCache) return;
        setVehicle(null);
        setMissing(true);
        return;
      }
      const data = snap.data() as Omit<Vehicle, 'id'> & { ownerId?: string };
      if (data.ownerId && data.ownerId !== currentOwnerId()) {
        setVehicle(null);
        setMissing(true);
        return;
      }
      const next = { id: snap.id, ...data };
      setVehicle(next);
      if (!editingRef.current) setNickname(data.nickname || '');
      setMissing(false);
      void loadCachedVehicles().then((saved) => {
        const rest = saved.filter((item) => item.id !== next.id);
        return saveCachedVehicles([next, ...rest]);
      });
    }, () => {
      void loadCachedVehicles().then((saved) => {
        if (!live) return;
        if (!saved.some((item) => item.id === id)) setMissing(true);
      });
    });
    return () => {
      live = false;
      unsub();
    };
  }, [id]);

  useEffect(() => {
    let live = true;
    const refresh = () => {
      void (async () => {
        const local = mergeRentalLists(await loadRentals(), await savedOpenRentals()).filter((rental) => rental.vehicleId === id);
        if (!live) return;
        setRentals((current) => preferCurrentReturn(current, local));
        try {
          const remote = await fetchVehicleRentals(id, true);
          if (!live) return;
          if (remote.length) await forgetRentalsRemovedElsewhere(id, remote);
          if (!live) return;
          await rememberRentals(remote);
          if (!live) return;
          const openEverywhere = await fetchOpenRentals();
          if (openEverywhere) {
            await removeDeletedSavedCheckouts(openEverywhere);
            const openHere = openEverywhere.filter((rental) => rental.vehicleId === id);
            if (openHere.length) await rememberRentals(openHere);
          }
          if (!live) return;
          setRentals((await loadRentals()).filter((rental) => rental.vehicleId === id));
          setOlder((current) => current.length ? mergeRentalLists(current, remote) : remote);
          setMoreOnServer(vehicleHistoryHasMore(id));
        } catch {
          // Keep the cards already on this phone when the server cannot be reached.
        }
        if (live) setOlderLoaded(true);
      })();
      void loadCovers().then(async (all) => {
        const found = all.find((item) => item.vehicleId === id);
        if (found) await warmDisplayUri(found.localUri);
        if (live) setCover(found);
      });
    };
    refresh();
    const unsub = subscribeFleet(refresh);
    return () => {
      live = false;
      unsub();
    };
  }, [id]);

  useEffect(() => {
    setOpenRentalId('');
    setOlder([]);
    setOlderLoaded(false);
    setMoreOnServer(false);
    setShownCount(20);
  }, [id]);

  useEffect(() => {
    if (!showSpecs || !vehicle?.vin || facts) return;
    const compact = vehicle.vin.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(compact)) return;
    let live = true;
    setFactsLoading(true);
    setFactsError('');
    void lookupVin(vehicle.vin)
      .then((result) => {
        if (live) setFacts(result);
      })
      .catch(() => {
        if (live) setFactsError('Could not look up specs right now.');
      })
      .finally(() => {
        if (live) setFactsLoading(false);
      });
    return () => {
      live = false;
    };
  }, [showSpecs, vehicle?.vin, facts]);

  const combined = mergeRentalLists(rentals, older);
  const open = activeOpenRental(combined, id || '');
  const newestFirst = [...combined].sort((a, b) => {
    const aOpen = !rentalIsReturned(a);
    const bOpen = !rentalIsReturned(b);
    if (aOpen && !bOpen) return -1;
    if (bOpen && !aOpen) return 1;
    return (b.checkout?.savedAt ? Date.parse(b.checkout.savedAt) : b.createdAt || 0) - (a.checkout?.savedAt ? Date.parse(a.checkout.savedAt) : a.createdAt || 0);
  });
  const visibleRentals = newestFirst.slice(0, shownCount);
  const moreOnPhone = newestFirst.length > shownCount;
  const cardsKnown = rentals.length > 0 || olderLoaded;
  const out = cardsKnown ? machineShowsOut(vehicle, combined, id || '') : false;
  const shop = !out && (vehicle?.status === 'In the shop' || vehicle?.status === 'In Shop');

  useEffect(() => {
    if (!id || !cardsKnown) return;
    if (open?.localId) {
      if (seenOpen.current && seenOpen.current !== open.localId) droppedReturn.current = '';
      seenOpen.current = open.localId;
      return;
    }
    droppedReturn.current = id;
    void removeInspectionDraft(`fleet-inspection-draft:${id}:checkin`);
    setUnsaved((current) => current.filter((item) => item.mode !== 'checkin'));
  }, [id, cardsKnown, open?.localId]);
  const display = useDisplayUri(cover?.localUri, cover?.remoteUrl || vehicle?.photoUrl);

  useEffect(() => {
    if (!id || !olderLoaded || !vehicle || open) return;
    if (!isOutStatus(vehicle.status) && !vehicle.renterName) return;
    void settleVehicleRentalStatus(id, vehicle);
  }, [id, olderLoaded, open, vehicle]);

  const setStatus = async (status: string) => {
    if (!id) return;
    if (open && status !== 'Out on rent') return;
    if (!open && status === 'Out on rent') return;
    try {
      await updateDoc(doc(db, 'vehicles', id), { status });
    } catch {
      Alert.alert('Saved locally next time', 'The status could not reach the server. The inspection itself still saves on this phone.');
    }
  };

  const addCover = async () => {
    if (!id) return;
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.92 });
    if (result.canceled || !result.assets[0]) return;
    await rememberCover(id, result.assets[0].uri);
  };

  const saveNickname = async () => {
    const next = nickname.trim();
    if (!id || !next) {
      setNicknameError('Enter a nickname.');
      return;
    }
    try {
      await updateDoc(doc(db, 'vehicles', id), { nickname: next });
      setVehicle((current) => (current ? { ...current, nickname: next } : current));
      setNickname(next);
      setNicknameError('');
      editingRef.current = false;
      setEditing(false);
    } catch (err) {
      setNicknameError(err instanceof Error ? err.message : 'Could not save the nickname.');
    }
  };

  if (!vehicle) {
    return (
      <View style={styles.loading}>
        <Text style={styles.loadingTitle}>{missing ? 'Machine not found' : 'Loading rental files...'}</Text>
        {missing ? null : <Text style={styles.muted}>This machine is opening.</Text>}
      </View>
    );
  }

  if (desktop && openRentalId) {
    return <RentalHistory key={openRentalId} localId={openRentalId} onBack={() => setOpenRentalId('')} />;
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} removeClippedSubviews={false} keyboardShouldPersistTaps="handled" nestedScrollEnabled>
      <View collapsable={false}>
      {desktop && display.uri ? (
        <View style={styles.photoBlock}>
          {createElement('img', {
            key: display.attempt,
            src: display.uri,
            alt: '',
            onError: display.failRemote,
            style: { height: 280, width: 'auto', maxWidth: '100%', display: 'block', borderRadius: 16 },
          })}
          <Pressable style={styles.photoButton} onPress={() => void addCover()}>
            <Text style={styles.ghostText}>Change photo</Text>
          </Pressable>
        </View>
      ) : (
        <>
      {display.uri ? (
        <Image key={display.attempt} source={display.uri} style={styles.photo} contentFit="contain" onError={display.failRemote} />
      ) : (
        <View style={styles.placeholder}>
          <Text style={styles.muted}>No photo yet — add one so the crew can spot this machine at a glance.</Text>
        </View>
      )}
      <Pressable style={styles.ghost} onPress={() => void addCover()}>
        <Text style={styles.ghostText}>{display.uri ? 'Change photo' : 'Add photo'}</Text>
      </Pressable>
        </>
      )}
      {cover?.addedAt || vehicle.photoAddedAt ? <Text style={styles.specs}>Photo added {formatStamp(cover?.addedAt || vehicle.photoAddedAt)}</Text> : null}

      {vehicle.nickname && vehicle.yearMakeModel ? <Text style={styles.nickname}>{vehicle.yearMakeModel}</Text> : null}
      <Text style={styles.model}>{vehicle.nickname || vehicle.yearMakeModel || 'Untitled'}</Text>
      {vehicle.vin ? <Text style={styles.vin}>{vehicleIdLine(vehicle.vin)}</Text> : null}

      <View style={styles.markRow}>
        <View style={[styles.badge, out ? styles.badgeOut : shop ? styles.badgeShop : styles.badgeIn]}>
          <Text style={[styles.badgeText, shop && !out && styles.badgeShopText]}>{out ? 'Out on rent' : shop ? 'In the shop' : 'Available'}</Text>
        </View>
        {unsaved.length ? (
          <View style={styles.badgeUnsaved}>
            <Text style={styles.badgeUnsavedText}>Not saved</Text>
          </View>
        ) : null}
      </View>

      <View style={styles.statusRow}>
        {['Available', 'Out on rent', 'In the shop'].map((status) => {
          const current = out ? 'Out on rent' : shop ? 'In the shop' : 'Available';
          const selected = status === current;
          const shopSelected = selected && status === 'In the shop';
          const outSelected = selected && status === 'Out on rent';
          const inSelected = selected && status === 'Available';
          return (
            <Pressable key={status} style={[styles.statusBtn, selected && styles.statusOn, shopSelected && styles.statusShop, outSelected && styles.statusOut, inSelected && styles.statusIn]} onPress={() => void setStatus(status)}>
              <Text style={[styles.statusText, selected && styles.statusTextOn, shopSelected && styles.statusShopText]}>{status}</Text>
            </Pressable>
          );
        })}
      </View>

      <View style={styles.pair}>
        <Pressable style={styles.ghost} onPress={() => setShowSpecs((value) => !value)}><Text style={styles.ghostText}>Specs</Text></Pressable>
        <Pressable
          style={styles.ghost}
          onPress={() => {
            const next = !editing;
            editingRef.current = next;
            setNicknameError('');
            if (next) setNickname(vehicle.nickname || '');
            setEditing(next);
          }}
        >
          <Text style={styles.ghostText} numberOfLines={1} adjustsFontSizeToFit>{editing ? 'Cancel' : 'Edit Nickname'}</Text>
        </Pressable>
      </View>
      {showSpecs ? (
        <View style={styles.specCard}>
          {factsLoading ? <Text style={styles.specs}>Looking up this VIN...</Text> : null}
          {factsError ? <Text style={styles.specs}>{factsError}</Text> : null}
          {facts?.rows.map((row) => (
            <View key={row.label} style={styles.specRow}>
              <Text style={styles.specLabel}>{row.label}</Text>
              <Text style={styles.specValue}>{row.value}</Text>
            </View>
          ))}
          {!/^[A-HJ-NPR-Z0-9]{17}$/.test((vehicle.vin || '').toUpperCase().replace(/[^A-Z0-9]/g, '')) && !factsLoading ? <Text style={styles.specs}>{vehicle.vin ? 'Specs lookup is for a VIN. The hull number is saved on the card.' : vehicle.specs || 'Add a VIN to look up specs.'}</Text> : null}
        </View>
      ) : null}
      {editing ? (
        <View style={styles.specCard}>
          <Text style={styles.specLabel}>Nickname</Text>
          <TextInput
            style={styles.input}
            value={nickname}
            onChangeText={setNickname}
            placeholder="Nickname"
            placeholderTextColor={theme.muted}
            autoFocus
          />
          {nicknameError ? <Text style={styles.nicknameError}>{nicknameError}</Text> : null}
          <Pressable style={styles.save} onPress={() => void saveNickname()}><Text style={styles.saveText}>Save Nickname</Text></Pressable>
        </View>
      ) : null}

      <Text style={styles.section}>Rentals & inspections</Text>
      <View style={styles.keepNotice}>
        <Text style={styles.keepNoticeText}>Each machine keeps its last 50 rental cards, including the photos and videos. Nothing is kept longer than one year. When a 51st rental is saved, the oldest one is deleted. Save a card to files if you need to keep it.</Text>
      </View>
      {desktop ? null : (
      <Pressable
        style={styles.save}
        onPress={() => {
          if (!out) {
            if (startingCheckout.current) return;
            startingCheckout.current = true;
            const release = () => {
              startingCheckout.current = false;
            };
            const start = () => {
              setReturnNote('');
              router.push({ pathname: '/inspection', params: { vehicleId: id, type: 'checkout' } });
              setTimeout(release, 1500);
            };
            void subscriptionAllowsNewRental().then(async (allowed) => {
              if (!allowed) {
                setReturnNote(await newRentalBlockNote());
                release();
                return;
              }
              void fleetOverPlan().then((over) => {
                if (over) {
                  setReturnNote('Your smaller plan started before the extra machines were deleted. New rentals are stopped. You can still open old cards, save any you need, and check in a machine that is already out. Delete the extra machines or upgrade to a larger plan to start new rentals again. Deleting erases that machine\'s cards, photos, and video.');
                  release();
                  return;
                }
                start();
              }, () => start());
            }, () => {
              setReturnNote(SUBSCRIBE_NOTE);
              release();
            });
            return;
          }
          if (!id) return;
          const have = rentals.some((rental) => rental.vehicleId === id && !rentalIsReturned(rental));
          const go = (ok: boolean) => {
            if (!ok) {
              setReturnNote('This phone does not have that rental card yet. Open this machine once with service, then the return can be saved with no service.');
              return;
            }
            setReturnNote('');
            router.push({ pathname: '/inspection', params: { vehicleId: id, type: 'checkin' } });
          };
          if (have) {
            go(true);
            return;
          }
          void openRentalFor(id).then((rental) => go(!!rental));
        }}
      >
        <Text style={styles.saveText}>{out ? 'Start return inspection' : 'Start pre-rental inspection'}</Text>
      </Pressable>
      )}
      {returnNote ? <Text style={styles.nicknameError}>{returnNote}</Text> : null}
      {desktop ? null : unsaved.map((item) => (
        <Pressable key={item.mode} style={styles.folder} onPress={() => router.push({ pathname: '/inspection', params: { vehicleId: id, type: item.mode } })}>
          <View style={styles.folderTabUnsaved}>
            <Text style={styles.folderTabText} numberOfLines={1}>{item.renterName || 'Not saved'}</Text>
          </View>
          <View style={styles.folderBodyUnsaved}>
            <View style={styles.folderMeta}>
              <Text style={styles.specs}>{item.mode === 'checkin' ? 'Return inspection' : 'Pre-rental inspection'}</Text>
              <Text style={styles.unsavedLabel}>Not saved</Text>
            </View>
            <Text style={styles.link}>Open</Text>
          </View>
        </Pressable>
      ))}

      {!olderLoaded ? <Text style={styles.muted}>Loading rental files...</Text> : visibleRentals.length === 0 ? <Text style={styles.muted}>No rentals yet.</Text> : (
        <View collapsable={false}>
          {visibleRentals.map((rental) => (
            <Pressable key={rental.localId} style={styles.folder} collapsable={false} onPress={() => {
              if (desktop) {
                setOpenRentalId(rental.localId);
                return;
              }
              router.push({ pathname: '/rental-history', params: { localId: rental.localId } });
            }}>
              <View style={[styles.folderTab, !rentalIsReturned(rental) && styles.folderTabOpen]}>
                <Text style={styles.folderTabText} numberOfLines={1}>{rental.renterName || 'Renter'}</Text>
              </View>
              <View style={[styles.folderBody, !rentalIsReturned(rental) && styles.folderBodyOpen]}>
                <View style={styles.folderMeta}>
                  <Text style={styles.folderDates} numberOfLines={2}>
                    Out {formatDay(rental.checkout?.date)}
                    {rental.checkin ? ` · Back ${formatDay(rental.checkin.date)}` : ''}
                  </Text>
                  <Text style={styles.folderStatus}>{rentalIsReturned(rental) ? 'Returned' : 'Out'}</Text>
                </View>
                <Text style={styles.link}>Details</Text>
                {rental.sync !== 'synced' ? <Text style={styles.waiting} numberOfLines={8}>{rental.syncError && !quietUploadError(rental.syncError) ? rental.syncError : uploadWaitingNote}</Text> : null}
              </View>
            </Pressable>
          ))}
        </View>
      )}
      {moreOnPhone || moreOnServer ? (
        <Pressable
          style={styles.more}
          onPress={() => {
            const nextCount = shownCount + 20;
            setShownCount(nextCount);
            if (!id || !moreOnServer) return;
            void fetchOlderVehicleRentals(id).then(async (page) => {
              if (page.length) {
                await rememberRentals(page);
                setOlder((current) => mergeRentalLists(current, page));
              }
              setMoreOnServer(vehicleHistoryHasMore(id));
              setShownCount(nextCount);
            });
          }}
        >
          <Text style={styles.ghostText}>Show older rentals</Text>
        </Pressable>
      ) : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: theme.bg },
  loading: { flex: 1, backgroundColor: theme.bg, padding: 24, justifyContent: 'center' },
  loadingTitle: { color: theme.text, fontSize: 22, fontWeight: '800' },
  content: { padding: 16, paddingBottom: 48 },
  photo: { width: '100%', height: 220, borderRadius: 16, backgroundColor: theme.input },
  photoBlock: { alignSelf: 'center', maxWidth: '100%', width: 'fit-content' },
  photoButton: { borderWidth: 1, borderColor: theme.line, borderRadius: 12, paddingVertical: 10, alignItems: 'center', marginTop: 8, backgroundColor: theme.card },
  placeholder: { backgroundColor: theme.input, borderRadius: 16, padding: 18 },
  nickname: { color: theme.accent, fontWeight: '800', marginTop: 14, fontSize: 15 },
  nicknameError: { color: theme.danger, marginTop: 8 },
  model: { color: theme.text, fontSize: 28, fontWeight: '800', marginTop: 2 },
  specs: { color: theme.muted, marginTop: 6, lineHeight: 20 },
  specCard: { backgroundColor: theme.card, borderRadius: 16, borderWidth: 1, borderColor: theme.line, padding: 14, marginTop: 12 },
  specRow: { marginTop: 8 },
  specLabel: { color: theme.muted, fontSize: 12, fontWeight: '700' },
  specValue: { color: theme.text, fontSize: 15, fontWeight: '700', marginTop: 2 },
  vin: { alignSelf: 'flex-start', backgroundColor: theme.input, color: theme.text, overflow: 'hidden', borderRadius: 10, paddingHorizontal: 10, paddingVertical: 6, marginTop: 8 },
  muted: { color: theme.muted, marginTop: 12 },
  keepNotice: { backgroundColor: '#f4e7d6', borderRadius: 12, padding: 12, marginTop: 10 },
  keepNoticeText: { color: theme.ink, fontWeight: '700', lineHeight: 20 },
  badge: { alignSelf: 'flex-start', borderRadius: 14, paddingHorizontal: 12, paddingVertical: 6 },
  badgeUnsaved: { alignSelf: 'flex-start', backgroundColor: '#f6d36b', borderWidth: 2, borderColor: '#c2410c', borderRadius: 14, paddingHorizontal: 12, paddingVertical: 4 },
  badgeUnsavedText: { color: '#9a3412', fontWeight: '800' },
  badgeOff: { alignSelf: 'flex-start', backgroundColor: theme.card, borderWidth: 2, borderColor: '#9a3412', borderRadius: 14, paddingHorizontal: 12, paddingVertical: 4 },
  badgeOffText: { color: '#9a3412', fontWeight: '800' },
  markRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 12, alignSelf: 'flex-start' },
  badgeIn: { backgroundColor: theme.green },
  badgeShop: { backgroundColor: '#eab308' },
  badgeOut: { backgroundColor: theme.rent },
  badgeText: { color: theme.white, fontWeight: '700' },
  badgeShopText: { color: '#1c1917' },
  statusRow: { flexDirection: 'row', gap: 8, marginTop: 12 },
  statusBtn: { flex: 1, backgroundColor: theme.card, borderWidth: 1, borderColor: theme.line, borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
  statusOn: { backgroundColor: theme.ink, borderColor: theme.ink },
  statusIn: { backgroundColor: theme.green, borderColor: theme.green },
  statusOut: { backgroundColor: theme.rent, borderColor: theme.rent },
  statusShop: { backgroundColor: '#eab308', borderColor: '#eab308' },
  statusText: { color: theme.text, fontWeight: '700', fontSize: 12 },
  statusTextOn: { color: theme.white },
  statusShopText: { color: '#1c1917' },
  pair: { flexDirection: 'row', gap: 8, marginTop: 8 },
  ghost: { flex: 1, borderWidth: 1, borderColor: theme.line, borderRadius: 12, paddingVertical: 12, alignItems: 'center', marginTop: 10, backgroundColor: theme.card },
  ghostText: { color: theme.text, fontWeight: '700' },
  input: { backgroundColor: theme.input, borderRadius: 12, padding: 14, marginTop: 8, color: theme.text },
  section: { fontSize: 22, fontWeight: '800', color: theme.text, marginTop: 22 },
  save: { backgroundColor: theme.action, borderRadius: 14, paddingVertical: 16, alignItems: 'center', marginTop: 12 },
  saveText: { color: theme.ink, fontWeight: '800', fontSize: 16 },
  folder: { marginTop: 14 },
  folderSlot: { height: 146 },
  folderTab: { alignSelf: 'flex-start', maxWidth: '78%', marginBottom: -1, paddingHorizontal: 16, paddingTop: 8, paddingBottom: 8, borderTopLeftRadius: 12, borderTopRightRadius: 12, borderWidth: 1, borderBottomWidth: 0, backgroundColor: '#c4b49a', borderColor: '#b5a588' },
  folderTabOpen: { backgroundColor: '#7ea36a', borderColor: '#5d8648' },
  folderTabText: { color: theme.ink, fontWeight: '800', fontSize: 16 },
  folderTabUnsaved: { alignSelf: 'flex-start', maxWidth: '78%', marginBottom: -1, paddingHorizontal: 16, paddingTop: 8, paddingBottom: 8, borderTopLeftRadius: 12, borderTopRightRadius: 12, borderWidth: 1, borderBottomWidth: 0, backgroundColor: '#f6d36b', borderColor: '#c2410c' },
  folderBodyUnsaved: { backgroundColor: '#fff4dc', borderWidth: 1, borderColor: '#c2410c', borderTopRightRadius: 16, borderBottomLeftRadius: 16, borderBottomRightRadius: 16, padding: 14 },
  unsavedLabel: { color: theme.danger, fontWeight: '800', fontSize: 13 },
  folderBody: { backgroundColor: '#d5c7b0', borderWidth: 1, borderColor: '#b5a588', borderTopRightRadius: 16, borderBottomLeftRadius: 16, borderBottomRightRadius: 16, padding: 14 },
  folderBodyOpen: { backgroundColor: '#d3ebc4', borderColor: '#5d8648' },
  folderMeta: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 },
  folderDates: { flex: 1, flexShrink: 1, color: theme.muted, lineHeight: 20 },
  folderStatus: { flexShrink: 0, color: theme.ink, fontWeight: '800', fontSize: 13, marginTop: 2 },
  more: { borderWidth: 1, borderColor: theme.line, borderRadius: 14, paddingVertical: 14, alignItems: 'center', marginTop: 12, backgroundColor: theme.card },
  link: { color: theme.accent, fontWeight: '700', marginTop: 8, textAlign: 'right' },
  waiting: { color: theme.rent, marginTop: 6, fontSize: 13 },
});

type VinFacts = {
  rows: { label: string; value: string }[];
};

function field(row: Record<string, string>, key: string) {
  return String(row[key] || '').trim();
}

async function lookupVin(vin: string): Promise<VinFacts> {
  const response = await fetch(`https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/${encodeURIComponent(vin)}?format=json`);
  if (!response.ok) throw new Error('lookup failed');
  const data = (await response.json()) as { Results?: Record<string, string>[] };
  const row = data.Results?.[0] || {};
  const liters = Number(field(row, 'DisplacementL'));
  const engineSize = liters
    ? liters >= 1
      ? `${Math.round(liters * 10) / 10}L`
      : `${Math.round(Number(field(row, 'DisplacementCC')) || liters * 1000)} cc`
    : '';
  const engine = [engineSize, field(row, 'EngineCylinders') && `${field(row, 'EngineCylinders')}-cyl`, field(row, 'EngineHP') && `${field(row, 'EngineHP')} hp`, field(row, 'FuelTypePrimary'), field(row, 'EngineConfiguration')].filter(Boolean).join(' · ');
  const transmission = [field(row, 'TransmissionStyle'), field(row, 'TransmissionSpeeds') && `${field(row, 'TransmissionSpeeds')}-speed`].filter(Boolean).join(' · ');
  const built = [field(row, 'PlantCity'), field(row, 'PlantState'), field(row, 'PlantCountry')].filter(Boolean).join(', ');
  const rows = [
    ['Year', field(row, 'ModelYear')],
    ['Make', field(row, 'Make')],
    ['Model', [field(row, 'Model'), field(row, 'Series'), field(row, 'Trim')].filter(Boolean).join(' · ')],
    ['Body', field(row, 'BodyClass')],
    ['Engine', engine],
    ['Drive', field(row, 'DriveType')],
    ['Transmission', transmission],
    ['Weight class', field(row, 'GVWR')],
    ['Brakes', field(row, 'BrakeSystemType')],
    ['Built', built],
    ['Manufacturer', field(row, 'Manufacturer')],
  ].filter((item): item is [string, string] => Boolean(item[1])).map(([label, value]) => ({ label, value }));

  return { rows };
}
