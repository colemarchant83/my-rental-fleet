import { Directory, File } from 'expo-file-system';
import * as FileSystem from 'expo-file-system/legacy';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { resolveStoredUri } from './media';

export type PhoneSave = { relativePath: string; localUri?: string; remoteUrl?: string; text?: string };

function piece(name: string) {
  return name.replace(/[\\/]+/g, ' ').trim() || 'file';
}

function childDir(parent: Directory, name: string) {
  const next = new Directory(parent, piece(name));
  if (!next.exists) next.create({ idempotent: true, intermediates: true });
  return next;
}

function mediaKind(name: string) {
  const lower = name.toLowerCase();
  if (/\.(jpe?g|png|webp|heic|heif|gif)$/.test(lower)) return 'image' as const;
  if (/\.(mp4|mov|m4v)$/.test(lower)) return 'video' as const;
  return '';
}

async function photoPreview(uri: string) {
  const context = ImageManipulator.manipulate(uri, { maxWidth: 720 });
  try {
    const image = await context.renderAsync();
    try {
      const saved = await image.saveAsync({ compress: 0.62, format: SaveFormat.JPEG });
      try {
        return `data:image/jpeg;base64,${await new File(saved.uri).base64()}`;
      } finally {
        const temp = new File(saved.uri);
        if (temp.exists) temp.delete();
      }
    } finally {
      image.release();
    }
  } finally {
    context.release();
  }
}

async function putFile(dir: Directory, name: string, localUri?: string, remoteUrl?: string) {
  const dest = new File(dir, piece(name));
  if (dest.exists) dest.delete();
  const local = resolveStoredUri(localUri);
  if (local && !local.startsWith('http') && !local.startsWith('idb:') && !local.startsWith('blob:') && !local.startsWith('data:')) {
    const source = new File(local);
    if (source.exists) {
      await source.copy(dest);
      return dest;
    }
  }
  if (!remoteUrl) throw new Error('missing');
  const temp = `${FileSystem.cacheDirectory}save-${Date.now()}-${Math.random().toString(36).slice(2)}-${piece(name)}`;
  const result = await FileSystem.downloadAsync(remoteUrl, temp);
  const info = await FileSystem.getInfoAsync(result.uri).catch(() => null);
  const size = info && info.exists && 'size' in info && typeof info.size === 'number' ? info.size : 0;
  const range = result.headers['Content-Range'] || result.headers['content-range'] || '';
  const total = Number(range.split('/')[1] || result.headers['Content-Length'] || result.headers['content-length'] || size);
  const complete = (result.status === 200 || result.status === 206) && size > 0 && (!total || size >= total - 1024);
  if (!complete) {
    await FileSystem.deleteAsync(result.uri, { idempotent: true }).catch(() => undefined);
    throw new Error('missing');
  }
  try {
    await new File(result.uri).copy(dest);
  } finally {
    await FileSystem.deleteAsync(result.uri, { idempotent: true }).catch(() => undefined);
  }
  return dest;
}

export async function saveWithPhoneFiles(file: globalThis.File) {
  const directory = await Directory.pickDirectoryAsync();
  const stored = directory.createFile(file.name, 'application/zip');
  await stored.write(new Uint8Array(await file.arrayBuffer()));
  return 'saved' as const;
}

export async function savePhoneFolder(
  folderName: string,
  files: PhoneSave[],
  html?: (previews: Record<string, string>) => { name: string; text: string },
) {
  const picked = await Directory.pickDirectoryAsync();
  const folder = childDir(picked, folderName);
  const missing: string[] = [];
  const previews: Record<string, string> = {};
  const images: { relative: string; uri: string }[] = [];
  let saved = 0;
  for (const item of files) {
    const parts = item.relativePath.split('/').filter(Boolean);
    const fileName = parts.pop();
    if (!fileName) continue;
    let dir = folder;
    for (const part of parts) dir = childDir(dir, part);
    try {
      const dest = await putFile(dir, fileName, item.localUri, item.remoteUrl);
      const kind = mediaKind(fileName);
      if (kind === 'image') images.push({ relative: item.relativePath, uri: dest.uri });
      else previews[item.relativePath] = item.relativePath;
      saved += 1;
    } catch (error) {
      if (wasCancelled(error)) throw error;
      missing.push(piece(fileName));
    }
  }
  let cursor = 0;
  const worker = async () => {
    while (cursor < images.length) {
      const index = cursor;
      cursor += 1;
      const item = images[index];
      previews[item.relative] = await photoPreview(item.uri).catch(() => item.relative);
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, images.length) }, () => worker()));
  if (html) {
    const page = html(previews);
    const card = new File(folder, piece(page.name));
    if (card.exists) card.delete();
    card.create();
    await card.write(page.text);
    saved += 1;
  }
  return { missing, saved, folderName: folder.name };
}

function wasCancelled(error: unknown) {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: string }).code ?? '';
  return error.name === 'AbortError' || code === 'ERR_CANCELED' || /cancel/i.test(error.message);
}