import { PermissionsAndroid, Platform } from 'react-native';
import { requireNativeModule } from 'expo-modules-core';

let depth = 0;
let started = false;

function native() {
  return requireNativeModule('UploadService');
}

async function androidMayShowUploadNotice() {
  if (Number(Platform.Version) < 33) return true;
  try {
    return await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
  } catch {
    return false;
  }
}

export function holdUploadService() {
  if (Platform.OS === 'web') return;
  depth += 1;
  if (depth !== 1 || started) return;
  if (Platform.OS === 'android') {
    void androidMayShowUploadNotice().then((allowed) => {
      if (!allowed || depth === 0 || started) return;
      try {
        native().start();
        started = true;
      } catch {
        // Starting the notice without permission closes the Android app. The upload still runs while it is open.
      }
    });
    return;
  }
  try {
    native().start();
    started = true;
  } catch {
    depth = Math.max(0, depth - 1);
  }
}

export function releaseUploadService() {
  if (Platform.OS === 'web' || depth === 0) return;
  depth -= 1;
  if (depth !== 0) return;
  const wasStarted = started;
  started = false;
  if (!wasStarted) return;
  try {
    native().stop();
  } catch {
    // The upload already finished. A missing notice is not a lost file.
  }
}