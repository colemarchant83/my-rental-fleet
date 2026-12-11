import * as FileSystem from 'expo-file-system/legacy';
import { Platform } from 'react-native';
import { mediaByteSize, readStoredBlob } from './media';
import { holdUploadService, releaseUploadService } from '../modules/upload-service/src';

// Uploads go through a Cloudflare Worker. The R2 key never lives in the app.

const SIGNER = (process.env.EXPO_PUBLIC_R2_SIGNER ?? 'https://my-rental-fleet-media.colemarchant.workers.dev').replace(/\/$/, '');

function uploadBudget(bytes: number) {
  const steps = Math.ceil(bytes / (5 * 1024 * 1024));
  return Math.min(15 * 60_000, Math.max(3 * 60_000, steps * 45_000));
}

async function fileBody(localUri: string, contentType: string) {
  const stored = await readStoredBlob(localUri).catch(() => null);
  if (stored) {
    const type = stored.type && stored.type !== 'application/octet-stream' ? stored.type : contentType;
    const body = stored.type ? stored : new Blob([stored], { type });
    return { body: body.slice(0, body.size, type), type };
  }
  const response = await fetch(localUri).catch(() => null);
  if (!response?.ok) throw new Error('Could not read the saved photo.');
  const blob = await response.blob();
  const type = blob.type && blob.type !== 'application/octet-stream' ? blob.type : contentType;
  const body = blob.type ? blob : new Blob([blob], { type });
  return { body: body.slice(0, body.size, type), type };
}

function putBlob(endpoint: string, body: Blob, type: string) {
  const budget = uploadBudget(body.size);
  return new Promise<string>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const timer = setTimeout(() => {
      xhr.abort();
    }, budget);
    const fail = () => {
      clearTimeout(timer);
      reject(new Error('The video is still on this phone. Leave this screen open while it uploads.'));
    };
    xhr.open('PUT', endpoint);
    xhr.setRequestHeader('Content-Type', type);
    xhr.onload = () => {
      clearTimeout(timer);
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(`Media upload failed (${xhr.status})`));
        return;
      }
      resolve(xhr.responseText.trim());
    };
    xhr.onerror = fail;
    xhr.onabort = fail;
    xhr.send(body);
  });
}

async function uploadMultipart(key: string, body: Blob, type: string) {
  const start = await fetch(`${SIGNER}/upload/start?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': type },
  });
  if (start.status === 404) return '';
  if (!start.ok) throw new Error(`Media upload failed (${start.status})`);
  const { uploadId } = (await start.json()) as { uploadId?: string };
  if (!uploadId) throw new Error('Media upload failed');
  const size = 6 * 1024 * 1024;
  const parts: { partNumber: number; etag: string }[] = [];
  for (let index = 0; index * size < body.size; index += 1) {
    const chunk = body.slice(index * size, Math.min(body.size, (index + 1) * size), type);
    const response = await putBlob(
      `${SIGNER}/upload/part?key=${encodeURIComponent(key)}&uploadId=${encodeURIComponent(uploadId)}&part=${index + 1}`,
      chunk,
      type
    );
    const part = JSON.parse(response) as { partNumber: number; etag: string };
    parts.push(part);
  }
  const finish = await fetch(`${SIGNER}/upload/finish?key=${encodeURIComponent(key)}&uploadId=${encodeURIComponent(uploadId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(parts),
  });
  if (!finish.ok) throw new Error(`Media upload failed (${finish.status})`);
  const uploaded = (await finish.text()).trim();
  return uploaded.startsWith('http') ? uploaded : `${SIGNER}/media/${key}`;
}

let chunkedUploads: Promise<boolean> | null = null;

function canChunkUploads() {
  if (!chunkedUploads) {
    chunkedUploads = fetch(`${SIGNER}/upload/start`, { method: 'GET' })
      .then((response) => response.ok)
      .catch(() => false);
  }
  return chunkedUploads;
}

const inflight = new Map<string, Promise<string>>();

let walkaroundOpen = false;
const walkaroundHoldListeners = new Set<() => void>();

/** The walk-around camera is on screen. File sends wait so a background upload does not stop the recording. */
export function setWalkaroundUploadHold(open: boolean) {
  const wasOpen = walkaroundOpen;
  walkaroundOpen = open;
  if (wasOpen && !open) walkaroundHoldListeners.forEach((listener) => listener());
}

export function walkaroundUploadHeld() {
  return walkaroundOpen;
}

export function onWalkaroundUploadHoldReleased(listener: () => void) {
  walkaroundHoldListeners.add(listener);
  return () => walkaroundHoldListeners.delete(listener);
}

function waitUntilWalkaroundClosed() {
  if (Platform.OS !== 'ios' || !walkaroundOpen) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (!walkaroundOpen) {
        clearInterval(timer);
        resolve();
      }
    }, 300);
  });
}

/** One send per file. A second request for the same file waits for the first instead of starting over.
 * Store app: replace this website send with the phone's background upload so it continues after the app is closed or the phone is locked. */
export function beginUpload(localUri: string, key: string, contentType: string) {
  const running = inflight.get(localUri);
  if (running) return running;
  holdUploadService();
  const job = uploadFile(localUri, key, contentType).finally(() => {
    if (inflight.get(localUri) === job) inflight.delete(localUri);
    releaseUploadService();
  });
  inflight.set(localUri, job);
  return job;
}

function phoneUploadFailed(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /NSURLError|Unable to upload the file|BackgroundUploadTask/i.test(message);
}

function putPhoneFile(localUri: string, endpoint: string, contentType: string, sessionType: FileSystem.FileSystemSessionType) {
  return FileSystem.uploadAsync(endpoint, localUri, {
    httpMethod: 'PUT',
    uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
    sessionType,
    headers: { 'Content-Type': contentType },
  });
}

async function storedFileMatches(localUri: string, remoteUrl: string) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const localSize = await mediaByteSize(localUri);
    try {
      const response = await fetch(remoteUrl, { method: 'HEAD' });
      const remoteSize = Number(response.headers.get('content-length') || 0);
      if (response.ok && localSize > 0 && remoteSize > 0) return remoteSize === localSize ? 'match' : 'different';
    } catch {
    }
    if (attempt < 7) await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 400 : 1000));
  }
  return 'unread';
}

async function acceptedUpload(localUri: string, remoteUrl: string) {
  const result = await storedFileMatches(localUri, remoteUrl);
  if (result === 'different') throw new Error('The stored file does not match this phone.');
  return remoteUrl;
}

export async function uploadFile(localUri: string, key: string, contentType: string, signal?: AbortSignal): Promise<string> {
  if (!SIGNER) {
    throw new Error('Media storage is not connected yet.');
  }

  const endpoint = `${SIGNER}/upload?key=${encodeURIComponent(key)}`;

  if (Platform.OS === 'web') {
    const file = await fileBody(localUri, contentType);
    if (!file.body.size) throw new Error('Could not read the saved photo.');
    if (file.body.size > 20 * 1024 * 1024 && (await canChunkUploads())) {
      const multipart = await uploadMultipart(key, file.body, file.type);
      if (multipart) return acceptedUpload(localUri, multipart);
    }
    const uploaded = await putBlob(endpoint, file.body, file.type);
    return acceptedUpload(localUri, uploaded.startsWith('http') ? uploaded : `${SIGNER}/media/${key}`);
  }

  const background = FileSystem.FileSystemSessionType.BACKGROUND;
  const foreground = FileSystem.FileSystemSessionType.FOREGROUND;
  await waitUntilWalkaroundClosed();
  const session = background;
  let result;
  try {
    result = await putPhoneFile(localUri, endpoint, contentType, session);
  } catch (error) {
    if (Platform.OS !== 'ios' || session === foreground || !phoneUploadFailed(error)) throw error;
    result = await putPhoneFile(localUri, endpoint, contentType, foreground);
  }

  if (result.status !== 200 && result.status !== 201) {
    throw new Error(`Media upload failed (${result.status})`);
  }

  const uploaded = result.body?.trim();
  return acceptedUpload(localUri, uploaded && uploaded.startsWith('http') ? uploaded : `${SIGNER}/media/${key}`);
}

function deleteOnce(remoteUrl: string) {
  return new Promise<void>((resolve, reject) => {
    const fail = () => reject(new Error('storage'));
    if (typeof XMLHttpRequest === 'undefined') {
      fetch(remoteUrl, { method: 'DELETE', cache: 'no-store' })
        .then((response) => {
          if (response.ok || response.status === 404) resolve();
          else reject(new Error('Could not delete the stored photo.'));
        })
        .catch(fail);
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open('DELETE', remoteUrl);
    xhr.timeout = 20000;
    xhr.onload = () => {
      if (xhr.status === 200 || xhr.status === 204 || xhr.status === 404) resolve();
      else reject(new Error('Could not delete the stored photo.'));
    };
    xhr.onerror = fail;
    xhr.ontimeout = fail;
    xhr.send();
  });
}

export async function deleteStoredObject(remoteUrl?: string) {
  if (!remoteUrl || !SIGNER || !remoteUrl.startsWith(`${SIGNER}/media/`)) return;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await deleteOnce(remoteUrl);
      return;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'storage') throw error;
      await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
    }
  }
  throw new Error('This rental was not deleted. The phone could not reach storage. Check the connection and try again.');
}
