import { createElement, createContext, useContext, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Image, Modal, Platform, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { Pressable } from '@/components/pressable';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { ZoomModal } from '../components/zoom-modal';
import { VideoPreview } from '../components/inspection-form';
import { useDisplayUri, useCardThumb } from '../media';
import { SPOTS, clocksDisagree, deleteRental, fetchRentalByLocalId, formatDay, formatStamp, loadCachedVehicles, loadRentals, rentalByLocalId, rentalIsReturned, returnFuelIsLower, subscribeFleet, type InspectionSide, type LocalRental } from '../fleet-store';
import { buildRentalCard, deliverRentalFile, saveRentalOnPhone } from '../save-card';
import { cardReadyToShare, handOffShareLink, publishShareLink } from '../share-link';
import { theme } from '../theme';

function cancelled(error: unknown) {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: string }).code ?? '';
  return error.name === 'AbortError' || code === 'ERR_CANCELED' || /cancel/i.test(error.message);
}

type CardPace = {
  contentRef: RefObject<View | null>;
  scrollY: { current: number };
  viewH: { current: number };
  subscribe: (fn: () => void) => () => void;
};

const CardPaceContext = createContext<CardPace | null>(null);
type RemotePhoto = string | { url?: string; addedAt?: string; serverAddedAt?: string; sha256?: string };
type RemoteSpot = { status?: string; note?: string; notedAt?: string; photos?: RemotePhoto[] };

function cardStamp(rental: LocalRental) {
  const side = (value?: InspectionSide) => {
    if (!value) return '';
    const photos = SPOTS.map((spot) => (value.spots[spot.id]?.photos || []).map((photo) => photo.remoteUrl || photo.localUri).join(',')).join(';');
    return [value.fuel, value.miles, value.hours, value.notes, value.videoUrl || value.videoUri, photos].join('|');
  };
  return [rental.localId, rental.remoteId, rental.status, rental.renterName, rental.sync, side(rental.checkout), side(rental.checkin)].join('~');
}

export default function RentalHistory({ localId: localIdProp, onBack }: { localId?: string; onBack?: () => void } = {}) {
  const params = useLocalSearchParams<{ localId?: string | string[]; id?: string | string[] }>();
  const paramLocalId = Array.isArray(params.localId) ? params.localId[0] : params.localId;
  const localId = localIdProp || paramLocalId;
  const remoteId = Array.isArray(params.id) ? params.id[0] : params.id;
  const router = useRouter();
  const { width } = useWindowDimensions();
  const desktop = Platform.OS === 'web' && width >= 900;
  const [rental, setRental] = useState<LocalRental | null>(null);
  const [zoom, setZoom] = useState<string | null>(null);
  const [warned, setWarned] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveReady, setSaveReady] = useState(false);
  const [saveUrl, setSaveUrl] = useState('');
  const saveUrlRef = useRef('');
  useEffect(() => () => {
    if (saveUrlRef.current) URL.revokeObjectURL(saveUrlRef.current);
  }, []);
  const [saveNote, setSaveNote] = useState('');
  const [linking, setLinking] = useState(false);
  const [linkNote, setLinkNote] = useState('');
  const pendingDelete = useRef<LocalRental | null>(null);
  const missingNote = useRef('');

  useEffect(() => {
    if (!deleting || !pendingDelete.current) return;
    const target = pendingDelete.current;
    const timer = setTimeout(() => {
      void deleteRental(target)
        .then(() => {
          if (onBack) onBack();
          else router.replace({ pathname: '/vehicle', params: { id: target.vehicleId } });
        })
        .catch((error: unknown) => {
          pendingDelete.current = null;
          setDeleting(false);
          const message = error instanceof Error ? error.message : '';
          setDeleteError(/load failed|failed to fetch|network/i.test(message)
            ? 'This rental was not deleted. The phone could not reach storage. Check the connection and try again.'
            : message || 'Could not delete the stored photo.');
        });
    }, 500);
    return () => clearTimeout(timer);
  }, [deleting]);
  const [gaveUp, setGaveUp] = useState(false);
  const builtFile = useRef<File | null>(null);
  const openedVehicle = useRef('');
  const shown = useRef<LocalRental | null>(null);
  const contentRef = useRef<View>(null);
  const scrollY = useRef(0);
  const viewH = useRef(800);
  const scrollListeners = useRef(new Set<() => void>());
  const pace = useMemo<CardPace>(() => ({
    contentRef,
    scrollY,
    viewH,
    subscribe: (fn) => {
      scrollListeners.current.add(fn);
      return () => {
        scrollListeners.current.delete(fn);
      };
    },
  }), []);
  const tellScroll = () => scrollListeners.current.forEach((fn) => fn());

  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      if (live) setGaveUp(true);
    }, 8000);
    const refresh = async () => {
      const show = (next: LocalRental | null) => {
        if (next) setGaveUp(false);
        setRental((current) => {
          if (!next) return current;
          if (current && cardStamp(current) === cardStamp(next)) return current;
          return next;
        });
      };
      if (localId) {
        const found = await rentalByLocalId(localId);
        if (!live) return;
        if (found) {
          openedVehicle.current = found.vehicleId;
          shown.current = found;
          show(found);
          const remote = await fetchRentalByLocalId(localId).catch(() => undefined);
          if (!live) return;
          if (remote) {
            const merged = withRemoteMedia(found, remote);
            shown.current = merged;
            show(merged);
          }
          return;
        }
        if (shown.current && (shown.current.localId === localId || shown.current.remoteId === localId)) return;
        const remote = await fetchRentalByLocalId(localId).catch(() => undefined);
        const stored = remote || await Promise.race([
          getDoc(doc(db, 'rentals', localId)).then((snap) => (snap.exists() ? fromRemote(localId, snap.data() as Record<string, unknown>) : undefined)).catch(() => undefined),
          new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 12000)),
        ]);
        if (!live) return;
        if (stored) {
          openedVehicle.current = stored.vehicleId;
          shown.current = stored;
          show(stored);
          return;
        }
        setGaveUp(true);
        if (openedVehicle.current) {
          if (onBack) onBack();
          else router.replace({ pathname: '/vehicle', params: { id: openedVehicle.current } });
        }
        return;
      }
      if (!remoteId) {
        setGaveUp(true);
        return;
      }
      const local = (await loadRentals()).find((item) => item.remoteId === remoteId);
      if (!live) return;
      if (local) {
        show(local);
        return;
      }
      const snap = await Promise.race([
        getDoc(doc(db, 'rentals', remoteId)).catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 12000)),
      ]);
      if (!live || !snap?.exists()) {
        setGaveUp(true);
        return;
      }
      show(fromRemote(remoteId, snap.data() as Record<string, unknown>));
    };
    void refresh();
    const unsub = subscribeFleet(() => void refresh());
    return () => {
      live = false;
      clearTimeout(timer);
      unsub();
    };
  }, [localId, remoteId, router]);

  if (!rental) {
    return (
      <View style={styles.loading}>
        <Text style={styles.loadingTitle}>{gaveUp ? 'This rental did not open.' : 'Loading rental files...'}</Text>
        <Text style={styles.muted}>{gaveUp ? 'Go back and open the machine. If the save finished, the inspection is on that machine.' : 'This rental is opening.'}</Text>
      </View>
    );
  }

  return (
    <CardPaceContext.Provider value={pace}>
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      scrollEventThrottle={100}
      onLayout={(event) => {
        viewH.current = event.nativeEvent.layout.height;
        tellScroll();
      }}
      onScroll={(event) => {
        scrollY.current = event.nativeEvent.contentOffset.y;
        tellScroll();
      }}
      removeClippedSubviews={false}
    >
      <View ref={contentRef} collapsable={false}>
      {onBack ? (
        <Pressable onPress={onBack} hitSlop={10}>
          <Text style={styles.back}>‹ Back</Text>
        </Pressable>
      ) : null}
      <View style={styles.titleRow}>
        <Text style={styles.renter}>{rental.renterName || 'Renter'}</Text>
        <View style={[styles.pill, rentalIsReturned(rental) ? null : styles.pillOut]}><Text style={[styles.pillText, rentalIsReturned(rental) ? null : styles.pillOutText]}>{rentalIsReturned(rental) ? 'Returned' : 'Out on rent'}</Text></View>
      </View>
      <Text style={styles.muted}>
        Out {formatDay(rental.checkout?.date)}
        {rental.checkin ? ` · Back ${formatDay(rental.checkin.date)}` : ''}
      </Text>
      {rental.checkout.savedAt ? <Text style={styles.stampLine}>Checkout recorded on this phone {formatStamp(rental.checkout.savedAt)}</Text> : null}
      {rental.checkout.serverSavedAt ? <Text style={styles.stampLine}>Server time {formatStamp(rental.checkout.serverSavedAt)}</Text> : null}
      {clocksDisagree(rental.checkout.savedAt, rental.checkout.serverSavedAt) ? <Text style={styles.mismatch}>Phone time does not match the server. Inspection may have been done offline.</Text> : null}
      {rental.checkin?.savedAt ? <Text style={styles.stampLine}>Return recorded on this phone {formatStamp(rental.checkin.savedAt)}</Text> : null}
      {rental.checkin?.serverSavedAt ? <Text style={styles.stampLine}>Server time {formatStamp(rental.checkin.serverSavedAt)}</Text> : null}
      {rental.checkin && clocksDisagree(rental.checkin.savedAt, rental.checkin.serverSavedAt) ? <Text style={styles.mismatch}>Phone time does not match the server. Inspection may have been done offline.</Text> : null}
      {rental.sync !== 'synced' ? (
        <Text style={styles.waiting}>
          {rental.syncError && !/expo-file-system|native dependencies|Could not read the saved photo|client is offline|Failed to get document|does not exist|uploadAsync|no such file/i.test(rental.syncError)
            ? rental.syncError
            : 'Files are saved on this phone. This notice goes away when the photos and video are uploaded to storage. If this was done offline, the upload happens when the internet connection is back.'}
        </Text>
      ) : rental.syncError ? <Text style={styles.waiting}>{rental.syncError}</Text> : null}
      <View style={styles.actionRow}>
        <View style={styles.actionSlot}>
          {Platform.OS === 'web' && saveReady && saveUrl ? (
            createElement(
              'a',
              {
                href: saveUrl,
                download: builtFile.current?.name || 'rental-card.zip',
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  minHeight: 48,
                  backgroundColor: theme.text,
                  color: theme.white,
                  borderRadius: 12,
                  padding: '12px 8px',
                  textAlign: 'center',
                  fontWeight: 800,
                  textDecoration: 'none',
                },
                onClick: () => setSaveNote(`${missingNote.current.trim()} The file is going to your Downloads folder.`.trim()),
              },
              'Ready. Tap to save',
            )
          ) : (
            <Pressable
              style={[styles.save, saving && styles.saveWaiting]}
              disabled={saving}
              onPress={() => {
                if (builtFile.current) {
                  void deliverRentalFile(builtFile.current).then((method) => {
                    if (method === 'cancelled') return;
                    setSaveReady(false);
                    setSaveNote(missingNote.current.trim());
                  });
                  return;
                }
                setSaving(true);
                setSaveReady(false);
                setSaveUrl('');
                setSaveNote('');
                if (Platform.OS !== 'web') {
                  void saveRentalOnPhone(rental)
                    .then(({ missing }) => {
                      setSaveNote(missing.length ? 'Some files could not be included because they are not on this phone right now.' : 'Saved to the folder you picked.');
                    })
                    .catch((error: unknown) => {
                      if (cancelled(error)) return;
                      setSaveNote(error instanceof Error ? error.message : 'Could not save this card.');
                    })
                    .finally(() => setSaving(false));
                  return;
                }
                void buildRentalCard(rental)
                  .then(({ file, missing }) => {
                    builtFile.current = file;
                    missingNote.current = missing.length ? 'Some files could not be included because they are not on this phone right now.' : '';
                    if (Platform.OS === 'web') {
                      const url = URL.createObjectURL(file);
                      if (saveUrlRef.current) URL.revokeObjectURL(saveUrlRef.current);
                      saveUrlRef.current = url;
                      setSaveUrl(url);
                      setSaveReady(true);
                      setSaveNote('Tap again to save it to your Downloads folder.');
                      return;
                    }
                    return deliverRentalFile(file).then((method) => {
                      if (method === 'cancelled') return;
                      setSaveNote(missingNote.current.trim());
                    });
                  })
                  .catch((error: unknown) => {
                    if (cancelled(error)) return;
                    setSaveNote(error instanceof Error ? error.message : 'Could not save this card.');
                  })
                  .finally(() => setSaving(false));
              }}
            >
              <Text style={styles.saveText}>{saving ? 'Preparing...' : 'Save to files'}</Text>
            </Pressable>
          )}
        </View>
        <View style={styles.actionSlot}>
          <Pressable
            style={[styles.link, linking && styles.saveWaiting]}
            disabled={linking}
            onPress={() => {
              if (!rental) return;
              if (!cardReadyToShare(rental)) {
                setLinkNote('Wait until the photos and video finish uploading. Then this link can include them.');
                return;
              }
              setLinking(true);
              setLinkNote('');
              void loadCachedVehicles()
                .then((vehicles) => {
                  const machine = vehicles.find((item) => item.id === rental.vehicleId);
                  return publishShareLink(rental, machine);
                })
                .then(async (url) => {
                  if (await handOffShareLink(url, `${rental.renterName || 'Rental'} card`, 'Open this link to view the rental card and save the photos and video.')) return;
                  if (desktop && typeof window !== 'undefined') {
                    const subject = encodeURIComponent(`${rental.renterName || 'Rental'} card`);
                    const body = encodeURIComponent(`Open this link to view the rental card and save the photos and video.\n\n${url}`);
                    window.location.href = `mailto:?subject=${subject}&body=${body}`;
                    return;
                  }
                  if (typeof navigator !== 'undefined' && navigator.share) {
                    await navigator.share({
                      title: `${rental.renterName || 'Rental'} card`,
                      text: 'Open this link to view the rental card and save the photos and video.',
                      url,
                    });
                    return;
                  }
                  setLinkNote(url);
                })
                .catch((error: unknown) => {
                  if (error instanceof Error && error.name === 'AbortError') return;
                  setLinkNote(error instanceof Error ? error.message : 'Could not make the link.');
                })
                .finally(() => setLinking(false));
            }}
          >
            <Text style={styles.linkText}>{linking ? 'Making the link...' : desktop ? 'Email' : 'Text or email'}</Text>
          </Pressable>
        </View>
      </View>
      {saveNote ? <Text style={styles.help}>{saveNote}</Text> : null}
      {linkNote ? <Text style={styles.help}>{linkNote}</Text> : null}
      {rentalIsReturned(rental) || desktop ? null : (
        <Pressable
          style={styles.checkin}
          onPress={() => router.push({ pathname: '/inspection', params: { vehicleId: rental.vehicleId, type: 'checkin' } })}
        >
          <Text style={styles.checkinText}>Start return inspection</Text>
        </Pressable>
      )}

      {desktop && (rental.checkout.videoUri || rental.checkout.videoUrl || rental.checkin?.videoUri || rental.checkin?.videoUrl) ? (
        <View style={styles.compare}>
          <VideoColumn
            title="Check out"
            addedAt={rental.checkout.videoAddedAt}
            sha={rental.checkout.videoSha256}
            serverAt={rental.checkout.videoServerAddedAt || receivedIso(rental.serverReceivedAt)}
            uri={deleting ? undefined : rental.checkout.videoUri || rental.checkout.videoUrl}
          />
          <VideoColumn
            title="Check in"
            addedAt={rental.checkin?.videoAddedAt}
            sha={rental.checkin?.videoSha256}
            serverAt={rental.checkin?.videoServerAddedAt || (rental.checkin ? receivedIso(rental.serverReceivedAt) : undefined)}
            uri={deleting ? undefined : rental.checkin?.videoUri || rental.checkin?.videoUrl}
          />
        </View>
      ) : (
        <>
      {rental.checkout.videoUri || rental.checkout.videoUrl ? (
        <View>
          <Text style={styles.videoTitle}>Check out</Text>
          <Text style={styles.stampLine}>{formatStamp(rental.checkout.videoAddedAt)}{rental.checkout.videoSha256 ? ` · File ${rental.checkout.videoSha256.slice(0, 8)}` : ''}</Text>
          {rental.checkout.videoServerAddedAt || rental.serverReceivedAt ? <Text style={styles.stampLine}>Server received this video {formatStamp(rental.checkout.videoServerAddedAt || receivedIso(rental.serverReceivedAt) || '')}</Text> : null}
          {deleting ? null : <VideoPreview uri={rental.checkout.videoUri || rental.checkout.videoUrl} />}
        </View>
      ) : null}
      {rental.checkin?.videoUri || rental.checkin?.videoUrl ? (
        <View>
          <Text style={styles.videoTitle}>Check in</Text>
          <Text style={styles.stampLine}>{formatStamp(rental.checkin.videoAddedAt)}{rental.checkin.videoSha256 ? ` · File ${rental.checkin.videoSha256.slice(0, 8)}` : ''}</Text>
          {rental.checkin.videoServerAddedAt || rental.serverReceivedAt ? <Text style={styles.stampLine}>Server received this video {formatStamp(rental.checkin.videoServerAddedAt || receivedIso(rental.serverReceivedAt) || '')}</Text> : null}
          {deleting ? null : <VideoPreview uri={rental.checkin.videoUri || rental.checkin.videoUrl} />}
        </View>
      ) : null}
        </>
      )}

      <View style={styles.readings}>
        <View style={styles.compare}>
          <Text style={[styles.sideLabel, styles.sideCol]}>Check out</Text>
          <Text style={[styles.sideLabel, styles.sideCol]}>Check in</Text>
        </View>
        <Reading outLabel="Fuel out" inLabel="Fuel in" out={rental.checkout.fuel} back={rental.checkin?.fuel} returned={!!rental.checkin} low={returnFuelIsLower(rental.checkout.fuel, rental.checkin?.fuel)} />
        <Reading outLabel="Miles out" inLabel="Miles in" out={rental.checkout.miles} back={rental.checkin?.miles} returned={!!rental.checkin} />
        <Reading outLabel="Hours out" inLabel="Hours in" out={rental.checkout.hours} back={rental.checkin?.hours} returned={!!rental.checkin} />
      </View>

      {SPOTS.map((spot) => {
        const blank = { status: '' as const, note: '', photos: [] };
        const out = rental.checkout.spots[spot.id] ?? blank;
        const back = rental.checkin?.spots[spot.id];
        return (
          <View key={spot.id} style={styles.spot}>
            <Text style={styles.spotTitle}>{spot.label}</Text>
            <View style={styles.compare}>
              <View style={styles.sideCol}>
                <Text style={styles.sideLabel}>Check out</Text>
                <PhotoStack photos={photosOf(rental.checkout, spot.id, receivedIso(rental.serverReceivedAt))} empty="No photo" onOpen={setZoom} boxed={desktop} />
                <View style={styles.noteBox}>
                  <Text style={out.note.trim() ? styles.noteText : styles.noteEmpty}>{out.note.trim() || 'No note'}</Text>
                  {out.note.trim() && out.notedAt ? <Text style={styles.noteWhen}>{formatStamp(out.notedAt)}</Text> : null}
                </View>
                <Text style={[styles.state, out.status === 'issue' ? styles.issue : out.status === 'ok' ? styles.ok : null]}>{labelStatus(out.status)}</Text>
              </View>
              <View style={styles.sideCol}>
                <Text style={styles.sideLabel}>Check in</Text>
                <PhotoStack photos={rental.checkin ? photosOf(rental.checkin, spot.id, receivedIso(rental.serverReceivedAt)) : []} empty={rental.checkin ? 'No photo' : 'Not returned yet'} onOpen={setZoom} boxed={desktop} />
                <View style={styles.noteBox}>
                  <Text style={back?.note.trim() ? styles.noteText : styles.noteEmpty}>{back?.note.trim() || 'No note'}</Text>
                  {back?.note.trim() && back.notedAt ? <Text style={styles.noteWhen}>{formatStamp(back.notedAt)}</Text> : null}
                </View>
                <Text style={[styles.state, back?.status === 'issue' ? styles.issue : back?.status === 'ok' ? styles.ok : null]}>{rental.checkin ? labelStatus(back?.status || '') : '—'}</Text>
              </View>
            </View>
          </View>
        );
      })}

      {rental.checkout.notes ? <Text style={styles.notes}>Checkout notes · {formatStamp(rental.checkout.notesAt)}{'\n'}{rental.checkout.notes}</Text> : null}
      {rental.checkin?.notes ? <Text style={styles.notes}>Return notes · {formatStamp(rental.checkin.notesAt)}{'\n'}{rental.checkin.notes}</Text> : null}
      <View style={styles.keepNotice}>
        <Text style={styles.keepNoticeText}>This card, its photos, and its videos are deleted after one year. Save it to files if you need to keep it.</Text>
      </View>
      <Pressable style={styles.delete} onPress={() => setWarned(true)}>
        <Text style={styles.deleteText}>Delete this rental</Text>
      </Pressable>
      <Modal visible={warned && !confirming} transparent animationType="fade" onRequestClose={() => setWarned(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.spotTitle}>Delete this rental?</Text>
            <Text style={styles.help}>
              This permanently deletes {rental.renterName || 'this renter'}'s rental from {formatDay(rental.checkout.date)}, including the notes and every photo and video stored for this rental. Save the card to files first if you need to keep it. Nothing from this card is kept.
            </Text>
            <Pressable style={styles.delete} onPress={() => { setWarned(false); setConfirming(true); }}>
              <Text style={styles.deleteText}>Continue</Text>
            </Pressable>
            <Pressable style={styles.cancel} onPress={() => setWarned(false)}>
              <Text style={styles.cancelText}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
      <Modal visible={confirming} transparent animationType="fade" onRequestClose={() => setConfirming(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.spotTitle}>Confirm delete</Text>
            <Text style={styles.help}>
              This permanently deletes {rental.renterName || 'this renter'}'s rental and everything stored with it. This cannot be undone.
            </Text>
            <Pressable
              style={styles.delete}
              disabled={deleting}
              onPress={() => {
                setDeleteError('');
                pendingDelete.current = rental;
                setDeleting(true);
              }}
            >
              <Text style={styles.deleteText}>{deleting ? 'Deleting...' : 'Confirm delete'}</Text>
            </Pressable>
            {deleteError ? <Text style={styles.deleteError}>{deleteError}</Text> : null}
            <Pressable style={styles.cancel} onPress={() => setConfirming(false)}>
              <Text style={styles.cancelText}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
      <ZoomModal uri={zoom} onClose={() => setZoom(null)} />
      </View>
    </ScrollView>
    </CardPaceContext.Provider>
  );
}

type StampedPhoto = { localUri?: string; remoteUrl?: string; addedAt?: string; serverAddedAt?: string };

function withRemoteMedia(local: LocalRental, remote: LocalRental): LocalRental {
  const fill = (side: InspectionSide, stored?: InspectionSide): InspectionSide => {
    if (!stored) return side;
    const spots = { ...side.spots };
    for (const spot of SPOTS) {
      const current = spots[spot.id] ?? { status: '' as const, note: '', photos: [] };
      const saved = stored.spots[spot.id]?.photos ?? [];
      const photos = current.photos.length ? current.photos.map((photo, index) => {
        if (photo.remoteUrl?.startsWith('http')) return photo;
        const match = saved.find((item) => item.sha256 && item.sha256 === photo.sha256) ?? saved[index];
        return match?.remoteUrl ? { ...photo, remoteUrl: match.remoteUrl, serverAddedAt: photo.serverAddedAt || match.serverAddedAt } : photo;
      }) : saved;
      spots[spot.id] = { ...current, status: current.status || stored.spots[spot.id]?.status || '', photos };
    }
    return { ...side, videoUrl: side.videoUrl || stored.videoUrl, spots };
  };
  return {
    ...local,
    remoteId: local.remoteId || remote.remoteId,
    checkout: fill(local.checkout, remote.checkout),
    checkin: local.checkin ? fill(local.checkin, remote.checkin) : remote.checkin,
  };
}

function receivedIso(value?: number | string) {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function VideoColumn({ title, addedAt, sha, serverAt, uri }: { title: string; addedAt?: string; sha?: string; serverAt?: string; uri?: string }) {
  return (
    <View style={styles.sideCol}>
      <Text style={styles.columnTitle}>{title}</Text>
      {uri ? (
        <>
          <Text style={styles.stampLine}>{formatStamp(addedAt)}{sha ? ` · File ${sha.slice(0, 8)}` : ''}</Text>
          {serverAt ? <Text style={styles.stampLine}>Server received this video {formatStamp(serverAt)}</Text> : null}
          <VideoPreview uri={uri} boxed />
        </>
      ) : (
        <View style={styles.videoEmpty}><Text style={styles.empty}>No video</Text></View>
      )}
    </View>
  );
}

function photosOf(side: InspectionSide, spotId: (typeof SPOTS)[number]['id'], receivedAt?: string): StampedPhoto[] {
  return (side.spots[spotId]?.photos ?? [])
    .map((photo) => ({
      localUri: photo.localUri,
      remoteUrl: photo.remoteUrl,
      addedAt: photo.addedAt,
      serverAddedAt: photo.serverAddedAt || (photo.remoteUrl ? receivedAt : undefined),
    }))
    .filter((photo) => photo.localUri || photo.remoteUrl);
}

function labelStatus(status: string) {
  if (status === 'issue') return 'Issue';
  if (status === 'ok') return 'OK';
  return '—';
}

function HistoryPhoto({ photo, style, onOpen, empty, compact, boxed }: { photo: StampedPhoto; style: object; onOpen: (uri: string) => void; empty: string; compact?: boolean; boxed?: boolean }) {
  const pace = useContext(CardPaceContext);
  const host = useRef<View>(null);
  const [near, setNear] = useState(Platform.OS === 'web');
  useEffect(() => {
    if (Platform.OS === 'web' || !pace || near) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const node = host.current;
      const content = pace.contentRef.current;
      if (!node || !content) return;
      node.measureLayout(
        content,
        (_x, y, _w, h) => {
          const top = pace.scrollY.current;
          const view = pace.viewH.current || 800;
          const ahead = Platform.OS === 'android' ? view : 220;
          const behind = Platform.OS === 'android' ? 400 : 160;
          const onScreen = y + h >= top - behind && y <= top + view + ahead;
          if (!onScreen) {
            if (timer) clearTimeout(timer);
            timer = undefined;
            return;
          }
          if (timer) return;
          timer = setTimeout(() => {
            timer = undefined;
            setNear(true);
          }, Platform.OS === 'android' ? 0 : 160);
        },
        () => undefined,
      );
    };
    check();
    const stop = pace.subscribe(check);
    return () => {
      if (timer) clearTimeout(timer);
      stop();
    };
  }, [pace, near]);
  const display = useDisplayUri(near ? photo.localUri : undefined, near ? photo.remoteUrl : undefined, near && Platform.OS !== 'web');
  const localThumb = display.uri.startsWith('blob:') || display.uri.startsWith('data:') ? display.uri : '';
  const remote = photo.remoteUrl?.startsWith('http') ? photo.remoteUrl : '';
  const thumb = useCardThumb(Platform.OS === 'web' && !localThumb ? remote : '');
  const shown = Platform.OS === 'web' ? localThumb || thumb.url : display.uri;
  const full = remote || display.uri || shown;
  const frame = compact ? styles.extraWrap : styles.frame;
  if (!shown) {
    if (!photo.localUri && !remote) {
      if (!empty) return null;
      return <View style={styles.frame}><Text style={styles.empty}>{empty}</Text></View>;
    }
    return (
      <View ref={host} collapsable={false} style={frame}>
        {compact || !near ? null : <Text style={styles.empty}>{thumb.failed ? 'Photo didn’t load' : 'Loading photo'}</Text>}
      </View>
    );
  }
  return (
    <View ref={host} collapsable={false} style={frame}>
      <Pressable onPress={() => (Platform.OS === 'web' ? full : shown) && onOpen(Platform.OS === 'web' ? full : shown)}>
        {Platform.OS === 'web'
          ? createElement('img', {
              src: shown,
              alt: '',
              decoding: 'async',
              style: {
                width: '100%',
                height: boxed ? 'auto' : compact ? 48 : 140,
                aspectRatio: boxed ? '1' : undefined,
                objectFit: boxed ? 'contain' : 'cover',
                display: 'block',
                background: '#f3efe6',
              },
            })
          : Platform.OS === 'android'
            ? <ExpoImage source={{ uri: shown }} style={style} contentFit="cover" cachePolicy="memory-disk" recyclingKey={shown} transition={0} allowDownscaling onError={display.failRemote} />
            : <Image source={{ uri: shown }} style={style} resizeMode="cover" resizeMethod="resize" fadeDuration={0} onError={display.failRemote} />}
        {compact ? null : <Text pointerEvents="none" style={styles.enlarge}>Enlarge</Text>}
      </Pressable>
      {!compact && photo.addedAt ? <Text style={styles.photoStamp}>{formatStamp(photo.addedAt)}</Text> : null}
      {!compact && photo.serverAddedAt ? <Text style={styles.photoStamp}>Server {formatStamp(photo.serverAddedAt)}</Text> : null}
    </View>
  );
}

function PhotoStack({ photos, empty, onOpen, boxed }: { photos: StampedPhoto[]; empty: string; onOpen: (uri: string) => void; boxed?: boolean }) {
  if (!photos.length) {
    return <View style={boxed ? styles.frameBox : styles.frame}><Text style={styles.empty}>{empty}</Text></View>;
  }
  const extras = photos.slice(1, 4);
  return (
    <View style={styles.stack}>
      <HistoryPhoto photo={photos[0]} style={styles.shot} onOpen={onOpen} empty={empty} boxed={boxed} />
      {extras.length ? (
        <View style={styles.extraRow}>
          {extras.map((photo, index) => (
            <HistoryPhoto key={`${photo.localUri ?? ''}-${photo.remoteUrl ?? ''}-${index}`} photo={photo} style={styles.extra} onOpen={onOpen} empty="" compact />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function NoteLine({ label, note, at }: { label: string; note: string; at?: string }) {
  if (!note.trim()) return null;
  return <Text style={styles.noteLine}>{label}: {note}{at ? ` · ${formatStamp(at)}` : ''}</Text>;
}

function Reading({ outLabel, inLabel, out, back, returned, low }: { outLabel: string; inLabel: string; out?: string; back?: string; returned: boolean; low?: boolean }) {
  const shown = (value?: string) => (value && value.trim()) || '—';
  return (
    <View style={[styles.compare, styles.reading]}>
      <View style={styles.sideCol}>
        <Text style={styles.statLabel}>{outLabel}</Text>
        <Text style={styles.readingValue}>{shown(out)}</Text>
      </View>
      <View style={styles.sideCol}>
        <Text style={styles.statLabel}>{inLabel}</Text>
        <Text style={[styles.readingValue, low && returned && styles.readingLow]}>{returned ? shown(back) : '—'}</Text>
      </View>
    </View>
  );
}

function fromRemote(remoteId: string, data: Record<string, unknown>): LocalRental {
  const checkout = (data.checkout ?? {}) as Partial<InspectionSide> & { spots?: Record<string, RemoteSpot> };
  const checkinRaw = data.checkin as (Partial<InspectionSide> & { spots?: Record<string, RemoteSpot> }) | null;
  return {
    localId: String(data.localId || remoteId),
    remoteId,
    vehicleId: String(data.vehicleId || ''),
    renterName: String(data.renterName || ''),
    status: data.status === 'Checked In' || checkinRaw ? 'closed' : 'out',
    sync: 'synced',
    createdAt: Date.now(),
    serverReceivedAt: typeof data.serverReceivedAt === 'object' && data.serverReceivedAt && 'seconds' in data.serverReceivedAt ? Number((data.serverReceivedAt as { seconds: number }).seconds) * 1000 : undefined,
    checkout: sideFrom(checkout, String(data.checkoutDate || '')),
    checkin: checkinRaw ? sideFrom(checkinRaw, String(data.checkinDate || '')) : undefined,
  };
}

function sideFrom(raw: { date?: string; fuel?: string; miles?: string; hours?: string; notes?: string; notesAt?: string; savedAt?: string; serverSavedAt?: string; videoAddedAt?: string; videoServerAddedAt?: string; videoSha256?: string; videoUrl?: string; spots?: Record<string, RemoteSpot> }, fallbackDate: string): InspectionSide {
  const spots = {} as InspectionSide['spots'];
  for (const spot of SPOTS) {
    const found = raw.spots?.[spot.id];
    spots[spot.id] = {
      status: found?.status === 'issue' ? 'issue' : found?.status === 'ok' ? 'ok' : '',
      note: found?.note || '',
      notedAt: found?.notedAt,
      photos: (found?.photos || []).map((photo, index) => {
        const url = typeof photo === 'string' ? photo : photo.url || '';
        const addedAt = typeof photo === 'string' ? undefined : photo.addedAt;
        const serverAddedAt = typeof photo === 'string' ? undefined : photo.serverAddedAt;
        const sha256 = typeof photo === 'string' ? undefined : photo.sha256;
        return { id: `${spot.id}-${index}`, localUri: url, remoteUrl: url, addedAt, serverAddedAt, sha256 };
      }).filter((photo) => photo.remoteUrl),
    };
  }
  return {
    date: raw.date || fallbackDate,
    fuel: raw.fuel || 'Not recorded',
    miles: raw.miles || '',
    hours: raw.hours || '',
    notes: raw.notes || '',
    notesAt: raw.notesAt,
    savedAt: raw.savedAt,
    serverSavedAt: raw.serverSavedAt,
    videoUrl: raw.videoUrl,
    videoAddedAt: raw.videoAddedAt,
    videoServerAddedAt: raw.videoServerAddedAt,
    videoSha256: raw.videoSha256,
    spots,
  };
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: theme.bg },
  loading: { flex: 1, backgroundColor: theme.bg, padding: 24, justifyContent: 'center' },
  loadingTitle: { color: theme.text, fontSize: 22, fontWeight: '800' },
  back: { color: theme.accent, fontSize: 16, fontWeight: '700', marginBottom: 12 },
  content: { padding: 16, paddingBottom: 40 },
  titleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  renter: { fontSize: 28, fontWeight: '800', color: theme.text, flex: 1 },
  pill: { backgroundColor: theme.input, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 4 },
  pillOut: { backgroundColor: theme.rent },
  pillText: { fontWeight: '700', color: theme.text },
  pillOutText: { color: theme.white },
  muted: { color: theme.muted, marginTop: 6 },
  waiting: { color: theme.rent, marginTop: 8 },
  checkin: { backgroundColor: theme.action, borderRadius: 14, paddingVertical: 16, alignItems: 'center', marginTop: 14 },
  checkinText: { color: theme.ink, fontWeight: '800', fontSize: 16 },
  readings: { backgroundColor: theme.card, borderRadius: 16, borderWidth: 1, borderColor: theme.line, padding: 12, marginTop: 14, marginBottom: 12 },
  reading: { marginTop: 8 },
  readingValue: { color: theme.text, fontWeight: '700', fontSize: 16, marginTop: 2 },
  readingLow: { color: theme.danger },
  statLabel: { color: theme.muted, fontSize: 12 },
  statValue: { color: theme.text, fontWeight: '700', marginTop: 2 },
  section: { fontSize: 20, fontWeight: '800', color: theme.text, marginTop: 20, marginBottom: 8 },
  spot: { backgroundColor: theme.card, borderRadius: 16, borderWidth: 1, borderColor: theme.line, padding: 12, marginBottom: 12 },
  spotTitle: { fontWeight: '800', color: theme.text, marginBottom: 8 },
  compare: { flexDirection: 'row', gap: 8 },
  sideCol: { flex: 1, minWidth: 0 },
  sideLabel: { color: theme.text, fontWeight: '800', fontSize: 13, marginBottom: 6 },
  noteBox: { marginTop: 6, backgroundColor: theme.bg, borderRadius: 8, padding: 8, minHeight: 44 },
  noteText: { color: theme.text, fontSize: 13, lineHeight: 18 },
  noteEmpty: { color: theme.muted, fontSize: 13 },
  noteWhen: { color: theme.muted, fontSize: 11, marginTop: 4 },
  frame: { width: '100%', backgroundColor: theme.input, borderRadius: 12, minHeight: 120, overflow: 'hidden' },
  frameBox: { width: '100%', aspectRatio: 1, backgroundColor: theme.input, borderRadius: 12, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
  shot: { width: '100%', height: 140 },
  stack: { width: '100%' },
  extraRow: { flexDirection: 'row', gap: 4, marginTop: 4 },
  extraWrap: { width: 48, height: 48, borderRadius: 6, overflow: 'hidden' },
  extra: { width: 48, height: 48, borderRadius: 6 },
  empty: { color: theme.muted, textAlign: 'center', padding: 24 },
  enlarge: { position: 'absolute', right: 6, bottom: 6, color: theme.white, backgroundColor: 'rgba(0,0,0,0.45)', overflow: 'hidden', borderRadius: 8, paddingHorizontal: 6, paddingVertical: 2, fontSize: 11 },
  state: { color: theme.muted, fontWeight: '700', marginTop: 6 },
  ok: { color: theme.green },
  issue: { color: theme.danger, fontWeight: '800' },
  notes: { color: theme.text, marginTop: 8, lineHeight: 20 },
  actionRow: { flexDirection: 'row', gap: 8, marginTop: 16 },
  actionSlot: { flex: 1, minWidth: 0 },
  save: { backgroundColor: theme.text, borderRadius: 12, paddingVertical: 14, paddingHorizontal: 8, alignItems: 'center', justifyContent: 'center', minHeight: 48 },
  saveWaiting: { opacity: 0.55 },
  saveText: { color: theme.white, fontWeight: '800', textAlign: 'center' },
  stampLine: { color: theme.muted, marginTop: 4, fontSize: 13 },
  videoTitle: { color: theme.text, fontSize: 22, fontWeight: '800', marginTop: 18 },
  columnTitle: { color: theme.text, fontSize: 16, fontWeight: '800', marginTop: 14 },
  videoEmpty: { width: '100%', aspectRatio: 1, marginTop: 8, borderRadius: 12, backgroundColor: theme.input, alignItems: 'center', justifyContent: 'center' },
  mismatch: { color: theme.danger, marginTop: 4, fontSize: 13, fontWeight: '700' },
  photoStamp: { color: theme.muted, fontSize: 10, paddingHorizontal: 6, paddingBottom: 4 },
  extraStamp: { color: theme.muted, fontSize: 8, width: 42 },
  noteLine: { color: theme.text, marginTop: 6, fontSize: 13, lineHeight: 18 },
  link: { backgroundColor: theme.card, borderRadius: 12, borderWidth: 1, borderColor: theme.line, paddingVertical: 14, paddingHorizontal: 8, alignItems: 'center', justifyContent: 'center', minHeight: 48 },
  linkText: { color: theme.text, fontWeight: '800', textAlign: 'center' },
  delete: { marginTop: 22, backgroundColor: theme.danger, borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
  deleteText: { color: theme.white, fontWeight: '800' },
  deleteError: { color: theme.danger, marginTop: 8, fontWeight: '600' },
  cancel: { marginTop: 8, paddingVertical: 10, alignItems: 'center' },
  cancelText: { color: theme.text, fontWeight: '700' },
  help: { color: theme.muted, marginTop: 8, lineHeight: 20 },
  keepNotice: { backgroundColor: '#f4e7d6', borderRadius: 12, padding: 12, marginTop: 18 },
  keepNoticeText: { color: theme.ink, fontWeight: '700', lineHeight: 20 },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(28,25,23,0.45)', justifyContent: 'center', padding: 24 },
  modalCard: { backgroundColor: theme.card, borderRadius: 16, padding: 18 },
});
