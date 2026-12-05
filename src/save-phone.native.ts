import { Directory, File } from 'expo-file-system';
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

async function putFile(dir: Directory, name: string, localUri?: string, remoteUrl?: string) {
  const dest = new File(dir, piece(name));
  if (dest.exists) dest.delete();
  const local = resolveStoredUri(localUri);
  if (local && !local.startsWith('http') && !local.startsWith('idb:') && !local.startsWith('blob:') && !local.startsWith('data:')) {
    const source = new File(local);
    if (!source.exists) throw new Error('missing');
    await source.copy(dest);
    return;
  }
  if (remoteUrl) {
    await File.downloadFileAsync(remoteUrl, dest);
    return;
  }
  throw new Error('missing');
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
  let saved = 0;
  for (const item of files) {
    const parts = item.relativePath.split('/').filter(Boolean);
    const fileName = parts.pop();
    if (!fileName) continue;
    let dir = folder;
    for (const part of parts) dir = childDir(dir, part);
    try {
      await putFile(dir, fileName, item.localUri, item.remoteUrl);
      previews[item.relativePath] = item.relativePath;
      saved += 1;
    } catch (error) {
      if (wasCancelled(error)) throw error;
      missing.push(piece(fileName));
    }
  }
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
