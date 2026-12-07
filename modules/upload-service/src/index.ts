import { Platform } from 'react-native';
import { requireNativeModule } from 'expo-modules-core';

let depth = 0;

function native() {
  return requireNativeModule('UploadService');
}

export function holdUploadService() {
  if (Platform.OS !== 'android') return;
  depth += 1;
  if (depth !== 1) return;
  try {
    native().start();
  } catch {
    depth = Math.max(0, depth - 1);
  }
}

export function releaseUploadService() {
  if (Platform.OS !== 'android' || depth === 0) return;
  depth -= 1;
  if (depth !== 0) return;
  try {
    native().stop();
  } catch {
    // The upload already finished. A missing notice is not a lost file.
  }
}
