import { StyleSheet, Text, View } from 'react-native';
import { theme } from '../theme';

export default function EmailConfirmed() {
  return (
    <View style={styles.screen}>
      <Text style={styles.title}>Email confirmed</Text>
      <Text style={styles.body}>
        Go back to the My Rental Fleet app and tap I tapped the link to finish signing in.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: theme.bg, padding: 28, justifyContent: 'center' },
  title: { color: theme.text, fontSize: 28, fontWeight: '800' },
  body: { color: theme.text, fontSize: 18, lineHeight: 26, marginTop: 16 },
});
