import { useEffect, useState } from 'react';
import { ActivityIndicator, Image, Linking, Platform, StyleSheet, Text, TextInput, View } from 'react-native';
import { Pressable } from '@/components/pressable';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { accountError, consumeOpeningAccount, createAccount, emailIsVerified, markOpeningAccount, resetPassword, sendVerificationEmail, signedInEmail, signInAccount, signOutAccount } from '../account';
import { ensureBillingCode } from '../billing-account';
import { theme } from '../theme';

const RESET_NOTE =
  'If that email has an account, a reset link is on the way. Check the inbox and the spam folder, set a new password, then sign in here.';

const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=com.myrentalfleet.app';
const PLAY_BADGE_URL = 'https://play.google.com/intl/en_us/badges/static/images/badges/en_badge_web_generic.png';

function confirmationNote(email: string) {
  return `A confirmation link was sent to ${email || 'your email'}. Check the inbox and the spam folder and tap the link.`;
}

function StoreButtons() {
  if (Platform.OS !== 'web') return null;
  return (
    <View style={styles.storeRow}>
      <View style={styles.comingSoon}>
        <Text style={styles.comingSoonText}>App Store{'\n'}coming soon!</Text>
      </View>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel="Get it on Google Play"
        onPress={() => void Linking.openURL(PLAY_STORE_URL)}
        style={styles.storeBadge}
      >
        <Image source={{ uri: PLAY_BADGE_URL }} style={styles.storeBadge} resizeMode="contain" />
      </Pressable>
    </View>
  );
}

type Mode = 'in' | 'up' | 'reset';

export function SignInScreen() {
  const insets = useSafeAreaInsets();
  const [mode, setMode] = useState<Mode>('in');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const go = (next: Mode) => {
    setMode(next);
    setError('');
    setNotice('');
  };

  const submit = async () => {
    if (!email.trim() || !password) {
      setError('Enter an email and a password.');
      setNotice('');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    markOpeningAccount();
    try {
      if (mode === 'up') {
        await createAccount(email, password);
        await ensureBillingCode().catch(() => undefined);
      } else await signInAccount(email, password);
    } catch (err) {
      consumeOpeningAccount();
      setError(accountError(err));
    } finally {
      setBusy(false);
    }
  };

  const forgot = async () => {
    if (!email.trim()) {
      setError('Enter the email on the account.');
      setNotice('');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await resetPassword(email);
      setNotice(RESET_NOTE);
    } catch (err) {
      const code = typeof err === 'object' && err && 'code' in err ? String(err.code) : '';
      if (code === 'auth/user-not-found') setNotice(RESET_NOTE);
      else setError(accountError(err));
    } finally {
      setBusy(false);
    }
  };

  const heading = mode === 'up' ? 'Create your account' : mode === 'reset' ? 'Reset password' : 'Sign in';

  return (
    <View style={[styles.screen, { paddingTop: insets.top + 28 }]}>
      <Text style={styles.brand}>My Rental Fleet</Text>
      <StoreButtons />
      <Text style={styles.heading}>{heading}</Text>
      {mode === 'reset' ? null : (
        <Text style={styles.offlineNote}>You must be logged into an account before using offline features. Sign in can only be completed with internet connection.</Text>
      )}
      <TextInput
        style={styles.input}
        value={email}
        onChangeText={setEmail}
        placeholder="Email"
        placeholderTextColor={theme.muted}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="email-address"
      />
      {mode === 'reset' ? null : (
        <TextInput
          style={styles.input}
          value={password}
          onChangeText={setPassword}
          placeholder="Password"
          placeholderTextColor={theme.muted}
          secureTextEntry
        />
      )}
      {mode === 'in' ? (
        <Pressable onPress={() => go('reset')} disabled={busy} style={styles.linkHit}>
          <Text style={styles.forgot}>Forgot password</Text>
        </Pressable>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}
      <Pressable style={styles.button} disabled={busy} onPress={() => void (mode === 'reset' ? forgot() : submit())}>
        {busy ? (
          <ActivityIndicator color={theme.ink} />
        ) : (
          <Text style={styles.buttonText}>{mode === 'up' ? 'Create account' : mode === 'reset' ? 'Send reset email' : 'Sign in'}</Text>
        )}
      </Pressable>
      {mode === 'reset' ? (
        <Pressable onPress={() => go('in')} style={styles.linkHit}>
          <Text style={styles.switch}>Back to sign in</Text>
        </Pressable>
      ) : (
        <Pressable onPress={() => go(mode === 'up' ? 'in' : 'up')} style={styles.linkHit}>
          <Text style={styles.switch}>{mode === 'up' ? 'I already have an account' : 'Create an account'}</Text>
        </Pressable>
      )}
      <Pressable
        onPress={() => {
          const account = email.trim();
          const body = account ? `Account: ${account}\n\n` : '';
          void Linking.openURL(`mailto:support@my-rental-fleet.com?subject=${encodeURIComponent('My Rental Fleet support')}&body=${encodeURIComponent(body)}`);
        }}
        style={styles.linkHit}
      >
        <Text style={styles.switch}>Support</Text>
      </Pressable>
      <Pressable onPress={() => void Linking.openURL('https://my-rental-fleet.web.app/privacy')} style={styles.linkHit}>
        <Text style={styles.switch}>Privacy</Text>
      </Pressable>
      <Pressable onPress={() => void Linking.openURL('https://my-rental-fleet.web.app/terms')} style={styles.linkHit}>
        <Text style={styles.switch}>Terms</Text>
      </Pressable>
      <Text style={styles.agree}>
        Creating an account or using the app means you agree to the{' '}
        <Text style={styles.agreeLink} onPress={() => void Linking.openURL('https://my-rental-fleet.web.app/privacy')}>Privacy policy</Text>
        {' '}and the{' '}
        <Text style={styles.agreeLink} onPress={() => void Linking.openURL('https://my-rental-fleet.web.app/terms')}>Terms</Text>.
      </Text>
    </View>
  );
}

export function VerifyEmailScreen({ onVerified }: { onVerified: () => void }) {
  const insets = useSafeAreaInsets();
  const email = signedInEmail();
  const [busy, setBusy] = useState<'check' | 'send' | ''>('');
  const [error, setError] = useState('');

  useEffect(() => {
    const key = `fleet-verify-sent:${email}`;
    if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(key) === '1') return;
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(key, '1');
    void sendVerificationEmail().catch((err) => {
      if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(key);
      setError(accountError(err));
    });
  }, [email]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onBack = () => {
      if (document.visibilityState !== 'visible') return;
      void emailIsVerified().then((ok) => {
        if (ok) onVerified();
      });
    };
    document.addEventListener('visibilitychange', onBack);
    return () => document.removeEventListener('visibilitychange', onBack);
  }, [onVerified]);

  const resend = async () => {
    setBusy('send');
    setError('');
    try {
      await sendVerificationEmail();
    } catch (err) {
      setError(accountError(err));
    } finally {
      setBusy('');
    }
  };

  const check = async () => {
    setBusy('check');
    setError('');
    try {
      const ok = await emailIsVerified();
      if (ok) onVerified();
      else setError('That email is not confirmed yet. Open the link in the message, then tap this again.');
    } catch (err) {
      setError(accountError(err));
    } finally {
      setBusy('');
    }
  };

  return (
    <View style={[styles.screen, { paddingTop: insets.top + 28 }]}>
      <Text style={styles.brand}>My Rental Fleet</Text>
      <Text style={styles.heading}>Confirm your email</Text>
      <Text style={styles.body}>{confirmationNote(email)}</Text>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Pressable style={styles.button} disabled={busy !== ''} onPress={() => void check()}>
        {busy === 'check' ? <ActivityIndicator color={theme.ink} /> : <Text style={styles.buttonText}>I tapped the link</Text>}
      </Pressable>
      <Pressable style={styles.ghost} disabled={busy !== ''} onPress={() => void resend()}>
        {busy === 'send' ? <ActivityIndicator color={theme.text} /> : <Text style={styles.ghostText}>Send the email again</Text>}
      </Pressable>
      <Pressable onPress={() => void signOutAccount()} style={styles.linkHit}>
        <Text style={styles.switch}>Use a different email</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: theme.bg, padding: 20 },
  brand: { color: theme.text, fontSize: 17, fontWeight: '700' },
  storeRow: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 10, marginTop: 16 },
  storeBadge: { width: 156, height: 60 },
  comingSoon: { width: 156, height: 60, borderRadius: 12, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.card, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8 },
  comingSoonText: { color: theme.text, fontWeight: '800', fontSize: 13, lineHeight: 16, textAlign: 'center' },
  heading: { color: theme.text, fontSize: 32, fontWeight: '800', marginTop: 18, marginBottom: 18 },
  offlineNote: { color: theme.text, fontSize: 16, lineHeight: 22, fontWeight: '900', marginTop: -6, marginBottom: 16 },
  body: { color: theme.text, fontSize: 16, lineHeight: 22, marginBottom: 16 },
  input: { backgroundColor: theme.card, borderRadius: 14, borderWidth: 1, borderColor: theme.line, paddingHorizontal: 14, paddingVertical: 14, fontSize: 16, color: theme.text, marginBottom: 10 },
  forgot: { color: theme.accent, fontWeight: '800', fontSize: 16 },
  button: { backgroundColor: theme.action, borderRadius: 16, minHeight: 54, alignItems: 'center', justifyContent: 'center', marginTop: 6 },
  buttonText: { color: theme.ink, fontWeight: '800', fontSize: 17 },
  ghost: { borderRadius: 16, minHeight: 54, alignItems: 'center', justifyContent: 'center', marginTop: 10, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.card },
  ghostText: { color: theme.text, fontWeight: '800', fontSize: 17 },
  switch: { color: theme.accent, fontWeight: '800', fontSize: 16 },
  linkHit: { alignSelf: 'flex-start', marginTop: 12, paddingVertical: 6 },
  agree: { color: theme.muted, fontSize: 13, lineHeight: 18, marginTop: 16, textAlign: 'center' },
  agreeLink: { color: theme.accent, fontWeight: '700' },
  error: { color: theme.danger, marginBottom: 8, lineHeight: 20 },
  notice: { color: theme.text, marginBottom: 8, lineHeight: 22 },
});
