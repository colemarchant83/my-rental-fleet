import { Platform, Share } from 'react-native';
import { Directory, File, Paths } from 'expo-file-system';
import { SPOTS, type InspectionSide, type LocalRental, type PhotoRef } from './fleet-store';
import { uploadFile } from './r2';

const APP = 'https://my-rental-fleet.web.app';
const SIGNER = (process.env.EXPO_PUBLIC_R2_SIGNER ?? 'https://my-rental-fleet-media.colemarchant.workers.dev').replace(/\/$/, '');

export type SharedCard = {
  renterName: string;
  machineName: string;
  yearMakeModel?: string;
  vin?: string;
  checkout: InspectionSide;
  checkin?: InspectionSide;
  serverReceivedAt?: number;
  status: 'out' | 'closed';
};

export type SharedMaintenance = {
  kind: 'maintenance';
  work: string;
  date: string;
  notes: string;
  notesAt?: string;
  miles: string;
  hours: string;
  cost: string;
  savedAt: string;
  serverSavedAt?: string;
  machineName: string;
  yearMakeModel?: string;
  vin?: string;
  photos: PhotoRef[];
};

export function isMaintenanceShare(value: SharedCard | SharedMaintenance): value is SharedMaintenance {
  return (value as SharedMaintenance).kind === 'maintenance';
}

function publicSide(side: InspectionSide): InspectionSide {
  const spots = {} as InspectionSide['spots'];
  for (const spot of SPOTS) {
    const current = side.spots[spot.id] ?? { status: '' as const, note: '', photos: [] };
    spots[spot.id] = {
      ...current,
      photos: current.photos
        .filter((photo) => photo.remoteUrl)
        .map((photo) => ({ ...photo, localUri: '' })),
    };
  }
  return { ...side, videoUri: side.videoUrl ? undefined : side.videoUri, spots };
}

export function cardReadyToShare(rental: LocalRental) {
  const sides = [rental.checkout, rental.checkin].filter((side): side is InspectionSide => !!side);
  return sides.every((side) => {
    const photosReady = SPOTS.every((spot) => side.spots[spot.id].photos.every((photo) => !photo.localUri || !!photo.remoteUrl));
    const videoReady = !side.videoUri || !!side.videoUrl || !!side.videoOverLimit;
    return photosReady && videoReady;
  });
}

function shareToken() {
  const time = Date.now().toString(16);
  const first = Math.random().toString(16).slice(2);
  const second = Math.random().toString(16).slice(2);
  return `${time}${first}${second}`.replace(/[^a-z0-9]/g, '').slice(0, 32);
}

async function uploadShare(token: string, payload: SharedCard | SharedMaintenance) {
  const body = JSON.stringify(payload);
  if (Platform.OS === 'web') {
    const file = new globalThis.File([body], 'card.json', { type: 'application/json' });
    const localUrl = URL.createObjectURL(file);
    try {
      await uploadFile(localUrl, `shares/${token}.json`, 'application/json');
    } finally {
      URL.revokeObjectURL(localUrl);
    }
    return;
  }
  const dir = new Directory(Paths.cache, 'share-links');
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  const file = new File(dir, `${token}.json`);
  if (file.exists) file.delete();
  file.create();
  await file.write(body);
  await uploadFile(file.uri, `shares/${token}.json`, 'application/json');
}

export async function publishShareLink(rental: LocalRental, machine?: { nickname?: string; yearMakeModel?: string; vin?: string }) {
  const token = shareToken();
  const payload: SharedCard = {
    renterName: rental.renterName,
    machineName: machine?.nickname || machine?.yearMakeModel || 'Machine',
    yearMakeModel: machine?.yearMakeModel,
    vin: machine?.vin,
    checkout: publicSide(rental.checkout),
    checkin: rental.checkin ? publicSide(rental.checkin) : undefined,
    serverReceivedAt: rental.serverReceivedAt,
    status: rental.status,
  };
  await uploadShare(token, payload);
  return `${APP}/share?id=${token}`;
}

export function maintenanceReadyToShare(photos: PhotoRef[]) {
  return photos.every((photo) => !photo.localUri || !!photo.remoteUrl);
}

export async function publishMaintenanceShare(
  record: {
    work: string;
    date: string;
    notes: string;
    notesAt?: string;
    miles: string;
    hours: string;
    cost: string;
    savedAt: string;
    serverSavedAt?: string;
    photos: PhotoRef[];
  },
  machine?: { nickname?: string; yearMakeModel?: string; vin?: string },
) {
  const token = shareToken();
  const payload: SharedMaintenance = {
    kind: 'maintenance',
    work: record.work,
    date: record.date,
    notes: record.notes,
    notesAt: record.notesAt,
    miles: record.miles,
    hours: record.hours,
    cost: record.cost,
    savedAt: record.savedAt,
    serverSavedAt: record.serverSavedAt,
    machineName: machine?.nickname || machine?.yearMakeModel || 'Machine',
    yearMakeModel: machine?.yearMakeModel,
    vin: machine?.vin,
    photos: record.photos.filter((photo) => photo.remoteUrl).map((photo) => ({ ...photo, localUri: '' })),
  };
  await uploadShare(token, payload);
  return `${APP}/share?id=${token}`;
}

export async function handOffShareLink(url: string, title: string, text: string) {
  if (Platform.OS === 'web') return false;
  if (Platform.OS === 'ios') await Share.share({ title, message: text, url });
  else await Share.share({ title, message: `${text}\n\n${url}` });
  return true;
}
export async function loadSharedCard(token: string): Promise<SharedCard | SharedMaintenance> {
  const response = await fetch(`${SIGNER}/media/shares/${token}.json`);
  if (!response.ok) throw new Error('This link could not be opened.');
  return response.json() as Promise<SharedCard | SharedMaintenance>;
}
