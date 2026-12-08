import { useEffect, useState } from 'react';
import * as FileSystem from 'expo-file-system/legacy';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { Image, Platform } from 'react-native';

function extension(uri: string, fallback: string) {
  const clean = uri.split('?')[0]?.toLowerCase() ?? '';
  if (clean.endsWith('.png')) return 'png';
  if (clean.endsWith('.mp4')) return 'mp4';
  if (clean.endsWith('.mov')) return 'mov';
  if (clean.endsWith('.webp')) return 'webp';
  return fallback;
}

export function contentTypeFor(uri: string) {
  const ext = extension(uri, 'jpg');
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'mp4' || ext === 'mov') return 'video/mp4';
  return 'image/jpeg';
}

export function isStoredFile(uri?: string) {
  return !!uri && (uri.includes('fleet-media/') || uri.startsWith('idb:'));
}

/** A TestFlight update can move the app folder. The photo stays; only the old path breaks. */
export function resolveStoredUri(uri?: string) {
  if (!uri || uri.startsWith('idb:') || uri.startsWith('http') || uri.startsWith('blob:') || uri.startsWith('data:')) return uri || '';
  const marker = 'fleet-media/';
  const index = uri.indexOf(marker);
  if (index === -1) return uri;
  const root = FileSystem.documentDirectory ?? FileSystem.cacheDirectory;
  if (!root) return uri;
  return `${root}${uri.slice(index)}`;
}

function openMediaDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('fleet-media', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('files');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function mediaByteSize(uri?: string) {
  if (!uri) return 0;
  const stored = await readStoredBlob(uri).catch(() => null);
  if (stored) return stored.size;
  if (Platform.OS !== 'web') {
    const info = await FileSystem.getInfoAsync(uri);
    if (info.exists && 'size' in info && typeof info.size === 'number') return info.size;
  }
  const response = await fetch(uri).catch(() => null);
  if (!response?.ok) return 0;
  return (await response.blob()).size;
}

function hex(buffer: ArrayBuffer) {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function fingerprint(uri?: string) {
  if (!uri || typeof crypto === 'undefined' || !crypto.subtle) return undefined;
  try {
    const stored = await readStoredBlob(uri).catch(() => null);
    const blob = stored ?? (await fetch(uri).then((response) => (response.ok ? response.blob() : null)).catch(() => null));
    if (!blob) return undefined;
    return hex(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  } catch {
    return undefined;
  }
}

export async function readStoredBlob(uri?: string): Promise<Blob | null> {
  if (!uri?.startsWith('idb:') || typeof indexedDB === 'undefined') return null;
  const db = await openMediaDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction('files', 'readonly').objectStore('files').get(uri.slice(4));
    request.onsuccess = () => resolve((request.result as Blob | undefined) ?? null);
    request.onerror = () => reject(request.error);
  });
}

async function rememberBlob(blob: Blob) {
  const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const db = await openMediaDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('files', 'readwrite');
    tx.objectStore('files').put(blob, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return `idb:${key}`;
}

async function putStoredBlob(uri: string, blob: Blob) {
  if (!uri.startsWith('idb:') || typeof indexedDB === 'undefined') return;
  const db = await openMediaDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('files', 'readwrite');
    tx.objectStore('files').put(blob, uri.slice(4));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

const displayUrls = new Map<string, string>();
let thumbActive = 0;
const thumbQueue: (() => void)[] = [];

function scheduleThumb<T>(work: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = () => {
      thumbActive += 1;
      work().then(resolve, reject).finally(() => {
        thumbActive -= 1;
        thumbQueue.shift()?.();
      });
    };
    if (thumbActive < 2) start();
    else thumbQueue.push(start);
  });
}

function thumbUri(uri: string) {
  return `idb:thumb-${uri.slice(4)}`;
}

const remoteThumbs = new Map<string, string>();
const failedThumbs = new Set<string>();

/** Small card preview. Full photos are not decoded until one is opened. */
export function useCardThumb(remoteUrl?: string) {
  const source = remoteUrl?.startsWith('http') ? remoteUrl : '';
  const [thumb, setThumb] = useState(() => (source ? remoteThumbs.get(source) ?? '' : ''));
  const [failed, setFailed] = useState(() => (source ? failedThumbs.has(source) : false));
  useEffect(() => {
    if (!source || remoteThumbs.has(source)) return;
    if (failedThumbs.has(source)) {
      setFailed(true);
      return;
    }
    let live = true;
    void scheduleThumb(async () => {
      const cached = remoteThumbs.get(source);
      if (cached) return cached;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      const response = await fetch(source, { signal: controller.signal }).catch(() => null);
      clearTimeout(timer);
      if (!response?.ok) return '';
      const blob = await response.blob();
      const small = await scaleImage(blob, 640, 0.72);
      const url = URL.createObjectURL(small || blob);
      remoteThumbs.set(source, url);
      return url;
    }).then((url) => {
      if (!live) return;
      if (url) setThumb(url);
      else {
        failedThumbs.add(source);
        setFailed(true);
      }
    }).catch(() => {
      if (!live) return;
      failedThumbs.add(source);
      setFailed(true);
    });
    return () => {
      live = false;
    };
  }, [source]);
  return { url: thumb, failed };
}

let decodeLock: Promise<void> = Promise.resolve();

function decodeOne<T>(work: () => Promise<T>): Promise<T> {
  const run = decodeLock.then(work, work);
  decodeLock = run.then(() => undefined, () => undefined);
  return run;
}

async function scaleImage(blob: Blob, max: number, quality: number): Promise<Blob | null> {
  if (blob.type.startsWith('video')) return null;
  return decodeOne(() => drawScaled(blob, max, quality));
}

async function drawScaled(blob: Blob, max: number, quality: number): Promise<Blob | null> {
  if (typeof document === 'undefined' || typeof createImageBitmap === 'undefined') return null;
  let bitmap: ImageBitmap | null = null;
  try {
    try {
      bitmap = await createImageBitmap(blob, { resizeWidth: max, resizeQuality: 'medium' } as ImageBitmapOptions);
    } catch {
      if (blob.size > 1_500_000) return null;
      bitmap = await createImageBitmap(blob);
    }
    const longest = Math.max(bitmap.width, bitmap.height);
    const scale = Math.min(1, max / longest);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    if (scale === 1 && blob.type === 'image/jpeg' && blob.size < 900_000) {
      bitmap.close?.();
      return blob;
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close?.();
      return null;
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close?.();
    bitmap = null;
    const next = await new Promise<Blob | null>((resolve) => canvas.toBlob((file) => resolve(file), 'image/jpeg', quality));
    canvas.width = 0;
    canvas.height = 0;
    return next;
  } catch {
    bitmap?.close?.();
    return null;
  }
}

async function shrinkImage(blob: Blob): Promise<Blob | null> {
  return scaleImage(blob, 960, 0.74);
}

/** Keep a clear inspection photo without holding a 48 megapixel image in memory. */
export async function fitPhotoBlob(blob: Blob) {
  if (blob.type.startsWith('video')) return blob;
  const fitted = await scaleImage(blob, 1920, 0.8);
  return fitted ?? blob;
}

/** Prepare the small on-phone copy so the next screen can show it immediately. */
export async function warmDisplayUri(localUri?: string) {
  if (!localUri?.startsWith('idb:') || displayUrls.has(localUri)) return;
  const savedThumb = await readStoredBlob(thumbUri(localUri)).catch(() => null);
  let blob = savedThumb;
  if (!blob) {
    const full = await readStoredBlob(localUri).catch(() => null);
    if (!full || full.type.startsWith('video')) return;
    const shrunk = full.size < 900_000 && full.type === 'image/jpeg' ? full : await shrinkImage(full);
    blob = shrunk ?? (full.size < 1_500_000 ? full : null);
    if (shrunk && shrunk !== full) await putStoredBlob(thumbUri(localUri), shrunk).catch(() => undefined);
  }
  if (blob) displayUrls.set(localUri, URL.createObjectURL(blob));
}

function looksLikeImage(bytes: Uint8Array) {
  if (bytes.length < 8) return false;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return true;
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return true;
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return true;
  if (bytes[0] === 0x52 && bytes[1] === 0x49) return true;
  // HEIC / HEIF from the iPhone camera starts with "....ftyp"
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true;
  return false;
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = '';
  const chunk = 0x2000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function readableImage(uri: string) {
  const info = await FileSystem.getInfoAsync(uri).catch(() => null);
  if (!info?.exists || !('size' in info) || typeof info.size !== 'number' || info.size < 32) return false;
  const head = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64, position: 0, length: 16 }).catch(() => '');
  if (!head) return false;
  const start = Uint8Array.from(atob(head), (char) => char.charCodeAt(0));
  if (!(start[0] === 0xff && start[1] === 0xd8)) return looksLikeImage(start);
  const tail = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64, position: Math.max(0, info.size - 2), length: 2 }).catch(() => '');
  if (!tail) return false;
  const end = Uint8Array.from(atob(tail), (char) => char.charCodeAt(0));
  return end[0] === 0xff && end[1] === 0xd9;
}

function remoteCacheName(url: string) {
  let hash = 0;
  for (let i = 0; i < url.length; i += 1) hash = (hash * 33 + url.charCodeAt(i)) >>> 0;
  return `photo-${hash.toString(36)}.${extension(url, 'jpg')}`;
}

function remoteDest(url: string) {
  const root = FileSystem.documentDirectory ?? FileSystem.cacheDirectory;
  if (!root) return '';
  return `${root}fleet-media/${remoteCacheName(url)}`;
}

let androidCacheActive = 0;
const androidCacheQueue: (() => void)[] = [];

/** Keep a copy for later, without blocking the photo that is already on screen. */
export function rememberRemotePhoto(url?: string) {
  if (Platform.OS !== 'android' || !url?.startsWith('http')) return;
  const start = () => {
    androidCacheActive += 1;
    void androidCacheRemote(url).finally(() => {
      androidCacheActive -= 1;
      androidCacheQueue.shift()?.();
    });
  };
  if (androidCacheActive < 1) start();
  else androidCacheQueue.push(start);
}

async function androidCacheRemote(url: string) {
  const dest = remoteDest(url);
  if (!dest) return;
  const info = await FileSystem.getInfoAsync(dest).catch(() => null);
  if (info?.exists && 'size' in info && typeof info.size === 'number' && info.size > 32) return;
  const root = FileSystem.documentDirectory ?? FileSystem.cacheDirectory;
  if (!root) return;
  await FileSystem.makeDirectoryAsync(`${root}fleet-media/`, { intermediates: true }).catch(() => undefined);
  await FileSystem.downloadAsync(url, dest).catch(() => undefined);
}

/** Save the whole stored photo. A partial download is not a picture the iPhone can show. */
async function localCopyOfRemote(url: string) {
  const root = FileSystem.documentDirectory ?? FileSystem.cacheDirectory;
  if (!root) return '';
  const dir = `${root}fleet-media/`;
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => undefined);
  const dest = `${dir}${remoteCacheName(url)}`;
  if (await readableImage(dest)) return dest;
  await FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => undefined);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  const response = await fetch(url, { signal: controller.signal }).catch(() => null);
  clearTimeout(timer);
  if (!response?.ok) return '';
  const buffer = await response.arrayBuffer().catch(() => null);
  if (!buffer || buffer.byteLength < 32) return '';
  const bytes = new Uint8Array(buffer);
  if (!looksLikeImage(bytes)) return '';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && !(bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9)) return '';
  await FileSystem.writeAsStringAsync(dest, bytesToBase64(bytes), { encoding: FileSystem.EncodingType.Base64 });
  return (await readableImage(dest)) ? dest : '';
}

export function useDisplayUri(localUri?: string, remoteUrl?: string, paced = false) {
  const localFile = resolveStoredUri(localUri);
  const stored = [localFile, remoteUrl].find((uri) => isStoredFile(uri));
  const direct = [localFile, remoteUrl].find((uri) => !!uri && (uri.startsWith('http') || uri.startsWith('blob:') || uri.startsWith('data:')));
  const phoneFile = Platform.OS !== 'web'
    && !!localFile
    && !localFile.startsWith('http')
    && !localFile.startsWith('idb:')
    && !localFile.startsWith('blob:')
    && !localFile.startsWith('data:')
    ? localFile
    : '';
  const localNow = phoneFile || (stored && Platform.OS !== 'web' && !stored.startsWith('idb:') ? resolveStoredUri(stored) : '');
  const [shown, setShown] = useState(localNow);
  const [remoteFailed, setRemoteFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setRemoteFailed(false);
    let live = true;
    if (stored?.startsWith('idb:')) {
      const known = displayUrls.get(stored);
      if (known) setShown(known);
      else {
        setShown('');
        void scheduleThumb(() => warmDisplayUri(stored)).then(() => {
          if (live) setShown(displayUrls.get(stored) ?? '');
        });
      }
      return () => {
        live = false;
      };
    }
    if (phoneFile) {
      setShown(phoneFile);
      return () => {
        live = false;
      };
    }
    if (stored && Platform.OS !== 'web') {
      // The file is already on the phone. Checking every photo, and re-downloading
      // iPhone HEIC files that fail a JPEG test, is what made airplane-mode opens stall.
      setShown(resolveStoredUri(stored));
      return () => {
        live = false;
      };
    }
    if (Platform.OS === 'android' && direct?.startsWith('http')) {
      // Show the photo now. Copying the whole file before the picture appears is what made a large card sit on "Loading photo".
      setShown(direct);
      const dest = remoteDest(direct);
      if (dest) {
        void FileSystem.getInfoAsync(dest).then((info) => {
          if (!live) return;
          if (info?.exists && 'size' in info && typeof info.size === 'number' && info.size > 32) setShown(dest);
        }).catch(() => undefined);
      }
      return () => {
        live = false;
      };
    }
    if (Platform.OS !== 'web' && direct?.startsWith('http')) {
      setShown('');
      const prepare = () => localCopyOfRemote(direct);
      void (paced ? scheduleThumb(prepare) : prepare()).then((path) => {
        if (live) setShown(path);
      });
      return () => {
        live = false;
      };
    }
    setShown('');
    return () => {
      live = false;
    };
  }, [localUri, remoteUrl, stored, direct, paced, phoneFile]);

  const waitingOnPhone = !!stored?.startsWith('idb:') && !shown;
  const waitingLocal = Platform.OS !== 'web' && !!stored && !stored.startsWith('idb:') && !shown && !remoteFailed;
  const waitingDownload = Platform.OS !== 'web' && !!direct?.startsWith('http') && !stored && !shown && !remoteFailed;
  return {
    uri: shown || (waitingOnPhone || waitingLocal || waitingDownload || remoteFailed ? '' : direct ?? ''),
    attempt,
    failRemote: () => {
      if (shown && !shown.startsWith('http')) return;
      if (attempt < 1 && direct?.startsWith('http')) {
        setAttempt(1);
        return;
      }
      setRemoteFailed(true);
    },
  };
}

function blobToDataUrl(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** Copy a picked photo or video into app storage so it survives a refresh and a lost signal. */
async function fitNativePhoto(uri: string) {
  const context = ImageManipulator.manipulate(uri, { maxWidth: 1920, maxHeight: 1920 });
  try {
    const image = await context.renderAsync();
    try {
      const saved = await image.saveAsync({ compress: 0.8, format: SaveFormat.JPEG });
      return saved.uri;
    } finally {
      image.release();
    }
  } finally {
    context.release();
  }
}

export async function persistMedia(uri: string, fallbackExt: string) {
  if (Platform.OS === 'web') {
    if (typeof indexedDB === 'undefined') throw new Error('Could not keep this photo on the device.');
    const response = await fetch(uri);
    if (!response.ok) throw new Error('Could not keep this photo on the device.');
    let blob = await response.blob();
    const video = blob.type.startsWith('video') || fallbackExt === 'mp4' || fallbackExt === 'mov';
    if (!video) {
      const fitted = await fitPhotoBlob(blob);
      if ((fitted === blob && blob.size > 3_000_000) || fitted.size > 8_000_000) {
        throw new Error('This photo is too large for the phone to keep. Try a smaller one.');
      }
      blob = fitted;
    }
    return await rememberBlob(blob);
  }
  const root = FileSystem.documentDirectory ?? FileSystem.cacheDirectory;
  if (!root) throw new Error('Could not keep this photo on the device.');
  const video = fallbackExt === 'mp4' || fallbackExt === 'mov';
  const remote = uri.startsWith('http://') || uri.startsWith('https://');
  let source = uri;
  let fitted = '';
  if (!video && !remote) {
    fitted = await fitNativePhoto(uri).catch(() => '');
    if (fitted) source = fitted;
  }
  const dir = `${root}fleet-media/`;
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => undefined);
  const dest = `${dir}${Date.now()}-${Math.random().toString(36).slice(2)}.${video ? extension(uri, fallbackExt) : 'jpg'}`;
  const finish = async (saved: string) => {
    if (fitted && fitted !== saved) await FileSystem.deleteAsync(fitted, { idempotent: true }).catch(() => undefined);
    return saved;
  };
  if (remote) {
    const result = await FileSystem.downloadAsync(uri, dest);
    if (result.status !== 200) {
      await FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => undefined);
      throw new Error('Could not keep this photo on the device.');
    }
    return finish(result.uri);
  }
  try {
    await FileSystem.copyAsync({ from: source, to: dest });
    return finish(dest);
  } catch {
    const info = await FileSystem.getInfoAsync(source).catch(() => null);
    const size = info && info.exists && 'size' in info && typeof info.size === 'number' ? info.size : 0;
    if (size > 8_000_000) throw new Error('Could not keep this photo on the device.');
    const response = await fetch(source);
    const dataUrl = await blobToDataUrl(await response.blob());
    const base64 = dataUrl.split(',')[1] ?? '';
    if (!base64) throw new Error('Could not keep this photo on the device.');
    await FileSystem.writeAsStringAsync(dest, base64, { encoding: FileSystem.EncodingType.Base64 });
    return finish(dest);
  }
}

export async function deleteStoredFile(uri?: string) {
  if (uri?.startsWith('idb:') && typeof indexedDB !== 'undefined') {
    const db = await Promise.race([
      openMediaDb(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('storage')), 4000)),
    ]).catch(() => null);
    if (!db) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 4000);
      try {
        const tx = db.transaction('files', 'readwrite');
        tx.objectStore('files').delete(uri.slice(4));
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        tx.oncomplete = done;
        tx.onerror = done;
        tx.onabort = done;
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    return;
  }
  if (!isStoredFile(uri) || !uri) return;
  await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
}

/** True only when the uploaded file can actually be opened. A private link does not count. */
export function remoteMediaLoads(url: string, kind: 'image' | 'video') {
  if (Platform.OS === 'web' && typeof document !== 'undefined') {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 8000);
      const done = (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok);
      };
      if (kind === 'video') {
        const video = document.createElement('video');
        video.crossOrigin = 'anonymous';
        video.preload = 'metadata';
        video.onloadedmetadata = () => {
          if (Number.isFinite(video.duration) && video.duration > 0) {
            done(true);
            return;
          }
          const onTime = () => {
            video.removeEventListener('timeupdate', onTime);
            done(Number.isFinite(video.duration) && video.duration > 0);
          };
          video.addEventListener('timeupdate', onTime);
          try {
            video.currentTime = 1e101;
          } catch {
            done(false);
          }
        };
        video.onerror = () => done(false);
        video.src = url;
        return;
      }
      const img = new window.Image();
      img.onload = () => done(true);
      img.onerror = () => done(false);
      img.src = url;
    });
  }
  if (kind === 'image' && Platform.OS !== 'android') {
    return Image.prefetch(url).then((ok) => ok !== false).catch(() => false);
  }
  return fetch(url, { method: 'HEAD' }).then((res) => res.ok).catch(() => false);
}
