import AsyncStorage from '@react-native-async-storage/async-storage';
import * as StoreReview from 'expo-store-review';
import { Platform } from 'react-native';

const KEY = 'review-prompt';
const ASK_AFTER = 3;
const AGAIN_AFTER_MS = 120 * 24 * 60 * 60 * 1000;

let triedThisSession = false;

/** The stores show their own review card, and they decide whether it appears. */
export function noteInspectionSaved() {
  if (Platform.OS === 'web') return;
  void askAfterEnoughSaves();
}

async function askAfterEnoughSaves() {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    const saved = raw ? (JSON.parse(raw) as { count?: number; askedAt?: number }) : {};
    const count = (saved.count || 0) + 1;
    const askedAt = saved.askedAt || 0;
    await AsyncStorage.setItem(KEY, JSON.stringify({ count, askedAt }));
    const due = count >= ASK_AFTER && Date.now() - askedAt > AGAIN_AFTER_MS;
    if (!due || triedThisSession) return;
    triedThisSession = true;
    if (!(await StoreReview.isAvailableAsync())) return;
    await StoreReview.requestReview();
    await AsyncStorage.setItem(KEY, JSON.stringify({ count, askedAt: Date.now() }));
  } catch {
    // A missed review card must not affect the inspection that was just saved.
  }
}
