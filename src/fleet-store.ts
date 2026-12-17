import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { AppState, Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { addDoc, collection, deleteDoc, deleteField, doc, getDoc, getDocs, getDocsFromServer, limit, onSnapshot, orderBy, query, serverTimestamp, startAfter, updateDoc, where, type QueryDocumentSnapshot } from 'firebase/firestore';
import { auth, db } from './firebase';
import { currentOwnerId } from './account';
import { contentTypeFor, deleteStoredFile, fingerprint, isStoredFile, mediaByteSize, persistMedia, resolveStoredUri } from './media';
import { beginUpload, deleteStoredObject, onWalkaroundUploadHoldReleased, walkaroundUploadHeld } from './r2';
import { holdUploadService, releaseUploadService } from '../modules/upload-service/src';
import { reportProblem } from './problem-report';
import { noteInspectionSaved } from './review-prompt';
import { KEPT_RENTALS, ONE_YEAR_MS, rentalPastOneYear } from './retention';
import { trialFileStart, trialFilesShouldBeDeleted } from './billing';

export const SPOTS = [
  { id: 'tires', label: 'Tires & wheels' },
  { id: 'front', label: 'Body — front' },
  { id: 'left', label: 'Body — left side' },
  { id: 'right', label: 'Body — right side' },
  { id: 'rear', label: 'Body — rear' },
  { id: 'windshield', label: 'Windows' },
  { id: 'accessories', label: 'Accessories & gear' },
  { id: 'other', label: 'Other' },
] as const;

export type SpotId = (typeof SPOTS)[number]['id'];

export type PhotoRef = {
  id: string;
  localUri: string;
  remoteUrl?: string;
  addedAt?: string;
  serverAddedAt?: string;
  sha256?: string;
  sha256Mismatch?: boolean;
};

export type SpotRecord = {
  status: 'ok' | 'issue' | '';
  note: string;
  notedAt?: string;
  photos: PhotoRef[];
};

export type InspectionSide = {
  date: string;
  fuel: string;
  miles: string;
  hours: string;
  notes: string;
  notesAt?: string;
  savedAt?: string;
  serverSavedAt?: string;
  videoUri?: string;
  videoUrl?: string;
  videoAddedAt?: string;
  videoServerAddedAt?: string;
  videoSha256?: string;
  videoOverLimit?: boolean;
  spots: Record<SpotId, SpotRecord>;
};

export type LocalRental = {
  localId: string;
  remoteId?: string;
  vehicleId: string;
  renterName: string;
  checkout: InspectionSide;
  checkin?: InspectionSide;
  status: 'out' | 'closed';
  sync: 'pending' | 'synced' | 'error';
  syncError?: string;
  createdAt: number;
  serverReceivedAt?: number;
};

export type CoverPhoto = {
  vehicleId: string;
  localUri: string;
  remoteUrl?: string;
  addedAt?: string;
  sync: 'pending' | 'synced' | 'error';
};

const RENTALS_KEY = 'fleet.rentals.v1';
const OPEN_CARDS_KEY = 'fleet.open-cards.v1';
const COVERS_KEY = 'fleet.covers.v1';
const VEHICLES_KEY = 'fleet.vehicles.v1';
const VEHICLE_CACHE = 'fleet-data-v1';
const VEHICLE_CACHE_URL = '/__fleet_vehicles.json';

export type CachedVehicle = {
  id: string;
  nickname?: string;
  yearMakeModel?: string;
  specs?: string;
  vin?: string;
  ownerId?: string;
  status?: string;
  renterName?: string;
  photoUrl?: string;
  photoAddedAt?: string;
  onPlan?: boolean;
};

export function vehicleIdLine(value?: string) {
  const raw = (value || '').trim().toUpperCase();
  if (!raw) return '';
  const compact = raw.replace(/[^A-Z0-9]/g, '');
  if (/^[A-HJ-NPR-Z0-9]{17}$/.test(compact)) return `VIN ${compact}`;
  return `Hull ${raw}`;
}

async function readVehicleCache(url = VEHICLE_CACHE_URL) {
  if (typeof caches === 'undefined') return [] as CachedVehicle[];
  const cache = await caches.open(VEHICLE_CACHE);
  const response = await cache.match(url);
  if (!response) return [] as CachedVehicle[];
  const data = (await response.json()) as CachedVehicle[];
  return Array.isArray(data) ? data : [];
}

async function writeVehicleCache(vehicles: CachedVehicle[], url = VEHICLE_CACHE_URL) {
  if (typeof caches === 'undefined') return;
  const cache = await caches.open(VEHICLE_CACHE);
  await cache.put(url, new Response(JSON.stringify(vehicles), { headers: { 'Content-Type': 'application/json' } }));
}

function vehicleCacheKey() {
  const uid = auth.currentUser?.uid;
  return uid ? `${VEHICLES_KEY}.${uid}` : '';
}

export async function loadCachedVehicles() {
  const uid = auth.currentUser?.uid;
  const key = vehicleCacheKey();
  if (!uid || !key) return [];
  const url = `${VEHICLE_CACHE_URL}?owner=${uid}`;
  const stored = await readJson<CachedVehicle[]>(key, []);
  const cached = await readVehicleCache(url).catch(() => [] as CachedVehicle[]);
  const scoped = (cached.length >= stored.length ? cached : stored).filter((item) => item.ownerId === uid);
  if (scoped.length) return scoped;
  const legacyStored = await readJson<CachedVehicle[]>(VEHICLES_KEY, []);
  const legacyCached = await readVehicleCache().catch(() => [] as CachedVehicle[]);
  const legacy = (legacyCached.length >= legacyStored.length ? legacyCached : legacyStored).filter((item) => item.ownerId === uid);
  if (legacy.length) await saveCachedVehicles(legacy);
  return legacy;
}

export async function saveCachedVehicles(vehicles: CachedVehicle[], allowEmpty = false) {
  const uid = auth.currentUser?.uid;
  const key = vehicleCacheKey();
  if (!uid || !key) return;
  const mine = vehicles.filter((item) => item.ownerId === uid);
  if (!mine.length && !allowEmpty) return;
  await AsyncStorage.setItem(key, JSON.stringify(mine));
  await writeVehicleCache(mine, `${VEHICLE_CACHE_URL}?owner=${uid}`).catch(() => undefined);
  emit();
}

const listeners = new Set<() => void>();

export function subscribeFleet(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emit() {
  listeners.forEach((listener) => listener());
}

export function todayIso() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

export function formatStamp(iso?: string) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function stampNow() {
  return new Date().toISOString();
}

export const uploadWaitingNote = 'Files are saved on this phone. This could take a few minutes to finish. This notice goes away when the photos and video are uploaded to storage. Keep the app open until that finishes. If this was done offline, the upload happens when the internet connection is back.';

export function clocksDisagree(phone?: string, server?: string) {
  if (!phone || !server) return false;
  const left = Date.parse(phone);
  const right = Date.parse(server);
  if (Number.isNaN(left) || Number.isNaN(right)) return false;
  return Math.abs(left - right) > 5 * 60 * 1000;
}

async function knownOnline() {
  if (Platform.OS === 'web') return typeof navigator === 'undefined' || navigator.onLine !== false;
  const state = await Promise.race([
    NetInfo.fetch().catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 700)),
  ]);
  if (!state || state.isConnected === false || state.isInternetReachable === false) return false;
  return state.isConnected === true;
}

async function serverNow() {
  if (Platform.OS !== 'web') {
    const state = await Promise.race([
      NetInfo.fetch().catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 700)),
    ]);
    if (state && state.isConnected === false) return undefined;
  } else if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return undefined;
  }
  try {
    return await Promise.race([
      (async () => {
        const ref = await addDoc(collection(db, 'clock'), { at: serverTimestamp() });
        const snap = await getDoc(ref);
        await deleteDoc(ref).catch(() => undefined);
        const at = snap.get('at') as { toMillis?: () => number } | undefined;
        const ms = at?.toMillis?.();
        return ms ? new Date(ms).toISOString() : undefined;
      })(),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 8000)),
    ]);
  } catch {
    return undefined;
  }
}

/** Phone time plus the server clock. The server time stays empty when there is no connection. */
export async function proofTimes() {
  const savedAt = stampNow();
  const serverSavedAt = await serverNow();
  return { savedAt, serverSavedAt };
}

/** Stamp the inspection at the moment it is saved. Photo times are already set when each photo was added. */
export async function stampSide(side: InspectionSide): Promise<InspectionSide> {
  const savedAt = stampNow();
  const serverSavedAt = await serverNow();
  const spots = {} as Record<SpotId, SpotRecord>;
  for (const spot of SPOTS) {
    const current = side.spots[spot.id] ?? { status: '' as const, note: '', photos: [] };
    spots[spot.id] = { ...current, notedAt: current.note.trim() ? current.notedAt || savedAt : undefined };
  }
  return { ...side, date: todayIso(), savedAt, serverSavedAt, notesAt: side.notes.trim() ? side.notesAt || savedAt : undefined, spots };
}

export function formatDay(iso?: string) {
  if (!iso) return '';
  const [year, month, day] = iso.split('-').map(Number);
  if (!year || !month || !day) return iso;
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function emptySide(date = todayIso()): InspectionSide {
  const spots = {} as Record<SpotId, SpotRecord>;
  for (const spot of SPOTS) {
    spots[spot.id] = { status: 'ok', note: '', photos: [] };
  }
  return { date, fuel: 'Not recorded', miles: '', hours: '', notes: '', spots };
}

export function isOutStatus(status?: string) {
  return status === 'Out on rent' || status === 'On Rent';
}

const FUEL_LEVEL: Record<string, number> = {
  empty: 0,
  '1/4': 1,
  '1/4 tank': 1,
  '1/2': 2,
  '1/2 tank': 2,
  '3/4': 3,
  '3/4 tank': 3,
  full: 4,
};

function fuelRank(value?: string) {
  const text = (value || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!text || text === 'not recorded') return undefined;
  return FUEL_LEVEL[text];
}

export function returnFuelIsLower(out?: string, back?: string) {
  const left = fuelRank(out);
  const right = fuelRank(back);
  if (left === undefined || right === undefined) return false;
  return right < left;
}

function id() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function readJson<T>(key: string, fallback: T): Promise<T> {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

async function writeJson(key: string, value: unknown) {
  await AsyncStorage.setItem(key, JSON.stringify(value));
  emit();
}

export async function loadRentals() {
  const rentals = await readJson<LocalRental[]>(RENTALS_KEY, []);
  return rentals.map((rental) => ({
    ...rental,
    checkout: ensureSide(rental.checkout),
    checkin: rental.checkin ? ensureSide(rental.checkin) : undefined,
  }));
}

function ensureSide(side?: InspectionSide): InspectionSide {
  if (!side?.spots) return emptySide(side?.date);
  let missing = false;
  const spots = { ...side.spots };
  for (const spot of SPOTS) {
    if (!spots[spot.id]) {
      spots[spot.id] = { status: '', note: '', photos: [] };
      missing = true;
    }
  }
  return missing ? { ...side, spots } : side;
}

export async function loadCovers() {
  return readJson<CoverPhoto[]>(COVERS_KEY, []);
}

async function saveRentals(rentals: LocalRental[]) {
  await writeJson(RENTALS_KEY, rentals);
  await keepOpenCards(rentals).catch(() => undefined);
}

async function saveCovers(covers: CoverPhoto[]) {
  await writeJson(COVERS_KEY, covers);
}

const HISTORY_ON_PHONE = 20;

function hasOnlyLocalMedia(rental: LocalRental) {
  const sides = [rental.checkout, rental.checkin].filter((side): side is InspectionSide => !!side);
  return sides.some((side) => {
    if (isStoredFile(side.videoUri) && !side.videoUrl) return true;
    return SPOTS.some((spot) => side.spots[spot.id]?.photos.some((photo) => isStoredFile(photo.localUri) && !photo.remoteUrl));
  });
}

async function dropMatchedPhoneFiles(side: InspectionSide): Promise<InspectionSide> {
  const spots = {} as Record<SpotId, SpotRecord>;
  for (const spot of SPOTS) {
    const current = side.spots[spot.id] ?? { status: '' as const, note: '', photos: [] };
    const photos: PhotoRef[] = [];
    for (const photo of current.photos) {
      if (photo.remoteUrl && isStoredFile(photo.localUri)) {
        await deleteStoredFile(photo.localUri);
        photos.push({ ...photo, localUri: '' });
        continue;
      }
      photos.push(photo);
    }
    spots[spot.id] = { ...current, photos };
  }
  let videoUri = side.videoUri;
  if (side.videoUrl && isStoredFile(videoUri)) {
    await deleteStoredFile(videoUri);
    videoUri = undefined;
  }
  return { ...side, spots, videoUri };
}

async function releaseServerBackedFiles(rental: LocalRental) {
  for (const side of [rental.checkout, rental.checkin]) {
    if (!side) continue;
    if (isStoredFile(side.videoUri) && side.videoUrl) await deleteStoredFile(side.videoUri).catch(() => undefined);
    for (const spot of SPOTS) {
      for (const photo of side.spots[spot.id]?.photos || []) {
        if (isStoredFile(photo.localUri) && photo.remoteUrl) await deleteStoredFile(photo.localUri).catch(() => undefined);
      }
    }
  }
}

async function prunePhoneRentals(rentals: LocalRental[]) {
  const keep = new Set<string>();
  const closedByVehicle = new Map<string, LocalRental[]>();
  for (const rental of rentals) {
    if (rental.status === 'out' || rental.sync !== 'synced' || hasOnlyLocalMedia(rental)) {
      keep.add(rental.localId);
      continue;
    }
    const list = closedByVehicle.get(rental.vehicleId) ?? [];
    list.push(rental);
    closedByVehicle.set(rental.vehicleId, list);
  }
  for (const list of closedByVehicle.values()) {
    list.sort((a, b) => b.createdAt - a.createdAt);
    for (const rental of list.slice(0, HISTORY_ON_PHONE)) keep.add(rental.localId);
  }
  for (const rental of rentals) {
    if (!keep.has(rental.localId)) await releaseServerBackedFiles(rental);
  }
  const kept: LocalRental[] = [];
  for (const rental of rentals) {
    if (!keep.has(rental.localId)) continue;
    if (rental.status === 'out' || rental.sync !== 'synced') {
      kept.push(rental);
      continue;
    }
    kept.push({
      ...rental,
      checkout: await dropMatchedPhoneFiles(rental.checkout),
      checkin: rental.checkin ? await dropMatchedPhoneFiles(rental.checkin) : rental.checkin,
    });
  }
  return kept;
}

function rentalFingerprint(rental: LocalRental) {
  const photos = (side?: InspectionSide) => (side ? SPOTS.map((spot) => side.spots[spot.id]?.photos?.length || 0).join(',') : '');
  const video = (side?: InspectionSide) => side?.videoUrl || '';
  return [
    rental.localId,
    rental.remoteId || '',
    rental.vehicleId,
    rental.status,
    rental.sync,
    rental.renterName,
    rental.checkout?.date || '',
    rental.checkin?.date || '',
    photos(rental.checkout),
    photos(rental.checkin),
    video(rental.checkout),
    video(rental.checkin),
  ].join('|');
}

function sameStoredRentals(a: LocalRental[], b: LocalRental[]) {
  const left = a.map(rentalFingerprint).sort();
  const right = b.map(rentalFingerprint).sort();
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

async function storeRentalsIfChanged(current: LocalRental[], next: LocalRental[]) {
  const pruned = await prunePhoneRentals(next);
  if (!sameStoredRentals(current, pruned)) await saveRentals(pruned);
  return pruned;
}

/** Keep server rental cards on the phone so a machine still shows out on rent with no service. */
export async function rememberRentals(incoming: LocalRental[]) {
  const local = await loadRentals();
  if (!incoming.length) return local;
  const stored = await storeRentalsIfChanged(local, mergeRentalLists(local, incoming));
  void cacheOpenCheckoutMedia();
  return stored;
}

async function storeSideMedia(side: InspectionSide) {
  let changed = false;
  const spots = { ...side.spots };
  for (const spot of SPOTS) {
    const current = spots[spot.id] ?? { status: '' as const, note: '', photos: [] as PhotoRef[] };
    const photos: PhotoRef[] = [];
    for (const photo of current.photos) {
      if (isStoredFile(photo.localUri) || !photo.remoteUrl?.startsWith('http')) {
        photos.push(photo);
        continue;
      }
      try {
        photos.push({ ...photo, localUri: await persistMedia(photo.remoteUrl, 'jpg') });
        changed = true;
      } catch {
        photos.push(photo);
      }
    }
    spots[spot.id] = { ...current, photos };
  }
  let videoUri = side.videoUri;
  if (!isStoredFile(videoUri) && side.videoUrl?.startsWith('http') && !side.videoOverLimit) {
    try {
      videoUri = await persistMedia(side.videoUrl, 'mp4');
      changed = true;
    } catch {
      // The remote video stays until the next time this phone has service.
    }
  }
  return changed ? { ...side, spots, videoUri } : side;
}

let cachingMedia = false;
let cacheAgain = false;

/** Save checkout photos and video on this phone for every machine that is still out. */
export async function cacheOpenCheckoutMedia() {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  if (cachingMedia) {
    cacheAgain = true;
    return;
  }
  cachingMedia = true;
  try {
    do {
      cacheAgain = false;
      const rentals = await loadRentals();
      let changed = false;
      const next: LocalRental[] = [];
      for (const rental of rentals) {
        if (rentalIsReturned(rental)) {
          next.push(rental);
          continue;
        }
        const checkout = await storeSideMedia(rental.checkout);
        if (checkout !== rental.checkout) {
          changed = true;
          next.push({ ...rental, checkout });
        } else {
          next.push(rental);
        }
      }
      if (changed) await saveRentals(next);
    } while (cacheAgain);
  } finally {
    cachingMedia = false;
  }
}

export function rentalIsReturned(rental: { status?: string; checkin?: unknown }) {
  return rental.status === 'closed' || !!rental.checkin;
}

function rentalEventTime(rental: { createdAt?: number; status?: string; checkin?: unknown; checkout?: { savedAt?: string } }) {
  const checkin = rental.checkin && typeof rental.checkin === 'object' ? rental.checkin as { savedAt?: string } : undefined;
  const stamp = rentalIsReturned(rental) ? checkin?.savedAt || rental.checkout?.savedAt : rental.checkout?.savedAt;
  const parsed = Date.parse(stamp || '');
  return Number.isFinite(parsed) && parsed > 0 ? parsed : rental.createdAt || 0;
}

/** A return saved on this phone that has not reached the server yet, and no newer checkout is already on the phone. */
export function pendingLocalReturn(rentals: { vehicleId?: string; status?: string; sync?: string; checkin?: unknown; checkout?: { savedAt?: string }; createdAt?: number }[], vehicleId: string) {
  let newestOpen = 0;
  for (const rental of rentals) {
    if (rental.vehicleId !== vehicleId || rentalIsReturned(rental)) continue;
    newestOpen = Math.max(newestOpen, rentalEventTime(rental));
  }
  return rentals.some((rental) => rental.vehicleId === vehicleId && rentalIsReturned(rental) && rental.sync !== 'synced' && rentalEventTime(rental) >= newestOpen);
}

/** An older checkout does not keep the machine out once a later rental for that machine was returned. */
export function activeOpenRental<T extends { vehicleId?: string; status?: string; checkin?: unknown; checkout?: { savedAt?: string }; createdAt?: number; localId?: string }>(rentals: T[], vehicleId: string) {
  const mine = rentals.filter((rental) => rental.vehicleId === vehicleId);
  let newestReturn = 0;
  for (const rental of mine) {
    if (rentalIsReturned(rental)) newestReturn = Math.max(newestReturn, rentalEventTime(rental));
  }
  return mine
    .filter((rental) => !rentalIsReturned(rental) && rentalEventTime(rental) > newestReturn)
    .sort((a, b) => rentalEventTime(b) - rentalEventTime(a))[0];
}

/** A rental saved on this phone, but not yet on the server, keeps the machine out. A returned card wins over an old out-on-rent flag. */
export function machineShowsOut(vehicle: { status?: string; renterName?: string } | null | undefined, rentals: { vehicleId?: string; status?: string; sync?: string; checkin?: unknown; createdAt?: number }[], vehicleId: string) {
  if (pendingLocalReturn(rentals, vehicleId)) return false;
  if (activeOpenRental(rentals, vehicleId)) return true;
  if (rentals.some((rental) => rental.vehicleId === vehicleId)) return false;
  return isOutStatus(vehicle?.status) || !!vehicle?.renterName;
}

function rentalIds(rental: LocalRental) {
  return [rental.localId, rental.remoteId].filter((item): item is string => !!item);
}

function sameRentalRecord(a: LocalRental, b: LocalRental) {
  const ids = new Set(rentalIds(a));
  return rentalIds(b).some((id) => ids.has(id));
}

async function loadOpenCards() {
  return readJson<Record<string, LocalRental>>(OPEN_CARDS_KEY, {});
}

/** The open rental card has to stay on the phone even if a later refresh rewrites the rental list. */
async function keepOpenCards(rentals: LocalRental[]) {
  const cards = await loadOpenCards();
  for (const rental of rentals) {
    if (!rental.vehicleId) continue;
    if (rentalIsReturned(rental)) {
      const current = cards[rental.vehicleId];
      if (current && sameRentalRecord(current, rental)) delete cards[rental.vehicleId];
      continue;
    }
    const current = cards[rental.vehicleId];
    if (!current || rentalEventTime(rental) >= rentalEventTime(current)) cards[rental.vehicleId] = rental;
  }
  await AsyncStorage.setItem(OPEN_CARDS_KEY, JSON.stringify(cards));
}

export async function savedOpenRentals() {
  const cards = await loadOpenCards();
  return Object.values(cards).filter((rental) => rental.vehicleId && !rentalIsReturned(rental));
}

async function dropOpenCard(target: LocalRental) {
  if (!target.vehicleId) return;
  const cards = await loadOpenCards();
  const current = cards[target.vehicleId];
  if (!current || !sameRentalRecord(current, target)) return;
  delete cards[target.vehicleId];
  await AsyncStorage.setItem(OPEN_CARDS_KEY, JSON.stringify(cards));
}

export async function removeDeletedSavedCheckouts(remoteOpen: LocalRental[]) {
  const local = await loadRentals();
  const gone = local.filter((rental) => !rentalIsReturned(rental) && !!rental.remoteId && !remoteOpen.some((item) => sameRentalRecord(item, rental)));
  if (!gone.length) return local;
  for (const rental of gone) {
    await dropOpenCard(rental);
    await releaseServerBackedFiles(rental);
  }
  const remaining = (await loadRentals()).filter((rental) => !gone.some((item) => item.localId === rental.localId));
  await saveRentals(remaining);
  const saved = await loadCachedVehicles();
  let changed = false;
  const next = saved.map((vehicle) => {
    if (remaining.some((rental) => rental.vehicleId === vehicle.id && !rentalIsReturned(rental))) return vehicle;
    if (!gone.some((rental) => rental.vehicleId === vehicle.id)) return vehicle;
    if (!isOutStatus(vehicle.status) && !vehicle.renterName) return vehicle;
    changed = true;
    return { ...vehicle, status: 'Available', renterName: undefined };
  });
  if (changed) await saveCachedVehicles(next);
  return remaining;
}

function coveredByReturned(rental: LocalRental, others: LocalRental[]) {
  if (rentalIsReturned(rental)) return false;
  const name = rental.renterName.trim().toLowerCase();
  const day = rental.checkout?.date || '';
  const stamp = rental.checkout?.savedAt || '';
  if (stamp && name && day && others.some((other) => other !== rental && other.vehicleId === rental.vehicleId && rentalIsReturned(other) && other.renterName.trim().toLowerCase() === name && (other.checkout?.date || '') === day && (other.checkout?.savedAt || '') === stamp)) return true;
  const newestReturn = others.reduce((max, other) => other !== rental && other.vehicleId === rental.vehicleId && rentalIsReturned(other) ? Math.max(max, rentalEventTime(other)) : max, 0);
  const when = rentalEventTime(rental);
  if (!when) return false;
  return newestReturn > 0 && when <= newestReturn;
}

function keptLocal(uri?: string) {
  return isStoredFile(uri) ? uri : '';
}

function mergePhotos(primary: PhotoRef[] = [], secondary: PhotoRef[] = []) {
  const count = Math.max(primary.length, secondary.length);
  const photos: PhotoRef[] = [];
  for (let index = 0; index < count; index += 1) {
    const first = primary[index];
    const second = secondary[index];
    const base = first ?? second;
    if (!base) continue;
    photos.push({
      ...base,
      localUri: keptLocal(first?.localUri) || keptLocal(second?.localUri) || first?.localUri || second?.localUri || '',
      remoteUrl: first?.remoteUrl || second?.remoteUrl,
      sha256: first?.sha256 || second?.sha256,
      addedAt: first?.addedAt || second?.addedAt,
      serverAddedAt: first?.serverAddedAt || second?.serverAddedAt,
    });
  }
  return photos;
}

function mergeSide(primary?: InspectionSide, secondary?: InspectionSide) {
  if (!primary) return secondary;
  if (!secondary) return primary;
  const spots = { ...primary.spots };
  for (const spot of SPOTS) {
    const first = primary.spots?.[spot.id];
    const second = secondary.spots?.[spot.id];
    spots[spot.id] = {
      status: first?.status || second?.status || '',
      note: first?.note || second?.note || '',
      notedAt: first?.notedAt || second?.notedAt,
      photos: mergePhotos(first?.photos, second?.photos),
    };
  }
  return {
    ...secondary,
    ...primary,
    spots,
    videoUri: keptLocal(primary.videoUri) || keptLocal(secondary.videoUri) || primary.videoUri || secondary.videoUri,
    videoUrl: primary.videoUrl || secondary.videoUrl,
    fuel: fuelRank(primary.fuel) !== undefined ? primary.fuel : fuelRank(secondary.fuel) !== undefined ? secondary.fuel : primary.fuel || secondary.fuel,
  };
}

function preferRental(a: LocalRental, b: LocalRental): LocalRental {
  const primary = rentalIsReturned(a) && !rentalIsReturned(b) ? a : rentalIsReturned(b) && !rentalIsReturned(a) ? b : a;
  const secondary = primary === a ? b : a;
  return {
    ...secondary,
    ...primary,
    status: rentalIsReturned(a) || rentalIsReturned(b) ? 'closed' : primary.status,
    remoteId: primary.remoteId || secondary.remoteId,
    checkout: mergeSide(primary.checkout, secondary.checkout) ?? primary.checkout,
    checkin: mergeSide(primary.checkin, secondary.checkin),
    serverReceivedAt: primary.serverReceivedAt || secondary.serverReceivedAt,
    sync: primary.sync === 'pending' || secondary.sync === 'pending' ? 'pending' : primary.sync,
  };
}

export function mergeRentalLists(local: LocalRental[], remote: LocalRental[]) {
  const merged: LocalRental[] = [];
  for (const rental of [...local, ...remote]) {
    const index = merged.findIndex((item) => sameRentalRecord(item, rental));
    if (index === -1) merged.push(rental);
    else merged[index] = preferRental(merged[index], rental);
  }
  return merged.filter((rental) => !coveredByReturned(rental, merged));
}

/** A refresh must not put a machine back out on rent when this screen already has a newer return. */
export function preferCurrentReturn(current: LocalRental[], next: LocalRental[]) {
  if (!current.length) return next;
  return mergeRentalLists(current, next);
}

async function adoptReturnedCopies() {
  const local = await loadRentals();
  const vehicleIds = [...new Set(local.map((rental) => rental.vehicleId))];
  let next = local;
  let changed = false;
  for (const vehicleId of vehicleIds) {
    const remote = await fetchVehicleRentals(vehicleId).catch(() => [] as LocalRental[]);
    next = next.map((rental) => {
      if (rental.vehicleId !== vehicleId || rentalIsReturned(rental)) return rental;
      const match = remote.find((item) => sameRentalRecord(rental, item) && rentalIsReturned(item));
      if (match) {
        changed = true;
        return {
          ...rental,
          status: 'closed' as const,
          remoteId: rental.remoteId || match?.remoteId,
          checkin: rental.checkin ?? match?.checkin,
          serverReceivedAt: rental.serverReceivedAt || match?.serverReceivedAt,
        };
      }
      return rental;
    });
  }
  if (changed) await saveRentals(next);
}

export async function openRentalFor(vehicleId: string) {
  const pick = (rentals: LocalRental[]) => rentals
    .filter((rental) => rental.vehicleId === vehicleId && !rentalIsReturned(rental))
    .sort((a, b) => rentalEventTime(b) - rentalEventTime(a))[0];
  const remember = async (found?: LocalRental) => {
    if (!found) return undefined;
    const current = await loadRentals();
    if (!current.some((item) => sameRentalRecord(item, found))) await saveRentals([found, ...current]);
    return found;
  };
  const local = pick(await loadRentals());
  if (local) return local;
  const cached = (await loadOpenCards())[vehicleId];
  if (cached && cached.vehicleId === vehicleId && !rentalIsReturned(cached)) return remember(cached);
  const pull = async () => {
    const [byVehicle, open] = await Promise.all([
      fetchVehicleRentals(vehicleId).catch(() => [] as LocalRental[]),
      fetchOpenRentals().then((open) => open ?? []).catch(() => [] as LocalRental[]),
    ]);
    return pick([...byVehicle, ...open]);
  };
  const first = await pull();
  if (first) return remember(first);
  await new Promise((resolve) => setTimeout(resolve, 800));
  return remember(await pull());
}

export async function rentalByLocalId(localId: string) {
  const rentals = await loadRentals();
  return rentals.find((rental) => rental.localId === localId);
}

async function discardSideFiles(side?: InspectionSide) {
  if (!side) return;
  for (const spot of SPOTS) {
    for (const photo of side.spots[spot.id].photos) {
      await deleteStoredFile(photo.localUri);
      await deleteStoredObject(photo.remoteUrl);
    }
  }
  await deleteStoredFile(side.videoUri);
  await deleteStoredObject(side.videoUrl);
}

const DELETE_WAIT = 'This was not deleted. The connection did not answer. Check the signal and try again.';

function orTimeout<T>(work: Promise<T>, ms = 12000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(DELETE_WAIT)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function deleteRental(target: LocalRental) {
  const rentals = await loadRentals();
  await discardSideFiles(target.checkout);
  await discardSideFiles(target.checkin);
  const removals: Promise<unknown>[] = [];
  if (target.remoteId) removals.push(orTimeout(deleteDoc(doc(db, 'rentals', target.remoteId))).catch(() => undefined));
  if (target.localId) {
    removals.push(
      orTimeout(getDocs(query(collection(db, 'rentals'), where('ownerId', '==', currentOwnerId()), where('localId', '==', target.localId))))
        .then((snap) => Promise.all(snap.docs.map((item) => orTimeout(deleteDoc(item.ref)).catch(() => undefined))))
        .catch(() => undefined),
    );
  }
  await Promise.all(removals);
  const remaining = rentals.filter((rental) => rental.localId !== target.localId);
  await saveRentals(remaining);
  await dropOpenCard(target);
  const stillOut = remaining.some((rental) => rental.vehicleId === target.vehicleId && !rentalIsReturned(rental));
  if (target.status === 'out' && !stillOut) {
    await orTimeout(updateDoc(doc(db, 'vehicles', target.vehicleId), {
      status: 'Available',
      renterName: deleteField(),
    })).catch(() => undefined);
  }
}

export async function saveCheckout(vehicleId: string, renterName: string, checkout: InspectionSide) {
  const rental: LocalRental = {
    localId: id(),
    vehicleId,
    renterName: renterName.trim(),
    checkout: await stampSide(checkout),
    status: 'out',
    sync: 'pending',
    createdAt: Date.now(),
  };
  const rentals = await loadRentals();
  await saveRentals([rental, ...rentals]);
  const shared = await shareRentalCard(rental);
  await markVehiclesOutForRentals([shared]);
  void syncAll();
  noteInspectionSaved();
  return rental;
}

export async function saveCheckin(localId: string, checkin: InspectionSide) {
  const rentals = await loadRentals();
  const stamped = await stampSide(checkin);
  const next = rentals.map((rental) =>
    rental.localId === localId ? { ...rental, checkin: stamped, status: 'closed' as const, sync: 'pending' as const, syncError: undefined } : rental
  );
  await saveRentals(next);
  const closed = next.find((rental) => rental.localId === localId);
  if (closed) await shareRentalCard(closed);
  const stillOut = !!closed && next.some((rental) => rental.vehicleId === closed.vehicleId && !rentalIsReturned(rental));
  if (closed && !stillOut) {
    const saved = await loadCachedVehicles();
    const cleared = saved.map((vehicle) => (vehicle.id === closed.vehicleId ? { ...vehicle, status: 'Available', renterName: undefined } : vehicle));
    await saveCachedVehicles(cleared).catch(() => undefined);
    void orTimeout(updateDoc(doc(db, 'vehicles', closed.vehicleId), {
      status: 'Available',
      renterName: deleteField(),
    }), 8000).catch(() => undefined);
  }
  void syncAll();
  noteInspectionSaved();
  return closed;
}

export async function rememberCover(vehicleId: string, sourceUri: string) {
  const addedAt = stampNow();
  const localUri = await persistMedia(sourceUri, 'jpg');
  const covers = await loadCovers();
  const next = [{ vehicleId, localUri, addedAt, sync: 'pending' as const }, ...covers.filter((cover) => cover.vehicleId !== vehicleId)];
  await saveCovers(next);
  void syncAll();
  return localUri;
}

export function quietUploadError(error?: string) {
  return !error || /expo-file-system|native dependencies|Could not read the saved photo|client is offline|Failed to get document|unavailable|no document to update|does not exist|uploadAsync|no such file|NSURLError|Unable to upload the file|BackgroundUploadTask/i.test(error);
}

function readableSyncError(error?: string) {
  if (quietUploadError(error)) return '';
  if (/abort|did not finish/i.test(error || '')) return 'The video is still on this phone. Leave this screen open while it uploads.';
  return error;
}

let lastUploadError = '';

async function localFileReady(uri?: string) {
  const path = resolveStoredUri(uri);
  if (!path || path.startsWith('http') || path.startsWith('idb:') || path.startsWith('blob:') || path.startsWith('data:')) return path || '';
  const info = await FileSystem.getInfoAsync(path).catch(() => null);
  return info?.exists ? path : '';
}

async function uploadRef(ref: PhotoRef, folder: string, receivedAt?: string) {
  if (ref.remoteUrl) return ref;
  const localUri = await localFileReady(ref.localUri);
  if (!localUri) {
    lastUploadError = 'A photo from this inspection is no longer on this phone, so it could not be uploaded.';
    return ref;
  }
  try {
    const remoteUrl = await beginUpload(localUri, `${folder}/${ref.id}.jpg`, contentTypeFor(localUri));
    return { ...ref, localUri, remoteUrl, serverAddedAt: ref.serverAddedAt || receivedAt };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Upload failed';
    lastUploadError = /Could not read the saved photo|does not match this phone/i.test(message)
      ? 'A photo is still on this phone. It will be sent again. Nothing was deleted.'
      : message;
    return { ...ref, localUri };
  }
}

const VIDEO_LIMIT = 100 * 1000 * 1000;

async function noteLargeVideo(bytes: number, folder: string) {
  await addDoc(collection(db, 'uploadAlerts'), {
    kind: 'video-over-100mb',
    bytes,
    folder,
    ownerId: currentOwnerId(),
    createdAt: serverTimestamp(),
  }).catch(() => undefined);
}

function withServerClock(side: InspectionSide, clock?: string): InspectionSide {
  if (!clock) return side;
  const spots = { ...side.spots } as Record<SpotId, SpotRecord>;
  for (const spot of SPOTS) {
    const current = spots[spot.id] ?? { status: '' as const, note: '', photos: [] };
    spots[spot.id] = {
      ...current,
      photos: current.photos.map((photo) => (photo.remoteUrl && !photo.serverAddedAt ? { ...photo, serverAddedAt: clock } : photo)),
    };
  }
  return {
    ...side,
    spots,
    serverSavedAt: side.serverSavedAt || clock,
    videoServerAddedAt: side.videoUrl && !side.videoOverLimit ? side.videoServerAddedAt || clock : side.videoServerAddedAt,
  };
}

function sideNeedsServerTime(side?: InspectionSide) {
  if (!side) return false;
  if (!side.serverSavedAt) return true;
  return !!side.videoUrl && !side.videoOverLimit && !side.videoServerAddedAt;
}

async function uploadSide(side: InspectionSide, folder: string, onStep?: (side: InspectionSide) => Promise<void>): Promise<InspectionSide> {
  const receivedAt = await serverNow();
  const spots = { ...side.spots } as Record<SpotId, SpotRecord>;
  let currentSide = side;
  for (const spot of SPOTS) {
    const current = side.spots[spot.id] ?? { status: '' as const, note: '', photos: [] };
    const photos: PhotoRef[] = [];
    if (Platform.OS === 'android' && current.photos.length > 1) {
      const pending = current.photos.slice();
      let cursor = 0;
      const worker = async () => {
        while (cursor < pending.length) {
          const index = cursor;
          cursor += 1;
          pending[index] = await uploadRef(pending[index], `${folder}/${spot.id}`, receivedAt);
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, pending.length) }, () => worker()));
      photos.push(...pending);
    } else {
      for (const photo of current.photos) {
        photos.push(await uploadRef(photo, `${folder}/${spot.id}`, receivedAt));
        spots[spot.id] = { ...current, photos: [...photos, ...current.photos.slice(photos.length)] };
        currentSide = { ...side, spots: { ...spots } };
        if (onStep) await onStep(currentSide);
      }
    }
    spots[spot.id] = { ...current, photos };
    if (Platform.OS === 'android') {
      currentSide = { ...side, spots: { ...spots } };
      if (onStep) await onStep(currentSide);
    }
  }
  let videoUrl = side.videoUrl;
  let videoUri = side.videoUri;
  let videoServerAddedAt = side.videoServerAddedAt;
  let videoOverLimit = side.videoOverLimit;
  if (videoUri && !videoUrl && !videoOverLimit) {
    const ready = await localFileReady(videoUri);
    if (!ready) {
      lastUploadError = 'A video from this inspection is no longer on this phone, so it could not be uploaded.';
    } else {
      videoUri = ready;
      const bytes = await mediaByteSize(videoUri);
      if (bytes > VIDEO_LIMIT) {
        videoOverLimit = true;
        lastUploadError = 'A video is over 100 MB, so that video stays on this phone and was not uploaded.';
        void noteLargeVideo(bytes, folder);
      } else {
        try {
          videoUrl = await beginUpload(videoUri, `${folder}/walkaround.mp4`, 'video/mp4');
          videoServerAddedAt = side.videoServerAddedAt || await serverNow() || receivedAt;
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Upload failed';
          lastUploadError = /Could not read the saved photo|does not exist|uploadAsync|does not match this phone/i.test(message)
            ? 'A video is still on this phone. It will be sent again. Nothing was deleted.'
            : message;
          if (/413/.test(message)) {
            videoOverLimit = true;
            lastUploadError = 'A video is over 100 MB, so that video stays on this phone and was not uploaded.';
            void noteLargeVideo(bytes, folder);
          }
          videoUrl = undefined;
        }
      }
    }
  } else if (videoOverLimit) {
    lastUploadError = 'A video is over 100 MB, so that video stays on this phone and was not uploaded.';
  }
  let clock = side.serverSavedAt || videoServerAddedAt || receivedAt;
  if (!clock) clock = await serverNow();
  const stamped = withServerClock({ ...currentSide, spots, videoUrl, videoUri, videoServerAddedAt, videoOverLimit }, clock);
  if (onStep) await onStep(stamped);
  return stamped;
}

function sidePayload(side: InspectionSide) {
  return {
    date: side.date,
    fuel: side.fuel,
    miles: side.miles,
    hours: side.hours,
    notes: side.notes,
    notesAt: side.notesAt ?? null,
    savedAt: side.savedAt ?? null,
    serverSavedAt: side.serverSavedAt ?? null,
    videoUrl: side.videoUrl ?? null,
    videoAddedAt: side.videoAddedAt ?? null,
    videoServerAddedAt: side.videoServerAddedAt ?? null,
    videoSha256: side.videoSha256 ?? null,
    spots: Object.fromEntries(
      SPOTS.map((spot) => [
        spot.id,
        {
          status: side.spots[spot.id].status,
          note: side.spots[spot.id].note,
          notedAt: side.spots[spot.id].notedAt ?? null,
          photos: side.spots[spot.id].photos
            .filter((photo) => photo.remoteUrl)
            .map((photo) => ({
              url: photo.remoteUrl,
              addedAt: photo.addedAt ?? null,
              serverAddedAt: photo.serverAddedAt ?? null,
              sha256: photo.sha256 ?? null,
            })),
        },
      ])
    ),
  };
}

function sideSettled(side: InspectionSide) {
  const photosReady = SPOTS.every((spot) => side.spots[spot.id].photos.every((photo) => {
    if (!photo.localUri && !photo.remoteUrl) return true;
    return !!photo.remoteUrl;
  }));
  const videoReady = !side.videoUri || !!side.videoUrl || !!side.videoOverLimit;
  return photosReady && videoReady;
}

function rentalCardPayload(rental: LocalRental) {
  const checkin = rental.checkin;
  const closed = rental.status === 'closed' || !!checkin;
  return {
    vehicleId: rental.vehicleId,
    localId: rental.localId,
    renterName: rental.renterName,
    checkout: sidePayload(rental.checkout),
    checkin: checkin ? sidePayload(checkin) : null,
    checkoutDate: formatDay(rental.checkout.date),
    checkinDate: checkin ? formatDay(checkin.date) : null,
    status: closed ? 'Checked In' as const : 'Checked Out' as const,
  };
}

async function savedReturnFor(remoteId: string): Promise<LocalRental | undefined> {
  const snap = await orTimeout(getDoc(doc(db, 'rentals', remoteId)), 8000);
  if (!snap.exists()) return undefined;
  const card = rentalFromDoc(snap.id, snap.data() as Record<string, unknown>);
  return rentalIsReturned(card) ? card : undefined;
}

async function serverRental(remoteId?: string) {
  if (!remoteId) return undefined;
  try {
    const snap = await orTimeout(getDoc(doc(db, 'rentals', remoteId)), 8000);
    if (!snap.exists()) return undefined;
    return rentalFromDoc(snap.id, snap.data() as Record<string, unknown>);
  } catch {
    return undefined;
  }
}

function videoFromServer(side: InspectionSide, stored?: InspectionSide): InspectionSide {
  if (side.videoUrl || !stored?.videoUrl) return side;
  return {
    ...side,
    videoUrl: stored.videoUrl,
    videoAddedAt: side.videoAddedAt || stored.videoAddedAt,
    videoServerAddedAt: side.videoServerAddedAt || stored.videoServerAddedAt,
    videoSha256: side.videoSha256 || stored.videoSha256,
  };
}

/** Keep a stored video link on a phone that does not have the file. A phone that still has its own file must not take the link, or that file would be treated as finished. */
function adoptServerVideo(side: InspectionSide, stored?: InspectionSide): InspectionSide {
  if (isStoredFile(side.videoUri) && !side.videoUrl && !side.videoOverLimit) return side;
  return videoFromServer(side, stored);
}

/** Put the rental card where the other phones can see it, before the photos and video upload. */
async function shareRentalCard(rental: LocalRental): Promise<LocalRental> {
  if (!(await knownOnline())) return rental;
  const latest = (await loadRentals()).find((item) => item.localId === rental.localId) ?? rental;
  if (!rentalIsReturned(latest) && latest.remoteId) {
    try {
      const returned = await savedReturnFor(latest.remoteId);
      if (returned) {
        await rememberRentals([returned]);
        return returned;
      }
    } catch {
      return latest;
    }
  }
  const stored = await serverRental(latest.remoteId);
  const adopted: LocalRental = stored
    ? { ...latest, checkout: adoptServerVideo(latest.checkout, stored.checkout), checkin: latest.checkin ? adoptServerVideo(latest.checkin, stored.checkin) : latest.checkin }
    : latest;
  const sending: LocalRental = {
    ...adopted,
    checkout: videoFromServer(adopted.checkout, stored?.checkout),
    checkin: adopted.checkin ? videoFromServer(adopted.checkin, stored?.checkin) : adopted.checkin,
  };
  const payload = rentalCardPayload(sending);
  try {
    let remoteId = latest.remoteId;
    const serverReceivedAt = latest.serverReceivedAt;
    if (!remoteId) {
      const created = await orTimeout(addDoc(collection(db, 'rentals'), {
        ...payload,
        ownerId: currentOwnerId(),
        createdAt: serverTimestamp(),
        serverReceivedAt: serverTimestamp(),
        deleteAfter: Date.now() + ONE_YEAR_MS,
      }), 8000);
      remoteId = created.id;
    } else {
      await orTimeout(updateDoc(doc(db, 'rentals', remoteId), payload), 8000);
    }
    const rentals = await loadRentals();
    const saved = rentals.find((item) => item.localId === latest.localId);
    await saveRentals(rentals.map((item) => (item.localId === latest.localId ? { ...item, ...adopted, remoteId, serverReceivedAt, sync: item.sync === 'synced' ? item.sync : 'pending' as const } : item)));
    return { ...(saved ?? adopted), remoteId, serverReceivedAt };
  } catch {
    return latest;
  }
}

async function pushRental(passed: LocalRental) {
  lastUploadError = '';
  const current = async () => (await loadRentals()).find((item) => item.localId === passed.localId);
  let rental = (await current()) ?? passed;
  await saveRentals((await loadRentals()).map((item) => (item.localId === rental.localId ? { ...item, sync: 'pending' as const, syncError: undefined } : item)));
  rental = (await current()) ?? rental;
  if (!rental.remoteId) rental = await shareRentalCard(rental);
  const folder = `rentals/${rental.vehicleId}/${rental.localId}`;
  let checkout = rental.checkout;
  let checkin = rental.checkin;
  const remember = async () => {
    const rentals = await loadRentals();
    await saveRentals(rentals.map((item) => {
      if (item.localId !== rental.localId) return item;
      return {
        ...item,
        checkout,
        checkin: checkin ?? item.checkin,
        status: item.status === 'closed' ? item.status : rental.status,
        sync: 'pending' as const,
      };
    }));
  };
  checkout = await uploadSide(rental.checkout, `${folder}/out`, async (next) => {
    checkout = next;
    await remember();
  });
  const afterCheckout = await current();
  if (!checkin && afterCheckout?.checkin) checkin = afterCheckout.checkin;
  if (afterCheckout?.status === 'closed') rental = { ...rental, status: 'closed' };
  if (checkin) {
    checkin = await uploadSide(checkin, `${folder}/in`, async (next) => {
      checkin = next;
      await remember();
    });
  }
  const beforeWrite = await current();
  if (!checkin && beforeWrite?.checkin) {
    checkin = await uploadSide(beforeWrite.checkin, `${folder}/in`, async (next) => {
      checkin = next;
      await remember();
    });
  }
  const status = beforeWrite?.checkin || checkin || beforeWrite?.status === 'closed' || rental.status === 'closed' ? 'closed' : rental.status;
  let remoteId = rental.remoteId ?? beforeWrite?.remoteId;
  let serverReceivedAt = rental.serverReceivedAt ?? beforeWrite?.serverReceivedAt;
  const stored = await serverRental(remoteId);
  const payload = rentalCardPayload({
    ...rental,
    status,
    checkout: videoFromServer(checkout, stored?.checkout),
    checkin: checkin ? videoFromServer(checkin, stored?.checkin) : checkin,
  });

  if (!remoteId) {
    const created = await addDoc(collection(db, 'rentals'), { ...payload, ownerId: currentOwnerId(), createdAt: serverTimestamp(), serverReceivedAt: serverTimestamp() });
    remoteId = created.id;
    const snap = await getDoc(created);
    serverReceivedAt = createdMillis(snap.get('serverReceivedAt')) || serverReceivedAt;
    if (serverReceivedAt) {
      await updateDoc(doc(db, 'rentals', remoteId), { deleteAfter: serverReceivedAt + ONE_YEAR_MS }).catch(() => undefined);
    }
  } else {
    await updateDoc(doc(db, 'rentals', remoteId), payload);
    if (!serverReceivedAt) {
      await updateDoc(doc(db, 'rentals', remoteId), { serverReceivedAt: serverTimestamp() });
      const snap = await getDoc(doc(db, 'rentals', remoteId));
      serverReceivedAt = createdMillis(snap.get('serverReceivedAt')) || undefined;
      if (serverReceivedAt) {
        await updateDoc(doc(db, 'rentals', remoteId), { deleteAfter: serverReceivedAt + ONE_YEAR_MS }).catch(() => undefined);
      }
    }
  }

  await updateDoc(doc(db, 'vehicles', rental.vehicleId), {
    status: status === 'closed' ? 'Available' : 'Out on rent',
    renterName: status === 'closed' ? deleteField() : rental.renterName,
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : '';
    if (!/no document to update/i.test(message)) throw error;
  });

  const freshest = await current();
  const missedCheckin = !!freshest?.checkin?.savedAt && freshest.checkin.savedAt !== checkin?.savedAt;
  const finalStatus = freshest?.status === 'closed' || status === 'closed' ? 'closed' : 'out';
  const finalCheckin = missedCheckin ? freshest?.checkin : checkin;
  const ready = !missedCheckin && sideSettled(checkout) && (!finalCheckin || sideSettled(finalCheckin)) && !sideNeedsServerTime(checkout) && !sideNeedsServerTime(finalCheckin);
  const limitNote = checkout.videoOverLimit || finalCheckin?.videoOverLimit
    ? 'A video is over 100 MB, so that video stays on this phone and was not uploaded.'
    : undefined;
  const writeRental = async (storedCheckout: InspectionSide, storedCheckin?: InspectionSide) => {
    const rentals = await loadRentals();
    const next = rentals.map((item) =>
      item.localId === rental.localId
        ? { ...item, checkout: storedCheckout, checkin: storedCheckin ?? item.checkin, status: finalStatus, remoteId, serverReceivedAt, sync: ready ? 'synced' as const : 'pending' as const, syncError: ready ? limitNote : readableSyncError(lastUploadError) || undefined }
        : item
    );
    await saveRentals(await prunePhoneRentals(next));
  };
  await writeRental(checkout, finalCheckin);
  if (remoteId) void trimVehicleHistory(rental.vehicleId).catch(() => undefined);
}

async function pushCovers() {
  const covers = await loadCovers();
  const next: CoverPhoto[] = [];
  for (const cover of covers) {
    try {
      const remoteUrl = cover.remoteUrl ?? (await beginUpload(cover.localUri, `vehicles/${cover.vehicleId}/cover.jpg`, contentTypeFor(cover.localUri)));
      if (!cover.remoteUrl) {
        await updateDoc(doc(db, 'vehicles', cover.vehicleId), { photoUrl: remoteUrl, photoAddedAt: cover.addedAt ?? null });
      }
      next.push({ ...cover, remoteUrl, sync: 'synced' });
    } catch {
      next.push(cover);
    }
  }
  await saveCovers(next);
}

async function cacheProfilePhotos() {
  const vehicles = await loadCachedVehicles();
  let covers = await loadCovers();
  let changed = false;
  for (const vehicle of vehicles) {
    const current = covers.find((cover) => cover.vehicleId === vehicle.id);
    if (current && isStoredFile(current.localUri)) continue;
    const remote = current?.remoteUrl || vehicle.photoUrl;
    if (!remote?.startsWith('http')) continue;
    try {
      const localUri = await persistMedia(remote, 'jpg');
      covers = [
        { vehicleId: vehicle.id, localUri, remoteUrl: remote, addedAt: current?.addedAt || vehicle.photoAddedAt, sync: 'synced' as const },
        ...covers.filter((cover) => cover.vehicleId !== vehicle.id),
      ];
      changed = true;
    } catch {
      // The photo stays remote until the next time the phone has service.
    }
  }
  if (changed) await saveCovers(covers);
}

export async function forgetRentalsRemovedElsewhere(vehicleId: string, remote: LocalRental[]) {
  const remoteIds = new Set<string>();
  for (const rental of remote) {
    remoteIds.add(rental.localId);
    if (rental.remoteId) remoteIds.add(rental.remoteId);
  }
  const local = await loadRentals();
  const dropped: LocalRental[] = [];
  const deletedByUser = new Set<string>();
  for (const rental of local) {
    if (rental.vehicleId !== vehicleId || !rentalIsReturned(rental)) continue;
    if (!rental.remoteId || rental.sync !== 'synced') continue;
    if (remoteIds.has(rental.localId) || remoteIds.has(rental.remoteId)) continue;
    const recent = Date.now() - (rental.createdAt || 0) < 10 * 60 * 1000;
    if (!recent && !hasOnlyLocalMedia(rental)) continue;
    try {
      const snap = await orTimeout(getDoc(doc(db, 'rentals', rental.remoteId)), 8000);
      if (!snap.exists()) deletedByUser.add(rental.localId);
    } catch {
      continue;
    }
  }
  const next = local.filter((rental) => {
    if (deletedByUser.has(rental.localId)) {
      dropped.push(rental);
      return false;
    }
    if (rental.vehicleId !== vehicleId) return true;
    if (!rentalIsReturned(rental)) return true;
    if (!rental.remoteId && rental.sync !== 'synced') return true;
    if (hasOnlyLocalMedia(rental)) return true;
    if (Date.now() - (rental.createdAt || 0) < 10 * 60 * 1000) return true;
    if (remoteIds.has(rental.localId) || (!!rental.remoteId && remoteIds.has(rental.remoteId))) return true;
    dropped.push(rental);
    return false;
  });
  for (const rental of dropped) await releaseServerBackedFiles(rental);
  if (next.length !== local.length) await saveRentals(next);
}

const settlingOut = new Set<string>();

export async function settleVehicleRentalStatus(vehicleId: string, vehicle?: { status?: string; renterName?: string }) {
  const out = isOutStatus(vehicle?.status);
  const shop = vehicle?.status === 'In the shop' || vehicle?.status === 'In Shop';
  if (!out && !vehicle?.renterName) return;
  if (settlingOut.has(vehicleId)) return;
  settlingOut.add(vehicleId);
  const startedStatus = vehicle?.status || '';
  const startedRenter = vehicle?.renterName || '';
  try {
    const remote = await fetchVehicleRentals(vehicleId, true);
    if (remote.length) await forgetRentalsRemovedElsewhere(vehicleId, remote);
    const openRemote = remote.filter((rental) => !rentalIsReturned(rental));
    if (activeOpenRental(remote, vehicleId)) {
      if (openRemote.length) await rememberRentals(openRemote);
      return;
    }
    if (openRemote.length) await rememberRentals(openRemote);
    const local = (await loadRentals()).filter((rental) => rental.vehicleId === vehicleId);
    if (activeOpenRental(mergeRentalLists(local, remote), vehicleId)) return;
    const again = await fetchVehicleRentals(vehicleId, true);
    if (activeOpenRental(again, vehicleId)) {
      await rememberRentals(again.filter((rental) => !rentalIsReturned(rental) && activeOpenRental(again, vehicleId)?.localId === rental.localId));
      return;
    }
    const openEverywhere = await fetchOpenRentals();
    if (openEverywhere === null) return;
    const openHere = openEverywhere.filter((rental) => rental.vehicleId === vehicleId);
    if (openHere.length) {
      await rememberRentals(openHere);
      if (activeOpenRental(mergeRentalLists(openHere, again), vehicleId)) return;
    }
    const fresh = await getDoc(doc(db, 'vehicles', vehicleId));
    if ((fresh.get('status') || '') !== startedStatus || (fresh.get('renterName') || '') !== startedRenter) return;
    if (shop) {
      await updateDoc(doc(db, 'vehicles', vehicleId), { renterName: deleteField() });
      return;
    }
    await updateDoc(doc(db, 'vehicles', vehicleId), {
      status: 'Available',
      renterName: deleteField(),
    });
  } catch {
    // Leave the machine record alone until the rental cards can be read.
  } finally {
    settlingOut.delete(vehicleId);
  }
}

async function dropRentalsDeletedElsewhere() {
  const local = await loadRentals();
  const vehicleIds = [...new Set(local.filter((rental) => rental.remoteId || rental.sync === 'synced').map((rental) => rental.vehicleId))];
  for (const vehicleId of vehicleIds) {
    try {
      const remote = await fetchVehicleRentals(vehicleId);
      await forgetRentalsRemovedElsewhere(vehicleId, remote);
    } catch {
      // Leave this phone's cards alone until the server can be reached.
    }
  }
}

let syncing = false;
let queued = false;

async function trimVehicleHistory(vehicleId: string) {
  const uid = currentOwnerId();
  let cursor: QueryDocumentSnapshot | undefined;
  let kept = 0;
  let removed = 0;
  const now = Date.now();
  while (removed < 25) {
    const rentalsQuery = cursor
      ? query(collection(db, 'rentals'), where('ownerId', '==', uid), where('vehicleId', '==', vehicleId), orderBy('createdAt', 'desc'), startAfter(cursor), limit(40))
      : query(collection(db, 'rentals'), where('ownerId', '==', uid), where('vehicleId', '==', vehicleId), orderBy('createdAt', 'desc'), limit(40));
    const snap = await getDocs(rentalsQuery);
    if (snap.empty) break;
    for (const item of snap.docs) {
      const rental = rentalFromDoc(item.id, item.data() as Record<string, unknown>);
      if (!rentalIsReturned(rental)) continue;
      const started = rental.serverReceivedAt || rental.createdAt;
      if (rentalPastOneYear(started, now) || kept >= KEPT_RENTALS) {
        await deleteRental(rental);
        removed += 1;
        if (removed >= 25) break;
      } else {
        kept += 1;
      }
    }
    if (snap.size < 40 || removed >= 25) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
}

async function purgeTrialFilesIfUnpaid() {
  const due = await trialFilesShouldBeDeleted().catch(() => false);
  if (!due) return false;
  const started = await trialFileStart();
  const uid = currentOwnerId();
  const snap = await getDocs(query(collection(db, 'rentals'), where('ownerId', '==', uid)));
  let removed = 0;
  for (const item of snap.docs) {
    const data = item.data() as Record<string, unknown>;
    const received = createdMillis(data.serverReceivedAt) || createdMillis(data.createdAt);
    if (!received || received < started) continue;
    await deleteRental(rentalFromDoc(item.id, data));
    removed += 1;
    if (removed >= 25) return true;
  }
  return false;
}

async function purgeExpiredRentals() {
  const stamp = await AsyncStorage.getItem('fleet-retention-checked').catch(() => null);
  if (stamp && Date.now() - Number(stamp) < 12 * 60 * 60 * 1000) return;
  const moreTrialFiles = await purgeTrialFilesIfUnpaid().catch(() => false);
  if (moreTrialFiles) return;
  await adoptReturnedCopies().catch(() => undefined);
  await dropRentalsDeletedElsewhere().catch(() => undefined);
  const uid = currentOwnerId();
  const now = Date.now();
  let snap;
  try {
    snap = await getDocs(query(collection(db, 'rentals'), where('ownerId', '==', uid), where('deleteAfter', '<=', now)));
  } catch {
    await AsyncStorage.setItem('fleet-retention-checked', String(Date.now())).catch(() => undefined);
    return;
  }
  let failed = false;
  for (const item of snap.docs) {
    try {
      await deleteRental(rentalFromDoc(item.id, item.data() as Record<string, unknown>));
    } catch (error) {
      failed = true;
      void reportProblem(error instanceof Error ? error.message : 'A one-year-old rental card could not be deleted.', 'retention');
    }
  }
  if (!failed) await AsyncStorage.setItem('fleet-retention-checked', String(Date.now()));
  const vehicles = await loadCachedVehicles().catch(() => []);
  for (const vehicle of vehicles) {
    await trimVehicleHistory(vehicle.id).catch((error: unknown) => {
      void reportProblem(error instanceof Error ? error.message : 'An old rental card could not be deleted.', 'retention');
    });
  }
}

let retryTimer: ReturnType<typeof setTimeout> | null = null;

function retrySyncSoon() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void syncAll();
  }, 15000);
}

export async function syncAll() {
  if (syncing) {
    queued = true;
    return;
  }
  if (walkaroundUploadHeld()) {
    retrySyncSoon();
    return;
  }
  try {
    currentOwnerId();
  } catch {
    return;
  }
  syncing = true;
  const tried = new Set<string>();
  let heldSync = false;
  try {
    do {
      queued = false;
      const net = await NetInfo.fetch().catch(() => null);
      if (!net || net.isConnected === false) {
        retrySyncSoon();
        return;
      }
      const openCards = await loadRentals();
      for (const rental of openCards) {
        if (rentalIsReturned(rental)) continue;
        const active = activeOpenRental(openCards, rental.vehicleId);
        if (!active || active.localId !== rental.localId) continue;
        await shareRentalCard(rental);
      }
      await pushCovers();
      await cacheProfilePhotos();
      const rentals = await loadRentals();
      if (!heldSync && rentals.some((rental) => rental.sync !== 'synced')) {
        holdUploadService();
        heldSync = true;
      }
      for (const rental of rentals) {
        if (rental.sync === 'synced' && !sideNeedsServerTime(rental.checkout) && !sideNeedsServerTime(rental.checkin)) continue;
        try {
          await pushRental(rental);
          const latest = (await loadRentals()).find((item) => item.localId === rental.localId);
          if (latest && latest.sync !== 'synced' && !tried.has(rental.localId) && !/100 MB/.test(latest.syncError || '')) {
            tried.add(rental.localId);
            queued = true;
          }
        } catch (error) {
          const message = readableSyncError(error instanceof Error ? error.message : 'Upload failed');
          if (message && tried.has(rental.localId)) void reportProblem(message, 'upload');
          const latest = await loadRentals();
          await saveRentals(latest.map((item) => (item.localId === rental.localId ? { ...item, sync: message ? 'error' : 'pending', syncError: message || undefined } : item)));
          if (!tried.has(rental.localId)) {
            tried.add(rental.localId);
            queued = true;
          }
        }
      }
      await prunePhoneRentals(await loadRentals());
      await purgeExpiredRentals();
    } while (queued);
  } finally {
    syncing = false;
    if (heldSync) releaseUploadService();
  }
}

onWalkaroundUploadHoldReleased(() => {
  void syncAll();
});

export function watchConnection() {
  const unsub = NetInfo.addEventListener((state) => {
    if (state.isConnected !== false) void syncAll();
  });
  const pulse = setInterval(() => {
    void syncAll();
  }, 20000);
  const active = AppState.addEventListener('change', (next) => {
    if (next === 'active') void syncAll();
  });
  if (Platform.OS !== 'web' || typeof document === 'undefined') {
    return () => {
      unsub();
      clearInterval(pulse);
      active.remove();
    };
  }
  const online = () => void syncAll();
  const visible = () => {
    if (document.visibilityState === 'visible') void syncAll();
  };
  window.addEventListener('online', online);
  document.addEventListener('visibilitychange', visible);
  return () => {
    unsub();
    clearInterval(pulse);
    active.remove();
    window.removeEventListener('online', online);
    document.removeEventListener('visibilitychange', visible);
  };
}

export async function keepPhoto(uri: string) {
  const localUri = await persistMedia(uri, 'jpg');
  const [sha256, serverAddedAt] = await Promise.all([fingerprint(localUri), serverNow()]);
  return { id: id(), localUri, addedAt: stampNow(), serverAddedAt, sha256 } satisfies PhotoRef;
}

export async function keepVideo(uri: string) {
  const localUri = await persistMedia(uri, 'mp4');
  const serverAddedAt = await serverNow();
  return { uri: localUri, addedAt: stampNow(), serverAddedAt, sha256: undefined as string | undefined };
}

function createdMillis(value: unknown) {
  if (typeof value === 'number') return value;
  if (value && typeof value === 'object' && 'toMillis' in value && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis();
  }
  if (value && typeof value === 'object' && 'seconds' in value) return Number((value as { seconds: number }).seconds) * 1000;
  return 0;
}

function sideFromRemote(raw: Partial<InspectionSide> & { spots?: Record<string, { status?: string; note?: string; notedAt?: string; photos?: (string | { url?: string; addedAt?: string; serverAddedAt?: string; sha256?: string })[] }> }, fallbackDate: string): InspectionSide {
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
        return { id: `${spot.id}-${index}`, localUri: '', remoteUrl: url, addedAt, serverAddedAt, sha256 };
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

function rentalFromDoc(remoteId: string, data: Record<string, unknown>): LocalRental {
  const checkout = (data.checkout ?? {}) as Partial<InspectionSide> & { savedAt?: string; spots?: InspectionSide['spots'] };
  const checkinRaw = data.checkin as (Partial<InspectionSide> & { spots?: InspectionSide['spots'] }) | null;
  return {
    localId: String(data.localId || remoteId),
    remoteId,
    vehicleId: String(data.vehicleId || ''),
    renterName: String(data.renterName || ''),
    status: data.status === 'Checked In' || checkinRaw ? 'closed' : 'out',
    sync: 'synced',
    createdAt: createdMillis(data.createdAt) || Date.parse(String(checkout.savedAt || '')) || 0,
    serverReceivedAt: createdMillis(data.serverReceivedAt) || undefined,
    checkout: sideFromRemote(checkout, String(data.checkoutDate || '')),
    checkin: checkinRaw ? sideFromRemote(checkinRaw, String(data.checkinDate || '')) : undefined,
  };
}

let remoteRentalTimer: ReturnType<typeof setTimeout> | undefined;

/** While the app is open, a checkout or return saved on another screen updates this phone. */
export function watchRemoteRentals() {
  let uid = '';
  try {
    uid = currentOwnerId();
  } catch {
    return () => undefined;
  }
  const unsub = onSnapshot(
    query(collection(db, 'rentals'), where('ownerId', '==', uid), where('status', '==', 'Checked Out')),
    (snap) => {
      if (snap.metadata.fromCache) return;
      const remote = snap.docs.map((item) => rentalFromDoc(item.id, item.data() as Record<string, unknown>));
      if (remoteRentalTimer) clearTimeout(remoteRentalTimer);
      remoteRentalTimer = setTimeout(() => {
        void reconcilePhoneRentals(remote.filter((item) => !rentalIsReturned(item)));
      }, 400);
    },
    () => undefined,
  );
  return () => {
    if (remoteRentalTimer) clearTimeout(remoteRentalTimer);
    unsub();
  };
}

export async function reconcilePhoneRentals(remoteOpen: LocalRental[]) {
  const local = await loadRentals();
  let stored = await storeRentalsIfChanged(local, mergeRentalLists(local, remoteOpen));
  stored = await removeDeletedSavedCheckouts(remoteOpen);
  const cards = await loadOpenCards();
  let changed = false;
  for (const vehicleId of Object.keys(cards)) {
    const card = cards[vehicleId];
    const saved = !!card?.remoteId;
    const stillOpen = !!card && remoteOpen.some((rental) => sameRentalRecord(rental, card));
    if (card && !rentalIsReturned(card) && (!saved || stillOpen)) continue;
    delete cards[vehicleId];
    changed = true;
  }
  if (changed) await AsyncStorage.setItem(OPEN_CARDS_KEY, JSON.stringify(cards));
  await markVehiclesOutForRentals(stored.filter((rental) => !rentalIsReturned(rental)));
  return stored;
}

/** The rental card is what makes a machine out. Copy that onto the saved machine so it still shows out with no service. */
export async function markVehiclesOutForRentals(openRentals: LocalRental[]) {
  const stillOpen: LocalRental[] = [];
  for (const rental of openRentals) {
    if (!rental.vehicleId || rentalIsReturned(rental)) continue;
    if (rental.remoteId) {
      try {
        const returned = await savedReturnFor(rental.remoteId);
        if (returned) {
          await rememberRentals([returned]);
          continue;
        }
      } catch {
        continue;
      }
    }
    stillOpen.push(rental);
  }
  const all = mergeRentalLists(await loadRentals(), stillOpen);
  const byVehicle = new Map<string, LocalRental>();
  for (const rental of stillOpen) {
    if (!rental.vehicleId || rentalIsReturned(rental)) continue;
    const active = activeOpenRental(all, rental.vehicleId);
    if (!active || active.localId !== rental.localId) continue;
    byVehicle.set(rental.vehicleId, rental);
  }
  if (!byVehicle.size) return;
  const saved = await loadCachedVehicles();
  let changed = false;
  const next = saved.map((vehicle) => {
    const rental = byVehicle.get(vehicle.id);
    if (!rental) return vehicle;
    if (isOutStatus(vehicle.status) && vehicle.renterName === rental.renterName) return vehicle;
    changed = true;
    return { ...vehicle, status: 'Out on rent', renterName: rental.renterName };
  });
  if (changed) await saveCachedVehicles(next);
  void pushVehicleOut(byVehicle, saved);
}

async function pushVehicleOut(byVehicle: Map<string, LocalRental>, saved: CachedVehicle[]) {
  if (!(await knownOnline())) return;
  for (const [vehicleId, rental] of byVehicle) {
    const vehicle = saved.find((item) => item.id === vehicleId);
    if (vehicle && isOutStatus(vehicle.status) && vehicle.renterName === rental.renterName) continue;
    await orTimeout(updateDoc(doc(db, 'vehicles', vehicleId), {
      status: 'Out on rent',
      renterName: rental.renterName,
    }), 8000).catch(() => undefined);
  }
}

export async function fetchOpenRentals() {
  const uid = currentOwnerId();
  const openQuery = query(collection(db, 'rentals'), where('ownerId', '==', uid), where('status', '==', 'Checked Out'));
  const read = async (rentalsQuery: ReturnType<typeof query>) => {
    const snap = await orTimeout(getDocsFromServer(rentalsQuery));
    return snap.docs
      .map((item) => rentalFromDoc(item.id, item.data() as Record<string, unknown>))
      .filter((item) => !rentalIsReturned(item));
  };
  try {
    return await read(openQuery);
  } catch {
    try {
      return await read(query(collection(db, 'rentals'), where('ownerId', '==', uid)));
    } catch {
      return null;
    }
  }
}

/** Read the server cards first, then send anything this phone still owes. */
export async function refreshFromServer() {
  const remote = await fetchOpenRentals();
  if (remote) await reconcilePhoneRentals(remote);
  emit();
  await syncAll();
}

const historyCursor = new Map<string, QueryDocumentSnapshot>();
const historyDone = new Map<string, boolean>();
const historyExtended = new Map<string, boolean>();

export function vehicleHistoryHasMore(vehicleId: string) {
  return historyDone.get(vehicleId) === false;
}

function rentalsFromSnap(snap: { docs: QueryDocumentSnapshot[] }, uid: string) {
  return snap.docs
    .map((item) => rentalFromDoc(item.id, item.data() as Record<string, unknown>))
    .filter((item, index) => {
      const owner = snap.docs[index]?.get('ownerId');
      return !owner || owner === uid;
    });
}

async function loadVehicleRentalPage(vehicleId: string, fromServer: boolean, older: boolean) {
  const uid = currentOwnerId();
  const keepPlace = !older && historyExtended.get(vehicleId) === true;
  const savedCursor = keepPlace ? historyCursor.get(vehicleId) : undefined;
  const savedDone = keepPlace ? historyDone.get(vehicleId) : undefined;
  if (!older && !keepPlace) {
    historyCursor.delete(vehicleId);
    historyDone.delete(vehicleId);
  } else if (older && (historyDone.get(vehicleId) || !historyCursor.get(vehicleId))) {
    return [] as LocalRental[];
  }
  const cursor = older ? historyCursor.get(vehicleId) : undefined;
  const pageSize = HISTORY_ON_PHONE + 1;
  const rentalsQuery = cursor
    ? query(collection(db, 'rentals'), where('ownerId', '==', uid), where('vehicleId', '==', vehicleId), orderBy('createdAt', 'desc'), startAfter(cursor), limit(pageSize))
    : query(collection(db, 'rentals'), where('ownerId', '==', uid), where('vehicleId', '==', vehicleId), orderBy('createdAt', 'desc'), limit(pageSize));
  const apply = (snap: { docs: QueryDocumentSnapshot[] }) => {
    const extra = snap.docs.length > HISTORY_ON_PHONE;
    const docs = extra ? snap.docs.slice(0, HISTORY_ON_PHONE) : snap.docs;
    const last = docs[docs.length - 1];
    if (!keepPlace) {
      if (last) historyCursor.set(vehicleId, last);
      historyDone.set(vehicleId, !extra);
    } else if (savedCursor) {
      historyCursor.set(vehicleId, savedCursor);
      if (savedDone !== undefined) historyDone.set(vehicleId, savedDone);
    }
    return rentalsFromSnap({ docs }, uid);
  };
  try {
    return apply(await orTimeout(getDocsFromServer(rentalsQuery)));
  } catch {
    if (!fromServer) {
      try {
        return apply(await orTimeout(getDocs(rentalsQuery)));
      } catch {
        // The ordered page is not on the phone. Fall through and load what is saved.
      }
    }
    if (older) throw new Error('Older rentals could not be loaded.');
    if (fromServer) throw new Error('Rentals could not be loaded.');
    const snap = await orTimeout(getDocs(query(collection(db, 'rentals'), where('ownerId', '==', uid), where('vehicleId', '==', vehicleId))));
    historyDone.set(vehicleId, true);
    return rentalsFromSnap(snap, uid).sort((a, b) => b.createdAt - a.createdAt);
  }
}

export async function fetchVehicleRentals(vehicleId: string, fromServer = false) {
  return loadVehicleRentalPage(vehicleId, fromServer, false);
}

export async function fetchOlderVehicleRentals(vehicleId: string) {
  historyExtended.set(vehicleId, true);
  return loadVehicleRentalPage(vehicleId, true, true);
}

export async function fetchAllVehicleRentals(vehicleId: string) {
  const all: LocalRental[] = [];
  let page = await fetchVehicleRentals(vehicleId, true);
  all.push(...page);
  while (vehicleHistoryHasMore(vehicleId)) {
    page = await fetchOlderVehicleRentals(vehicleId);
    if (!page.length) break;
    all.push(...page);
  }
  return all;
}

export async function deleteVehicleRecord(vehicleId: string) {
  const uid = currentOwnerId();
  let remote: LocalRental[] = [];
  try {
    const snap = await orTimeout(getDocs(query(collection(db, 'rentals'), where('ownerId', '==', uid), where('vehicleId', '==', vehicleId))));
    remote = rentalsFromSnap(snap, uid);
  } catch (error) {
    if (error instanceof Error && error.message === DELETE_WAIT) throw error;
  }
  const local = (await loadRentals()).filter((rental) => rental.vehicleId === vehicleId);
  const seen = new Set<string>();
  for (const rental of [...local, ...remote]) {
    const key = rental.remoteId || rental.localId;
    if (seen.has(key)) continue;
    seen.add(key);
    await deleteRental(rental);
  }
  const covers = await loadCovers();
  const cover = covers.find((item) => item.vehicleId === vehicleId);
  if (cover) {
    await deleteStoredFile(cover.localUri);
    await deleteStoredObject(cover.remoteUrl);
  }
  await saveCovers(covers.filter((item) => item.vehicleId !== vehicleId));
  const snap = await orTimeout(getDoc(doc(db, 'vehicles', vehicleId))).catch(() => null);
  const photoUrl = snap?.exists() ? String(snap.get('photoUrl') || '') : '';
  if (photoUrl) await deleteStoredObject(photoUrl);
  await orTimeout(deleteDoc(doc(db, 'vehicles', vehicleId)));
  const cached = (await loadCachedVehicles()).filter((item) => item.id !== vehicleId);
  await saveCachedVehicles(cached, true);
}

export async function fetchRentalByLocalId(localId: string) {
  const uid = currentOwnerId();
  const rentalsQuery = query(collection(db, 'rentals'), where('ownerId', '==', uid), where('localId', '==', localId));
  const read = async (fromServer: boolean) => {
    const snap = await orTimeout(fromServer ? getDocsFromServer(rentalsQuery) : getDocs(rentalsQuery));
    const first = snap.docs.find((item) => !item.get('ownerId') || item.get('ownerId') === uid);
    return first ? rentalFromDoc(first.id, first.data() as Record<string, unknown>) : undefined;
  };
  try {
    return await read(true);
  } catch {
    return read(false);
  }
}
