import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut,
  type User,
} from 'firebase/auth';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { collection, getDocs, query, updateDoc, where } from 'firebase/firestore';
import { auth, db } from './firebase';

const OWNED = ['vehicles', 'rentals', 'maintenance', 'uploadAlerts'];

/** Accounts created before this confirmation was added stay signed in without it. */
const VERIFY_AFTER = Date.parse('2026-11-13T19:00:00.000Z');

export function currentOwnerId() {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('Sign in before saving.');
  return uid;
}

export function signedInEmail() {
  return auth.currentUser?.email ?? '';
}

export function needsEmailVerification(user: User) {
  if (user.emailVerified) return false;
  const created = Date.parse(user.metadata.creationTime || '');
  if (!Number.isFinite(created)) return true;
  return created >= VERIFY_AFTER;
}

export function watchAccount(onChange: (user: User | null) => void) {
  return onAuthStateChanged(auth, onChange);
}

let openingAccount = false;

export function markOpeningAccount() {
  openingAccount = true;
}

export function consumeOpeningAccount() {
  const opening = openingAccount;
  openingAccount = false;
  return opening;
}

export async function createAccount(email: string, password: string) {
  const credential = await createUserWithEmailAndPassword(auth, email.trim(), password);
  return credential.user;
}

export async function signInAccount(email: string, password: string) {
  const credential = await signInWithEmailAndPassword(auth, email.trim(), password);
  return credential.user;
}

export async function resetPassword(email: string) {
  await sendPasswordResetEmail(auth, email.trim());
}

export async function sendVerificationEmail() {
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in before confirming the email.');
  try {
    await sendEmailVerification(user, {
      url: 'https://my-rental-fleet.com/email-confirmed',
      handleCodeInApp: false,
    });
  } catch (error) {
    const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : '';
    if (code !== 'auth/unauthorized-continue-uri') throw error;
    await sendEmailVerification(user);
  }
}

export async function emailIsVerified() {
  const user = auth.currentUser;
  if (!user) return false;
  await user.reload();
  return user.emailVerified;
}

export async function signOutAccount() {
  await signOut(auth);
}

function yardKey(key: string) {
  return key.startsWith('fleet.') || key.startsWith('fleet-') || key.startsWith('mrf-');
}

/** Removes the yard stored on this phone. Does not delete the login. */
export async function eraseLocalYard() {
  const keys = await AsyncStorage.getAllKeys().catch(() => [] as string[]);
  const mine = keys.filter(yardKey);
  if (mine.length) await AsyncStorage.multiRemove(mine).catch(() => undefined);
  if (typeof localStorage !== 'undefined') {
    for (const key of Object.keys(localStorage)) {
      if (yardKey(key)) localStorage.removeItem(key);
    }
  }
}

async function phoneOffline() {
  const state = await Promise.race([
    NetInfo.fetch().catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 700)),
  ]);
  return state?.isConnected === false;
}

function loginIsGone(error: unknown) {
  const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : '';
  return code === 'auth/user-not-found' || code === 'auth/user-disabled';
}

/** One watch for the whole app. A phone with no service is left alone. */
export function watchLogin() {
  let checking = false;
  const look = () => {
    if (checking || !auth.currentUser) return;
    checking = true;
    void (async () => {
      const user = auth.currentUser;
      if (!user || await phoneOffline()) return;
      try {
        await user.reload();
      } catch (error) {
        if (!loginIsGone(error) || auth.currentUser?.uid !== user.uid) return;
        await eraseLocalYard();
        await signOut(auth).catch(() => undefined);
      }
    })().finally(() => {
      checking = false;
    });
  };
  look();
  const unsub = NetInfo.addEventListener((state) => {
    if (state.isConnected !== false) look();
  });
  const active = AppState.addEventListener('change', (next) => {
    if (next === 'active') look();
  });
  const pulse = setInterval(look, 20000);
  return () => {
    unsub();
    active.remove();
    clearInterval(pulse);
  };
}

/** Old records with no owner are claimed. This looks only for those, never every yard's history. */
export async function claimExistingRecords(uid: string) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  for (const name of OWNED) {
    const snap = await getDocs(query(collection(db, name), where('ownerId', '==', null))).catch(() => null);
    if (!snap) continue;
    for (const item of snap.docs) {
      await updateDoc(item.ref, { ownerId: uid }).catch(() => undefined);
    }
  }
}

export function accountError(error: unknown) {
  const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : '';
  if (code === 'auth/invalid-email' || code === 'auth/missing-email') return 'Enter a valid email address.';
  if (code === 'auth/email-already-in-use') return 'That email already has an account. Sign in instead.';
  if (code === 'auth/weak-password') return 'Use a password of at least 6 characters.';
  if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') return 'That email or password is not right.';
  if (code === 'auth/operation-not-allowed' || code === 'auth/configuration-not-found') return 'Email sign-in is not turned on yet. In Firebase, open Authentication, click Get started if you see it, then open Sign-in method and turn on Email/Password.';
  if (code === 'auth/network-request-failed') return 'A connection is needed to sign in the first time.';
  if (code === 'auth/too-many-requests') return 'Too many tries. Wait a few minutes and try again.';
  return error instanceof Error ? error.message : 'Could not sign in.';
}
