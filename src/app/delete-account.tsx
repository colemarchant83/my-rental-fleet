import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';
import { router } from 'expo-router';
import { theme } from '../theme';

function Step({ n, children }: { n: string; children: string }) {
  return <Text style={styles.step}>{`${n}.  ${children}`}</Text>;
}

export default function DeleteAccountPage() {
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.title}>Delete your My Rental Fleet account</Text>
      <Text style={styles.updated}>Diamond CM LLC</Text>
      <Text style={styles.body}>
        This page explains how to delete a My Rental Fleet account and what is deleted or kept. My Rental Fleet is operated by Diamond CM LLC.
      </Text>

      <Text style={styles.heading}>Steps to delete the account</Text>
      <Step n="1" children="Open the My Rental Fleet app, or open https://my-rental-fleet.com, and sign in with the account email and password." />
      <Step n="2" children="Tap My Rental Fleet at the top of the screen." />
      <Step n="3" children="Tap Delete account." />
      <Step n="4" children="Read the warning and tap Continue." />
      <Step n="5" children="Tap Confirm delete." />
      <Text style={styles.body}>
        The phone or computer must be online. If the app says to sign in again, sign out, sign in, and tap Delete account once more. That removes the login after the records are erased.
      </Text>
      <Text style={styles.body}>
        You can also email support@my-rental-fleet.com from the account email and ask Diamond CM LLC to delete the account. We may ask you to confirm that you control that email before we delete it.
      </Text>

      <Text style={styles.heading}>What is deleted</Text>
      <Text style={styles.body}>
        A completed deletion removes the account login, the machines on the account, and the rental cards, photos, videos, maintenance records, and receipt photos stored with that account.
      </Text>
      <Text style={styles.body}>
        Deletion happens when you confirm it and the device is online. We do not keep the account for an extra period after the deletion finishes, except for the items listed below.
      </Text>

      <Text style={styles.heading}>What is kept</Text>
      <Text style={styles.body}>
        Deleting the account does not cancel a subscription and does not refund it. Cancel the subscription in Google Play or the App Store.
      </Text>
      <Text style={styles.body}>
        A copy you already saved to your own phone or computer stays on that device. A share link that was already created can stay available to anyone who has the link. Short-lived backups, and information we must keep for security, fraud prevention, tax, accounting, or a legal claim, can remain for as long as that purpose requires.
      </Text>
      <Text style={styles.body}>
        The same email can be used later. It will be a new empty account. Files that were still only on the device, and had not uploaded, are not in our systems.
      </Text>

      <Text style={styles.heading}>Delete one machine without closing the account</Text>
      <Text style={styles.body}>
        You can delete one machine inside the app without deleting the account. Open Add or delete a vehicle, choose Delete vehicle, tap that machine, and confirm both warnings. That removes the machine and the rental cards, photos, videos, and maintenance records stored with it.
      </Text>

      <Text style={styles.heading}>Contact</Text>
      <Text style={styles.body}>Diamond CM LLC</Text>
      <Text style={styles.body}>85 W Combs Rd, Ste 101, PMB 251</Text>
      <Text style={styles.body}>San Tan Valley, AZ 85140</Text>
      <Text style={styles.body}>support@my-rental-fleet.com</Text>
      <Pressable onPress={() => router.push('/privacy')}>
        <Text style={styles.link}>Privacy policy</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: theme.bg },
  content: { padding: 22, paddingBottom: 48, maxWidth: 640, alignSelf: 'center', width: '100%' },
  title: { color: theme.text, fontSize: 32, fontWeight: '800' },
  updated: { color: theme.muted, marginTop: 6, marginBottom: 16 },
  heading: { color: theme.text, fontSize: 20, fontWeight: '800', marginTop: 22, marginBottom: 8 },
  body: { color: theme.text, fontSize: 16, lineHeight: 24, marginTop: 8 },
  step: { color: theme.text, fontSize: 16, lineHeight: 24, marginTop: 8 },
  link: { color: theme.accent, fontSize: 16, fontWeight: '800', marginTop: 16 },
});
