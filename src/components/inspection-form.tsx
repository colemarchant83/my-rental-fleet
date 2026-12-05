import { createElement, useEffect, useRef, useState } from 'react';
import { Modal, Platform, StyleSheet, Text, TextInput, View, type StyleProp, type ImageStyle } from 'react-native';
import { Pressable } from '@/components/pressable';
import NetInfo from '@react-native-community/netinfo';
import { useVideoPlayer, VideoView } from 'expo-video';
import { Directory, File, Paths } from 'expo-file-system';
import * as FileSystem from 'expo-file-system/legacy';
import { Image as PhotoImage, type ImageRef } from 'expo-image';
import * as ImagePicker from 'expo-image-picker';
import { SPOTS, emptySide, formatDay, formatStamp, keepPhoto, keepVideo, returnFuelIsLower, type InspectionSide, type SpotId } from '../fleet-store';
import { ZoomModal } from './zoom-modal';
import { WalkaroundRecorder, primeWalkaroundCamera } from './walkaround-recorder';
import { contentTypeFor, deleteStoredFile, fingerprint, isStoredFile, mediaByteSize, readStoredBlob, resolveStoredUri, useDisplayUri } from '../media';
import { flattenIfFragmented, looksFragmented, remoteLooksFragmented } from '../fix-video';
import { beginUpload } from '../r2';
import { theme } from '../theme';

let smallActive = 0;
const smallWait: (() => void)[] = [];
const gridPhotos = new Map<string, ImageRef>();
const gridLoading = new Map<string, Promise<ImageRef>>();

function loadGridPhoto(uri: string): Promise<ImageRef> {
  const known = gridPhotos.get(uri);
  if (known) return Promise.resolve(known);
  const pending = gridLoading.get(uri);
  if (pending) return pending;
  const promise = new Promise<ImageRef>((resolve, reject) => {
    const start = () => {
      smallActive += 1;
      PhotoImage.loadAsync(uri, { maxWidth: 720, maxHeight: 720 })
        .then((ref) => {
          gridPhotos.set(uri, ref);
          resolve(ref);
        }, reject)
        .finally(() => {
          smallActive -= 1;
          gridLoading.delete(uri);
          smallWait.shift()?.();
        });
    };
    if (smallActive < 8) start();
    else smallWait.push(start);
  });
  gridLoading.set(uri, promise);
  return promise;
}

const FUEL = ['Not recorded', 'Empty', '1/4 tank', '1/2 tank', '3/4 tank', 'Full'];
const webModalBackdrop = Platform.OS === 'web'
  ? ({ position: 'fixed', top: 0, right: 0, bottom: 0, left: 0, height: '100dvh', maxHeight: '100dvh' } as const)
  : null;

type Props = {
  mode: 'checkout' | 'checkin';
  renterName: string;
  renterLocked?: boolean;
  onRenterName: (value: string) => void;
  side: InspectionSide;
  checkout?: InspectionSide;
  onChange: (side: InspectionSide) => void;
  onSave: () => void;
  onCancel: () => void;
  saving: boolean;
  error: string;
};

export function InspectionForm({ mode, renterName, renterLocked, onRenterName, side, checkout, onChange, onSave, onCancel, saving, error }: Props) {
  const [fuelOpen, setFuelOpen] = useState(false);
  const [dateOpen, setDateOpen] = useState(false);
  const [librarySpot, setLibrarySpot] = useState<SpotId | null>(null);
  const [photoChoice, setPhotoChoice] = useState<SpotId | null>(null);
  const [zoom, setZoom] = useState<string | null>(null);
  const [photoError, setPhotoError] = useState('');
  const [videoOpen, setVideoOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelConfirm, setCancelConfirm] = useState(false);
  const pendingPicker = useRef<{ spotId: SpotId; camera: boolean } | null>(null);
  const [online, setOnline] = useState(false);
  const [orientationKey, setOrientationKey] = useState(0);
  const sideRef = useRef(side);
  sideRef.current = side;
  const isOut = mode === 'checkout';
  const lowFuel = !isOut && returnFuelIsLower(checkout?.fuel, side.fuel);

  useEffect(() => {
    if (Platform.OS !== 'web') {
      let live = true;
      const unsub = NetInfo.addEventListener((state) => {
        if (live) setOnline(state.isConnected !== false);
      });
      void NetInfo.fetch().then((state) => {
        if (live) setOnline(state.isConnected !== false);
      });
      return () => {
        live = false;
        unsub();
      };
    }
    let live = true;
    const markOffline = () => setOnline(false);
    const check = () => {
      if (navigator.onLine === false) {
        setOnline(false);
        return;
      }
      void fetch('/sw.js', { method: 'HEAD', cache: 'no-store' })
        .then((response) => {
          if (live) setOnline(response.ok);
        })
        .catch(() => {
          if (live) setOnline(false);
        });
    };
    check();
    window.addEventListener('online', check);
    window.addEventListener('offline', markOffline);
    return () => {
      live = false;
      window.removeEventListener('online', check);
      window.removeEventListener('offline', markOffline);
    };
  }, [photoChoice]);

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    let timer = 0;
    const bump = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setOrientationKey((value) => value + 1), 120);
    };
    const landscape = window.matchMedia('(orientation: landscape)');
    window.addEventListener('orientationchange', bump);
    landscape.addEventListener('change', bump);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('orientationchange', bump);
      landscape.removeEventListener('change', bump);
    };
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const open = photoChoice !== null || cancelOpen || cancelConfirm || librarySpot !== null;
    if (!open) return;
    const html = document.documentElement;
    const body = document.body;
    const previous = { html: html.style.overflow, body: body.style.overflow };
    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    return () => {
      html.style.overflow = previous.html;
      body.style.overflow = previous.body;
    };
  }, [photoChoice, cancelOpen, cancelConfirm, librarySpot]);

  const publish = (next: InspectionSide) => {
    sideRef.current = next;
    onChange(next);
  };

  const patch = (partial: Partial<InspectionSide>) => publish({ ...sideRef.current, ...partial });

  const patchSpot = (spotId: SpotId, partial: Partial<InspectionSide['spots'][SpotId]>) => {
    const current = sideRef.current;
    publish({ ...current, spots: { ...current.spots, [spotId]: { ...current.spots[spotId], ...partial } } });
  };

  const addPhotos = async (spotId: SpotId, camera: boolean) => {
    const room = 4 - sideRef.current.spots[spotId].photos.length;
    if (room <= 0) return;
    setPhotoError('');
    try {
      if (Platform.OS !== 'web') {
        const permission = camera ? await ImagePicker.requestCameraPermissionsAsync() : await ImagePicker.requestMediaLibraryPermissionsAsync();
        const allowed = permission.granted || ('accessPrivileges' in permission && permission.accessPrivileges === 'limited');
        if (!allowed) {
          setPhotoError(camera ? 'Allow camera access in Settings to take a photo.' : 'Allow photo access in Settings to choose a photo.');
          return;
        }
      }
      const options = {
        mediaTypes: ['images'] as ImagePicker.MediaType[],
        quality: 0.92,
        allowsMultipleSelection: !camera,
        selectionLimit: room,
      };
      const result = camera ? await ImagePicker.launchCameraAsync(options) : await ImagePicker.launchImageLibraryAsync(options);
      if (result.canceled) return;
      const saved = [];
      for (const asset of result.assets.slice(0, room)) {
        saved.push(await keepPhoto(asset.uri));
        if (asset.uri.startsWith('blob:')) URL.revokeObjectURL(asset.uri);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      patchSpot(spotId, { photos: [...sideRef.current.spots[spotId].photos, ...saved].slice(0, 4) });
      for (const photo of saved) {
        void beginUpload(photo.localUri, `captures/${photo.id}.jpg`, contentTypeFor(photo.localUri))
          .then((remoteUrl) => {
            const spot = sideRef.current.spots[spotId];
            if (!spot?.photos.some((item) => item.id === photo.id)) return;
            patchSpot(spotId, { photos: spot.photos.map((item) => (item.id === photo.id ? { ...item, remoteUrl } : item)) });
          })
          .catch(() => undefined);
      }
    } catch (error) {
      setPhotoError(error instanceof Error ? error.message : 'This photo could not be saved on the device. Try again.');
    }
  };

  const openPicker = (spotId: SpotId, camera: boolean) => {
    if (Platform.OS === 'web') {
      void addPhotos(spotId, camera);
      return;
    }
    pendingPicker.current = { spotId, camera };
    if (Platform.OS !== 'ios') {
      setTimeout(() => {
        const pending = pendingPicker.current;
        if (!pending) return;
        pendingPicker.current = null;
        void addPhotos(pending.spotId, pending.camera);
      }, 400);
    }
  };

  const finishPickerModal = () => {
    const pending = pendingPicker.current;
    if (!pending) return;
    pendingPicker.current = null;
    void addPhotos(pending.spotId, pending.camera);
  };

  const removePhoto = (spotId: SpotId, photoId: string) => {
    const photos = sideRef.current.spots[spotId].photos;
    const photo = photos.find((item) => item.id === photoId);
    if (photo?.localUri) void deleteStoredFile(photo.localUri);
    patchSpot(spotId, { photos: photos.filter((item) => item.id !== photoId) });
  };

  const choosePhotos = (spotId: SpotId) => {
    if (side.spots[spotId].photos.length >= 4) return;
    setPhotoChoice(spotId);
  };

  const addVideo = async (uri: string) => {
    setPhotoError('');
    const kept = await keepVideo(uri);
    patch({
      videoUri: kept.uri,
      videoAddedAt: kept.addedAt,
      videoServerAddedAt: kept.serverAddedAt,
      videoSha256: kept.sha256,
      videoUrl: undefined,
      videoOverLimit: false,
    });
    setVideoOpen(false);
    void fingerprint(kept.uri).then((sha256) => {
      if (!sha256 || sideRef.current.videoUri !== kept.uri) return;
      patch({ videoSha256: sha256 });
    });
    const bytes = await mediaByteSize(kept.uri);
    if (bytes > 100 * 1000 * 1000) {
      patch({ videoOverLimit: true });
      setPhotoError('This video is over 100 MB, so it will not be uploaded. Record a shorter one if you want it saved in storage. This copy stays on this phone.');
      return;
    }
    void beginUpload(kept.uri, `captures/video-${Date.now()}.mp4`, 'video/mp4')
      .then((videoUrl) => {
        if (sideRef.current.videoUri !== kept.uri) return;
        patch({ videoUrl });
      })
      .catch(() => undefined);
  };

  return (
    <View>
      <Pressable style={({ pressed }) => [styles.save, pressed && styles.savePressed]} onPress={onSave} disabled={saving}>
        <Text style={styles.saveText}>
          {saving ? 'Saving...' : isOut ? 'Save & send out on rent' : 'Save & mark returned'}
        </Text>
      </Pressable>
      {error ? <Text style={styles.error}>{error}</Text> : null}

      <Text style={styles.label}>Renter Name</Text>
      <TextInput
        style={styles.input}
        value={renterName}
        onChangeText={onRenterName}
        editable={!renterLocked}
        placeholder={renterLocked ? 'Renter name from checkout' : 'Renter Name'}
        placeholderTextColor={theme.muted}
      />

      <View style={styles.row}>
        <View style={styles.col}>
          <Text style={styles.label}>Date</Text>
          <Pressable style={styles.input} onPress={() => setDateOpen(true)}>
            <Text style={styles.inputText}>{formatDay(side.date)}</Text>
          </Pressable>
        </View>
        <View style={styles.col}>
          <Text style={styles.label}>Fuel level</Text>
          <Pressable style={styles.input} onPress={() => setFuelOpen((open) => !open)}>
            <Text style={[styles.inputText, lowFuel && styles.lowFuel]}>{side.fuel}</Text>
          </Pressable>
        </View>
      </View>
      {fuelOpen ? (
        <View style={styles.menu}>
          {FUEL.map((level) => {
            const chosen = side.fuel === level;
            const lower = !isOut && returnFuelIsLower(checkout?.fuel, level);
            return (
              <Pressable key={level} style={styles.menuItem} onPress={() => { patch({ fuel: level }); setFuelOpen(false); }}>
                <Text style={[styles.inputText, lower && styles.lowFuel]}>{chosen ? '✓  ' : '    '}{level}</Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {dateOpen ? <DateSheet value={side.date} onPick={(date) => { patch({ date }); setDateOpen(false); }} onClose={() => setDateOpen(false)} /> : null}

      <View style={styles.row}>
        <View style={styles.col}>
          <Text style={styles.label}>Odometer miles</Text>
          <TextInput style={styles.input} value={side.miles ?? ''} onChangeText={(miles) => patch({ miles })} keyboardType="numeric" placeholder="e.g. 1,240" placeholderTextColor={theme.muted} />
        </View>
        <View style={styles.col}>
          <Text style={styles.label}>Engine hours</Text>
          <TextInput style={styles.input} value={side.hours ?? ''} onChangeText={(hours) => patch({ hours })} keyboardType="decimal-pad" placeholder="e.g. 128.5" placeholderTextColor={theme.muted} />
        </View>
      </View>
      <Text style={styles.help}>Enter miles or hours. One of them is required.</Text>

      <Text style={styles.section}>Walk-around checklist</Text>
      {checkout?.notes ? <Text style={styles.compareNote}>Checkout notes: {checkout.notes}</Text> : null}
      {!checkout ? <Text style={styles.help}>Each spot can hold up to 4 photos, so damage can be caught from more than one angle.</Text> : null}

      {SPOTS.map((spot) => {
        const record = side.spots?.[spot.id] ?? { status: '' as const, note: '', photos: [] };
        const earlier = checkout?.spots?.[spot.id];
        const earlierPhotos = earlier?.photos ?? [];
        if (earlier) {
          return (
            <View key={spot.id} style={styles.spot}>
              <Text style={styles.spotTitle}>{spot.label}</Text>
              <View style={styles.compare}>
                <View style={styles.compareCol}>
                  <Text style={styles.compareLabel}>From checkout</Text>
                  {earlierPhotos[0] ? <MediaImage uri={spotPhoto(earlierPhotos[0])} remoteUrl={earlierPhotos[0].remoteUrl} style={styles.compareShot} onOpen={setZoom} /> : <View style={styles.compareFrame}><Text style={styles.blankText}>No checkout photo</Text></View>}
                  <ThumbRow photos={earlierPhotos.slice(1)} onOpen={setZoom} />
                  {earlier.note ? <Text style={styles.compareNote}>{earlier.note}</Text> : null}
                  {earlier.status === 'issue' ? (
                    <Text style={styles.checkoutIssue}>Issue at checkout</Text>
                  ) : (
                    <Text style={styles.compareLabel}>{earlier.status === 'ok' ? 'OK' : '—'}</Text>
                  )}
                </View>
                <View style={styles.compareCol}>
                  <Text style={styles.compareLabel}>Return</Text>
                  {record.photos[0] ? (
                    <RemovablePhoto
                      uri={resolveStoredUri(record.photos[0].localUri) || record.photos[0].remoteUrl || ''}
                      style={styles.compareShot}
                      wide
                      onOpen={setZoom}
                      onRemove={() => removePhoto(spot.id, record.photos[0].id)}
                    />
                  ) : (
                    <Pressable style={[styles.compareFrame, styles.blank]} onPress={() => choosePhotos(spot.id)}>
                      <Text style={styles.blankText}>Tap to add return</Text>
                    </Pressable>
                  )}
                  <ThumbRow photos={record.photos.slice(1)} onOpen={setZoom} onRemove={(photoId) => removePhoto(spot.id, photoId)} />
                  {record.photos.length < 4 ? (
                    <Pressable style={styles.addPhoto} onPress={() => choosePhotos(spot.id)}>
                      <Text style={styles.addPhotoText}>Add photo</Text>
                    </Pressable>
                  ) : null}
                  {record.photos.length > 1 ? <Text style={styles.count}>{record.photos.length} photos</Text> : null}
                  <TextInput
                    style={styles.input}
                    value={record.note}
                    onChangeText={(note) => patchSpot(spot.id, { note })}
                    placeholder="Return note"
                    placeholderTextColor={theme.muted}
                  />
                  <View style={styles.choiceRow}>
                    <Pressable style={[styles.choice, record.status === 'ok' && styles.choiceOk]} onPress={() => patchSpot(spot.id, { status: 'ok' })}>
                      <Text style={[styles.choiceText, record.status === 'ok' && styles.choiceTextOn]}>✓ OK</Text>
                    </Pressable>
                    <Pressable style={[styles.choice, styles.choiceIssue, record.status === 'issue' && styles.choiceIssueOn]} onPress={() => patchSpot(spot.id, { status: 'issue' })}>
                      <Text style={[styles.choiceText, styles.choiceIssueText, record.status === 'issue' && styles.choiceTextOn]}>⚠ Issue</Text>
                    </Pressable>
                  </View>
                </View>
              </View>
            </View>
          );
        }
        return (
          <View key={spot.id} style={styles.spot}>
            <Text style={styles.spotTitle}>{spot.label}</Text>
            <View style={styles.choiceRow}>
              <Pressable style={[styles.choice, record.status === 'ok' && styles.choiceOk]} onPress={() => patchSpot(spot.id, { status: 'ok' })}>
                <Text style={[styles.choiceText, record.status === 'ok' && styles.choiceTextOn]}>✓  OK</Text>
              </Pressable>
              <Pressable style={[styles.choice, styles.choiceIssue, record.status === 'issue' && styles.choiceIssueOn]} onPress={() => patchSpot(spot.id, { status: 'issue' })}>
                <Text style={[styles.choiceText, styles.choiceIssueText, record.status === 'issue' && styles.choiceTextOn]}>⚠  Issue / damage</Text>
              </Pressable>
            </View>
            <View style={styles.photoRow}>
              {record.photos.map((photo) => (
                <RemovablePhoto
                  key={photo.id}
                  uri={photo.localUri}
                  style={styles.thumb}
                  onOpen={setZoom}
                  onRemove={() => removePhoto(spot.id, photo.id)}
                />
              ))}
            </View>
            <Pressable style={styles.ghost} onPress={() => choosePhotos(spot.id)}>
              <Text style={styles.ghostText}>{record.photos.length ? 'Add more photos' : 'Add photos'}</Text>
            </Pressable>
            {record.photos.length ? <Text style={styles.count}>{record.photos.length} of 4 photos for this spot</Text> : null}
            <TextInput
              style={styles.input}
              value={record.note}
              onChangeText={(note) => patchSpot(spot.id, { note })}
              placeholder="Note (scratches, wear, missing gear...)"
              placeholderTextColor={theme.muted}
            />
          </View>
        );
      })}

      <Text style={styles.section}>Walk-around video (optional)</Text>
      {checkout?.videoUri || checkout?.videoUrl ? (
        <View>
          <Text style={styles.compareLabel}>Checkout video</Text>
          <VideoPreview uri={checkout.videoUri || checkout.videoUrl} />
        </View>
      ) : null}
      <Text style={styles.help}>Videos over 100 MB will not upload to the server. The copy stays on this phone.</Text>
      <Pressable style={styles.videoBtn} onPress={() => { primeWalkaroundCamera(); setVideoOpen(true); }}>
        <Text style={styles.videoBtnText}>{side.videoUri ? 'Replace Walk-around Video' : 'Record Walk-around Video'}</Text>
      </Pressable>
      {side.videoUri ? <VideoPreview uri={side.videoUri} /> : null}
      {side.videoUri && side.videoAddedAt ? <Text style={styles.count}>Recorded {formatStamp(side.videoAddedAt)}</Text> : null}

      <Text style={styles.label}>Overall notes (optional)</Text>
      <TextInput
        style={[styles.input, styles.notes]}
        value={side.notes}
        onChangeText={(notes) => patch({ notes })}
        multiline
        placeholder="Anything else about this rental..."
        placeholderTextColor={theme.muted}
      />

      {photoError ? <Text style={styles.error}>{photoError}</Text> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Text style={styles.help}>The save time is stamped automatically, along with each photo, video, and note.</Text>
      <Pressable style={({ pressed }) => [styles.save, pressed && styles.savePressed]} onPress={onSave} disabled={saving}>
        <Text style={styles.saveText}>
          {saving ? 'Saving...' : isOut ? 'Save & send out on rent' : 'Save & mark returned'}
        </Text>
      </Pressable>
      <Pressable onPress={() => { setCancelConfirm(false); setCancelOpen(true); }} disabled={saving} style={styles.cancelInspection}>
        <Text style={styles.cancelInspectionText}>Cancel inspection</Text>
      </Pressable>
      <Modal key={`photos-${orientationKey}`} visible={photoChoice !== null} transparent animationType="fade" onRequestClose={() => setPhotoChoice(null)} onDismiss={finishPickerModal}>
        <View style={[styles.modalBackdrop, webModalBackdrop]}>
          <View style={styles.modalCard}>
            <Text style={styles.spotTitle}>Add photos</Text>
            <Pressable
              style={styles.save}
              onPress={() => {
                const spotId = photoChoice;
                if (!spotId) return;
                openPicker(spotId, true);
                setPhotoChoice(null);
              }}
            >
              <Text style={styles.saveText}>Take Photo</Text>
            </Pressable>
            {online ? (
              <Pressable
                style={styles.ghost}
                onPress={() => {
                  const spotId = photoChoice;
                  setPhotoChoice(null);
                  if (spotId) setLibrarySpot(spotId);
                }}
              >
                <Text style={styles.ghostText}>Photo Library or Files</Text>
              </Pressable>
            ) : null}
            <Pressable style={styles.ghost} onPress={() => setPhotoChoice(null)}>
              <Text style={styles.ghostText}>Cancel</Text>
            </Pressable>
            {online ? null : <Text style={styles.help}>No service, so photos have to be taken with the camera.</Text>}
          </View>
        </View>
      </Modal>
      <Modal key={`cancel-${orientationKey}`} visible={cancelOpen && !cancelConfirm} transparent animationType="fade" onRequestClose={() => setCancelOpen(false)}>
        <View style={[styles.modalBackdrop, webModalBackdrop]}>
          <View style={styles.modalCard}>
            <Text style={styles.spotTitle}>Cancel this inspection?</Text>
            <Text style={styles.help}>Nothing from this inspection will be saved. The photos, video, and notes on this screen will be discarded.</Text>
            <Pressable style={styles.cancelWide} onPress={() => { setCancelOpen(false); setCancelConfirm(true); }}>
              <Text style={styles.saveText}>Continue</Text>
            </Pressable>
            <Pressable style={styles.ghost} onPress={() => setCancelOpen(false)}>
              <Text style={styles.ghostText}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
      <Modal key={`cancel-confirm-${orientationKey}`} visible={cancelConfirm} transparent animationType="fade" onRequestClose={() => setCancelConfirm(false)}>
        <View style={[styles.modalBackdrop, webModalBackdrop]}>
          <View style={styles.modalCard}>
            <Text style={styles.spotTitle}>Confirm cancel</Text>
            <Text style={styles.help}>This inspection will not be saved. You will go back one page.</Text>
            <Pressable
              style={styles.cancelWide}
              onPress={() => {
                setCancelConfirm(false);
                onCancel();
              }}
            >
              <Text style={styles.saveText}>Confirm cancel</Text>
            </Pressable>
            <Pressable style={styles.ghost} onPress={() => setCancelConfirm(false)}>
              <Text style={styles.ghostText}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
      <ZoomModal uri={zoom} onClose={() => setZoom(null)} />
      <WalkaroundRecorder visible={videoOpen} onClose={() => setVideoOpen(false)} onRecorded={addVideo} />
      <Modal key={`library-${orientationKey}`} visible={librarySpot !== null} transparent animationType="fade" onRequestClose={() => setLibrarySpot(null)} onDismiss={finishPickerModal}>
        <View style={[styles.modalBackdrop, webModalBackdrop]}>
          <View style={styles.modalCard}>
            <Text style={styles.spotTitle}>Photo library</Text>
            <Text style={styles.help}>
              A photo from your library or files is stamped when you add it to this inspection, not when the camera first took it. Take Photo if you want the time the picture was made.
            </Text>
            <Pressable
              style={styles.save}
              onPress={() => {
                const spotId = librarySpot;
                if (!spotId) return;
                openPicker(spotId, false);
                setLibrarySpot(null);
              }}
            >
              <Text style={styles.saveText}>Continue</Text>
            </Pressable>
            <Pressable style={styles.ghost} onPress={() => setLibrarySpot(null)}>
              <Text style={styles.ghostText}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const openedVideos = new Map<string, string>();

function videoCacheName(url: string) {
  let hash = 0;
  for (let i = 0; i < url.length; i += 1) hash = (hash * 33 + url.charCodeAt(i)) >>> 0;
  return `play-${hash.toString(36)}.mp4`;
}

function bytesFromBase64(value: string) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function readFileBytes(uri: string, position: number, length: number) {
  const encoded = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64, position, length });
  return bytesFromBase64(encoded);
}

/** A fragmented recording plays the first moment, then the picture stops while the clock keeps moving. */
async function fileLooksFragmented(uri: string) {
  const info = await FileSystem.getInfoAsync(uri).catch(() => null);
  const size = info && info.exists && 'size' in info && typeof info.size === 'number' ? info.size : 0;
  if (size < 16) return false;
  let offset = 0;
  for (let step = 0; step < 48 && offset + 8 <= size; step += 1) {
    const header = await readFileBytes(uri, offset, 16);
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    let boxSize = view.getUint32(0);
    const type = String.fromCharCode(header[4], header[5], header[6], header[7]);
    if (type === 'moof' || type === 'styp') return true;
    if (boxSize === 1 && header.length >= 16) boxSize = view.getUint32(8) * 2 ** 32 + view.getUint32(12);
    if (type === 'ftyp') {
      const sample = await readFileBytes(uri, offset, Math.min(boxSize || 64, 64));
      if (looksFragmented(sample)) return true;
    }
    if (boxSize < 8) break;
    offset += boxSize;
  }
  return false;
}

async function saveRemoteVideo(url: string, dest: File) {
  const response = await fetch(url);
  if (!response.ok) throw new Error('download');
  if (dest.exists) dest.delete();
  dest.create();
  const writer = dest.writableStream().getWriter();
  try {
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        await writer.write(chunk.value);
      }
      return;
    }
    await writer.write(new Uint8Array(await response.arrayBuffer()));
  } finally {
    await writer.close();
  }
}

async function phonePlayableVideo(uri: string) {
  let source = uri;
  if (uri.startsWith('http')) {
    const dir = new Directory(Paths.cache, 'fleet-video');
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    const dest = new File(dir, videoCacheName(uri));
    const head = await fetch(uri, { method: 'HEAD' }).catch(() => null);
    const expected = Number(head?.headers.get('content-length') || 0);
    if (!dest.exists || (expected > 0 && dest.size !== expected)) await saveRemoteVideo(uri, dest);
    source = dest.uri;
  }
  if (!(await fileLooksFragmented(source))) return source;
  const dir = new Directory(Paths.cache, 'fleet-video');
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  const flat = new File(dir, videoCacheName(`${uri}-flat`));
  if (flat.exists && flat.size > 1024) return flat.uri;
  const encoded = await FileSystem.readAsStringAsync(source, { encoding: FileSystem.EncodingType.Base64 });
  const original = new Blob([bytesFromBase64(encoded)], { type: 'video/mp4' });
  const fixed = await flattenIfFragmented(original);
  if (flat.exists) flat.delete();
  flat.create();
  const writer = flat.writableStream().getWriter();
  await writer.write(new Uint8Array(await fixed.arrayBuffer()));
  await writer.close();
  return flat.uri;
}

function cleanVideoUri(uri: string) {
  return uri.split('#')[0];
}

async function videoBlob(uri: string) {
  const stored = uri.startsWith('idb:') ? await readStoredBlob(uri).catch(() => null) : null;
  const blob = stored ?? await (await fetch(cleanVideoUri(uri), { cache: 'no-store' })).blob();
  if (!blob.size) throw new Error('empty');
  return blob.type.startsWith('video/') ? blob : new Blob([blob], { type: 'video/mp4' });
}

function WebVideo({ src, large, boxed, onLarge, onStuck, onClose }: { src: string; large: boolean; boxed?: boolean; onLarge: () => void; onStuck: () => void; onClose: () => void }) {
  const host = useRef<View>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stuckRef = useRef(onStuck);
  const closeRef = useRef(onClose);
  stuckRef.current = onStuck;
  closeRef.current = onClose;
  useEffect(() => {
    const parent = host.current as unknown as HTMLElement | null;
    if (!parent) return;
    const video = document.createElement('video');
    video.controls = true;
    video.playsInline = true;
    if (window.innerWidth < 900) video.setAttribute('controlsList', 'nofullscreen');
    video.disablePictureInPicture = true;
    video.preload = 'auto';
    video.style.cssText = 'position:absolute;top:0;right:0;bottom:0;left:0;width:100%;height:100%;object-fit:contain;background:#1c1917';
    parent.appendChild(video);
    videoRef.current = video;
    return () => {
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.remove();
      videoRef.current = null;
    };
  }, []);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let gaveUp = false;
    let last = -1;
    let mark = -1;
    let timer = 0;
    const stop = () => {
      if (gaveUp) return;
      gaveUp = true;
      window.clearTimeout(timer);
      stuckRef.current();
    };
    const arm = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (video.ended || video.currentTime !== last) return;
        if (video.readyState < 3) stop();
      }, 8000);
    };
    const moved = () => {
      last = video.currentTime;
      window.clearTimeout(timer);
    };
    video.addEventListener('error', stop);
    video.addEventListener('waiting', arm);
    video.addEventListener('stalled', arm);
    video.addEventListener('timeupdate', moved);
    video.addEventListener('canplay', moved);
    const tick = window.setInterval(() => {
      if (gaveUp || video.paused || video.ended) return;
      if (video.currentTime > 0 && video.currentTime === mark) stop();
      mark = video.currentTime;
    }, 8000);
    if (video.src !== src) video.src = src;
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(tick);
      video.removeEventListener('error', stop);
      video.removeEventListener('waiting', arm);
      video.removeEventListener('stalled', arm);
      video.removeEventListener('timeupdate', moved);
      video.removeEventListener('canplay', moved);
    };
  }, [src]);
  useEffect(() => {
    const video = videoRef.current;
    const inline = host.current as unknown as HTMLElement | null;
    if (!video || !inline || !large) return;
    const playing = !video.paused && !video.ended;
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;width:100vw;height:100dvh;z-index:2147483000;background:#000;overflow:hidden';
    video.style.cssText = 'position:absolute;top:0;right:0;bottom:0;left:0;width:100%;height:100%;object-fit:contain;background:#000';
    overlay.appendChild(video);
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Close';
    close.style.cssText = 'position:absolute;top:18px;right:18px;z-index:2;background:#292524;color:#fff;font-weight:800;font-size:16px;border:0;border-radius:12px;padding:10px 16px';
    close.onclick = () => closeRef.current();
    overlay.appendChild(close);
    document.body.appendChild(overlay);
    if (playing) void video.play().catch(() => undefined);
    return () => {
      overlay.remove();
      video.style.cssText = 'position:absolute;top:0;right:0;bottom:0;left:0;width:100%;height:100%;object-fit:contain;background:#1c1917';
      inline.appendChild(video);
      if (playing) void video.play().catch(() => undefined);
    };
  }, [large]);
  const fillScreen = () => {
    const video = videoRef.current;
    if (window.innerWidth >= 900 && video) {
      const request = video.requestFullscreen?.bind(video);
      if (request) {
        try {
          const result = request() as Promise<void> | void;
          if (result && typeof result.catch === 'function') void result.catch(() => onLarge());
          return;
        } catch {
          onLarge();
          return;
        }
      }
    }
    onLarge();
  };
  return (
    <View>
      <View ref={host} style={boxed ? styles.videoBox : styles.videoFrame} />
      {large ? null : (
        <Pressable style={styles.videoSize} onPress={fillScreen}>
          <Text style={styles.videoSizeText}>Full screen</Text>
        </Pressable>
      )}
    </View>
  );
}

export function VideoPreview({ uri, boxed }: { uri?: string; boxed?: boolean }) {
  const file = resolveStoredUri(uri);
  const [play, setPlay] = useState(false);
  const [src, setSrc] = useState('');
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  const [large, setLarge] = useState(false);
  const direct = useRef('');
  useEffect(() => {
    if (!play) return;
    let live = true;
    let objectUrl = '';
    const load = async () => {
      if (!file) {
        setSrc('');
        return;
      }
      const cached = openedVideos.get(file);
      if (cached) {
        setSrc(cached);
        return;
      }
      if (Platform.OS !== 'web') {
        setOpening(true);
        setFailed(false);
        try {
          const local = await phonePlayableVideo(file);
          if (!live) return;
          openedVideos.set(file, local);
          setSrc(local);
        } catch {
          if (live) setFailed(true);
        } finally {
          if (live) setOpening(false);
        }
        return;
      }
      if (uri.startsWith('http')) {
        direct.current = cleanVideoUri(uri);
        const fragmented = await remoteLooksFragmented(direct.current).catch(() => false);
        if (!live) return;
        if (!fragmented) {
          setSrc(direct.current);
          return;
        }
      } else if (uri.startsWith('idb:')) {
        const blob = await readStoredBlob(uri).catch(() => null);
        if (!live || !blob) return;
        const head = new Uint8Array(await blob.slice(0, 8192).arrayBuffer());
        if (!looksFragmented(head)) {
          objectUrl = URL.createObjectURL(blob.type.startsWith('video/') ? blob : new Blob([blob], { type: 'video/mp4' }));
          direct.current = objectUrl;
          setSrc(objectUrl);
          return;
        }
        direct.current = uri;
      } else if (uri.startsWith('blob:') || uri.startsWith('data:')) {
        direct.current = cleanVideoUri(uri);
        setSrc(direct.current);
        return;
      } else {
        direct.current = uri;
        setSrc(uri);
        return;
      }
      setOpening(true);
      try {
        const blob = await videoBlob(direct.current || uri);
        const fixed = await flattenIfFragmented(blob);
        if (!live) return;
        objectUrl = URL.createObjectURL(fixed);
        openedVideos.set(uri, objectUrl);
        objectUrl = '';
        setSrc(openedVideos.get(uri) || '');
      } catch {
        if (live && direct.current.startsWith('http')) setSrc(direct.current);
        else if (live) setFailed(true);
      } finally {
        if (live) setOpening(false);
      }
    };
    void load();
    return () => {
      live = false;
      if (objectUrl && !openedVideos.has(uri || '')) URL.revokeObjectURL(objectUrl);
    };
  }, [play, uri]);
  const openWholeFile = async () => {
    if (!uri || openedVideos.has(uri) || opening) return;
    setOpening(true);
    setFailed(false);
    try {
      const blob = await videoBlob(direct.current || uri);
      const fixed = await flattenIfFragmented(blob);
      const objectUrl = URL.createObjectURL(fixed);
      openedVideos.set(uri, objectUrl);
      setSrc(objectUrl);
    } catch {
      if (direct.current.startsWith('http')) setSrc(direct.current);
      else setFailed(true);
    } finally {
      setOpening(false);
    }
  };
  if (!play || (!src && !opening && !failed)) {
    return (
      <Pressable style={boxed ? styles.videoBox : styles.videoFrame} onPress={() => setPlay(true)}>
        <Text style={styles.playMark}>Play</Text>
      </Pressable>
    );
  }
  if (opening) {
    return (
      <View style={boxed ? styles.videoBox : styles.videoFrame}>
        <Text style={styles.playMark}>Opening Video</Text>
      </View>
    );
  }
  if (failed || !src) {
    return (
      <View style={boxed ? styles.videoBox : styles.videoFrame}>
        <Text style={styles.playMark}>This video could not be opened</Text>
      </View>
    );
  }
  if (Platform.OS === 'web') {
    return (
      <View>
        <WebVideo src={src} large={large} boxed={boxed} onLarge={() => setLarge(true)} onClose={() => setLarge(false)} onStuck={() => { if (uri && openedVideos.has(uri)) setFailed(true); else void openWholeFile(); }} />
      </View>
    );
  }
  return <NativeVideo uri={src} />;
}

function NativeVideo({ uri }: { uri: string }) {
  const player = useVideoPlayer(null, (player) => {
    player.loop = false;
  });
  useEffect(() => {
    player.replace(uri);
    return () => {
      player.pause();
    };
  }, [player, uri]);
  return <VideoView player={player} style={styles.videoFill} nativeControls contentFit="contain" allowsPictureInPicture={false} />;
}

function spotPhoto(photo?: { localUri?: string; remoteUrl?: string }) {
  if (!photo) return '';
  const local = resolveStoredUri(photo.localUri);
  if (local && !local.startsWith('http')) return local;
  return photo.remoteUrl || local || '';
}

function ThumbRow({ photos, onOpen, onRemove }: { photos: { id: string; localUri?: string; remoteUrl?: string }[]; onOpen: (uri: string) => void; onRemove?: (photoId: string) => void }) {
  if (!photos.length) return null;
  return (
    <View style={styles.thumbRow}>
      {photos.map((photo) => (
        <View key={photo.id} style={styles.thumbSlot}>
          <MediaImage uri={resolveStoredUri(photo.localUri) || photo.remoteUrl || ''} remoteUrl={photo.remoteUrl} style={styles.thumbFill} onOpen={onOpen} enlarge={false} />
          {onRemove ? (
            <Pressable style={styles.photoX} onPress={() => onRemove(photo.id)} hitSlop={8}>
              <Text style={styles.photoXText}>×</Text>
            </Pressable>
          ) : null}
        </View>
      ))}
    </View>
  );
}

function RemovablePhoto({ uri, style, wide, onOpen, onRemove }: { uri: string; style: StyleProp<ImageStyle>; wide?: boolean; onOpen: (uri: string) => void; onRemove: () => void }) {
  return (
    <View style={[styles.photoWrap, wide && styles.photoWrapWide]}>
      <MediaImage uri={uri} style={style} onOpen={onOpen} />
      <Pressable style={styles.photoX} onPress={onRemove} hitSlop={8}>
        <Text style={styles.photoXText}>×</Text>
      </Pressable>
    </View>
  );
}

function MediaImage({ uri, remoteUrl, style, onOpen, enlarge = true }: { uri: string; remoteUrl?: string; style: StyleProp<ImageStyle>; onOpen?: (uri: string) => void; enlarge?: boolean }) {
  const local = uri && !uri.startsWith('http') ? uri : undefined;
  const remote = uri.startsWith('http') ? uri : remoteUrl;
  const display = useDisplayUri(local, remote?.startsWith('http') ? remote : undefined);
  const shown = display.uri || (Platform.OS === 'web' ? uri : local && !local.startsWith('idb:') ? local : '');
  const localFile = !!shown && !shown.startsWith('http') && !shown.startsWith('blob:') && !shown.startsWith('data:') && !shown.startsWith('idb:');
  const [grid, setGrid] = useState<ImageRef | null>(() => (Platform.OS === 'ios' && localFile ? gridPhotos.get(shown) ?? null : null));
  const [gridFailed, setGridFailed] = useState(false);
  useEffect(() => {
    if (Platform.OS !== 'ios' || !localFile) return;
    const known = gridPhotos.get(shown);
    if (known) {
      setGrid(known);
      setGridFailed(false);
      return;
    }
    let live = true;
    setGrid(null);
    setGridFailed(false);
    void loadGridPhoto(shown).then((ref) => {
      if (live) setGrid(ref);
    }).catch(() => {
      if (live) setGridFailed(true);
    });
    return () => {
      live = false;
    };
  }, [localFile, shown]);
  const frame = [style, { overflow: 'hidden' as const, position: 'relative' as const }];
  const source = Platform.OS === 'ios' && localFile && !gridFailed ? grid : shown;
  if (!source) return <View style={style} />;
  const image = (
    <PhotoImage
      source={source}
      style={StyleSheet.absoluteFill}
      contentFit="cover"
      allowDownscaling
      cachePolicy={typeof source === 'string' && source.startsWith('http') ? 'memory-disk' : Platform.OS === 'ios' ? 'memory' : 'disk'}
      transition={0}
      onError={display.failRemote}
    />
  );
  if (!onOpen) return <View style={frame}>{image}</View>;
  return (
    <Pressable
      style={frame}
      onPress={() => {
        const localOpen = display.uri && !display.uri.startsWith('http') ? display.uri : local && !local.startsWith('idb:') ? local : '';
        const open = localOpen || shown;
        if (!uri.startsWith('idb:')) {
          onOpen(open);
          return;
        }
        void readStoredBlob(uri)
          .then((blob) => onOpen(blob ? URL.createObjectURL(blob) : shown))
          .catch(() => onOpen(shown));
      }}
    >
      {image}
      {enlarge ? <Text style={styles.enlarge}>Enlarge</Text> : null}
    </Pressable>
  );
}

function DateSheet({ value, onPick, onClose }: { value: string; onPick: (iso: string) => void; onClose: () => void }) {
  const [year, month] = value.split('-').map(Number);
  const [cursor, setCursor] = useState({ year: year || 2026, month: month || 1 });
  const count = new Date(cursor.year, cursor.month, 0).getDate();
  const pad = new Date(cursor.year, cursor.month - 1, 1).getDay();
  const cells = [...Array(pad).fill(0), ...Array.from({ length: count }, (_, index) => index + 1)];
  const label = new Date(cursor.year, cursor.month - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

  return (
    <View style={styles.calendar}>
      <View style={styles.calHead}>
        <Pressable onPress={() => setCursor((item) => item.month === 1 ? { year: item.year - 1, month: 12 } : { ...item, month: item.month - 1 })}><Text style={styles.calNav}>‹</Text></Pressable>
        <Text style={styles.spotTitle}>{label}</Text>
        <Pressable onPress={() => setCursor((item) => item.month === 12 ? { year: item.year + 1, month: 1 } : { ...item, month: item.month + 1 })}><Text style={styles.calNav}>›</Text></Pressable>
      </View>
      <View style={styles.days}>
        {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((day, index) => <Text key={`${day}${index}`} style={styles.dow}>{day}</Text>)}
        {cells.map((day, index) => {
          const iso = `${cursor.year}-${String(cursor.month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
          return (
            <Pressable key={`${day}-${index}`} style={styles.day} onPress={() => day && onPick(iso)}>
              <Text style={[styles.dayText, iso === value && styles.dayOn]}>{day || ''}</Text>
            </Pressable>
          );
        })}
      </View>
      <Pressable onPress={onClose}><Text style={styles.remove}>Close</Text></Pressable>
    </View>
  );
}

export function freshInspection() {
  return emptySide();
}

const styles = StyleSheet.create({
  intro: { color: theme.muted, fontSize: 15, lineHeight: 21, marginBottom: 8 },
  warnBox: { backgroundColor: '#F8E7C8', borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, marginTop: 10, marginBottom: 4 },
  warnText: { color: '#6A4518', fontSize: 15, lineHeight: 21, fontWeight: '800' },
  label: { color: theme.text, fontWeight: '600', marginTop: 14, marginBottom: 6 },
  section: { color: theme.text, fontSize: 20, fontWeight: '700', marginTop: 26 },
  help: { color: theme.muted, marginTop: 4, marginBottom: 8, lineHeight: 20 },
  input: { backgroundColor: theme.input, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 14, color: theme.text, fontSize: 16 },
  inputText: { color: theme.text, fontSize: 16 },
  lowFuel: { color: theme.danger, fontWeight: '800' },
  notes: { minHeight: 90, textAlignVertical: 'top' },
  row: { flexDirection: 'row', gap: 10 },
  col: { flex: 1 },
  menu: { backgroundColor: theme.card, borderRadius: 12, borderWidth: 1, borderColor: theme.line, marginTop: 8 },
  menuItem: { padding: 12 },
  spot: { backgroundColor: theme.card, borderRadius: 16, borderWidth: 1, borderColor: theme.line, padding: 14, marginTop: 12 },
  spotTitle: { color: theme.text, fontSize: 17, fontWeight: '700' },
  choiceRow: { flexDirection: 'row', gap: 8, marginTop: 10 },
  choice: { flex: 1, backgroundColor: theme.input, borderRadius: 12, paddingVertical: 16, alignItems: 'center' },
  choiceOk: { backgroundColor: theme.green },
  choiceIssue: { backgroundColor: '#fff4dc', borderWidth: 2, borderColor: '#c2410c' },
  choiceIssueOn: { backgroundColor: '#c2410c', borderColor: '#c2410c' },
  choiceText: { color: theme.text, fontWeight: '700' },
  choiceIssueText: { color: '#9a3412' },
  choiceTextOn: { color: theme.white },
  photoRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  photoWrap: { position: 'relative', alignSelf: 'flex-start' },
  photoWrapWide: { alignSelf: 'stretch', width: '100%' },
  photoX: { position: 'absolute', top: 4, right: 4, zIndex: 2, width: 26, height: 26, borderRadius: 13, backgroundColor: 'rgba(28,25,23,0.72)', alignItems: 'center', justifyContent: 'center' },
  photoXText: { color: '#fff', fontWeight: '800', fontSize: 18, lineHeight: 20 },
  thumb: { width: 92, height: 92, borderRadius: 10, backgroundColor: theme.input },
  compare: { flexDirection: 'row', gap: 8, marginTop: 8, alignItems: 'flex-start', overflow: 'hidden' },
  compareCol: { flex: 1, minWidth: 0, overflow: 'hidden' },
  compareLabel: { color: theme.muted, fontSize: 12, fontWeight: '700', marginBottom: 4 },
  checkoutIssue: { alignSelf: 'flex-start', marginTop: 6, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8, backgroundColor: '#c2410c', color: '#fff', fontSize: 15, fontWeight: '800' },
  compareShot: { width: '100%', height: 150, borderRadius: 12, backgroundColor: theme.input },
  thumbRow: { flexDirection: 'row', gap: 4, marginTop: 6, width: '100%' },
  thumbSlot: { flex: 1, minWidth: 0, aspectRatio: 1, position: 'relative' },
  thumbFill: { width: '100%', height: '100%', borderRadius: 8, backgroundColor: theme.input },
  addPhoto: { borderWidth: 1, borderColor: theme.action, borderRadius: 10, paddingVertical: 10, alignItems: 'center', marginTop: 8 },
  addPhotoText: { color: theme.action, fontWeight: '800', fontSize: 14 },
  compareFrame: { width: '100%', minHeight: 150, borderRadius: 12, backgroundColor: theme.input, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  blank: { borderWidth: 1, borderStyle: 'dashed', borderColor: theme.accent, backgroundColor: theme.card },
  blankText: { color: theme.accent, fontWeight: '700', textAlign: 'center', padding: 12 },
  compareNote: { color: theme.text, fontSize: 13, marginTop: 6, lineHeight: 18 },
  enlarge: { position: 'absolute', right: 6, bottom: 6, color: theme.white, backgroundColor: 'rgba(0,0,0,0.45)', overflow: 'hidden', borderRadius: 8, paddingHorizontal: 6, paddingVertical: 2, fontSize: 11 },
  zoomTap: { position: 'relative' },
  ghost: { borderWidth: 1, borderColor: theme.line, borderRadius: 12, paddingVertical: 12, alignItems: 'center', marginTop: 10, borderStyle: 'dashed' },
  ghostText: { color: theme.text, fontWeight: '600' },
  count: { color: theme.green, marginTop: 6, fontSize: 13 },
  videoFrame: { position: 'relative', marginTop: 10, height: 220, borderRadius: 12, overflow: 'hidden', backgroundColor: '#1c1917', alignItems: 'center', justifyContent: 'center' },
  videoFill: { width: '100%', height: 220, backgroundColor: '#1c1917' },
  videoBox: { position: 'relative', marginTop: 8, width: '100%', aspectRatio: 1, borderRadius: 12, overflow: 'hidden', backgroundColor: '#1c1917', alignItems: 'center', justifyContent: 'center' },
  videoSize: { alignSelf: 'flex-end', marginTop: 8, paddingHorizontal: 12, paddingVertical: 8 },
  videoSizeText: { color: theme.action, fontWeight: '800', fontSize: 15 },
  playMark: { color: '#fff', fontWeight: '800', fontSize: 18 },
  videoBtn: { backgroundColor: theme.action, borderRadius: 14, paddingVertical: 16, alignItems: 'center', marginTop: 12 },
  videoBtnText: { color: theme.ink, fontWeight: '800', fontSize: 16 },
  error: { color: theme.danger, marginTop: 14, fontWeight: '600' },
  save: { backgroundColor: theme.action, borderRadius: 14, paddingVertical: 16, alignItems: 'center', marginTop: 18 },
  savePressed: { opacity: 0.55 },
  saveText: { color: theme.ink, fontWeight: '800', fontSize: 16 },
  cancelInspection: { alignItems: 'center', marginTop: 14, paddingVertical: 8 },
  cancelInspectionText: { color: theme.danger, fontWeight: '700', fontSize: 15 },
  cancelWide: { backgroundColor: theme.danger, borderRadius: 14, paddingVertical: 16, alignItems: 'center', marginTop: 18 },
  calendar: { backgroundColor: theme.card, borderRadius: 16, padding: 12, marginTop: 8, borderWidth: 1, borderColor: theme.line },
  calHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  calNav: { fontSize: 24, color: theme.accent, paddingHorizontal: 8 },
  days: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 8 },
  dow: { width: '14.28%', textAlign: 'center', color: theme.muted, fontSize: 12 },
  day: { width: '14.28%', paddingVertical: 8, alignItems: 'center' },
  dayText: { color: theme.text },
  dayOn: { backgroundColor: theme.accent, color: theme.white, overflow: 'hidden', borderRadius: 12, paddingHorizontal: 8 },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(28,25,23,0.45)', justifyContent: 'center', padding: 24 },
  modalCard: { backgroundColor: theme.card, borderRadius: 16, padding: 18, maxHeight: '85%' },
});
