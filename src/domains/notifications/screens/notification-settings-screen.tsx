import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { Linking, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { BrandColors } from '@/shared/constants/colors';

import { useNotificationSettings } from '../hooks/use-notification-settings';
import type { NotificationSettings } from '../models';

const TOGGLES: { key: keyof NotificationSettings; label: string }[] = [
  { key: 'chat', label: 'Conversas' },
  { key: 'forum', label: 'Fórum' },
];

function goBack() {
  if (router.canGoBack()) router.back();
  else router.replace('/(logged)/(tabs)/profile');
}

/** Chat and forum push toggles, with a link to Android settings when notifications are blocked. */
export function NotificationSettingsScreen() {
  const { settings, permissionState, setSetting } = useNotificationSettings();

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.screen}>
      <View style={styles.header}>
        <Pressable
          accessibilityLabel="Voltar"
          accessibilityRole="button"
          hitSlop={8}
          onPress={goBack}
          style={({ pressed }) => [styles.backButton, pressed && styles.pressed]}>
          <Ionicons color={BrandColors.white} name="arrow-back" size={20} />
        </Pressable>
        <Text style={styles.headerTitle}>Configurar notificações</Text>
      </View>

      {permissionState === 'blocked' ? (
        <View style={styles.blocked}>
          <Text style={styles.blockedText}>As notificações estão bloqueadas no Android.</Text>
          <Pressable accessibilityRole="button" hitSlop={8} onPress={() => Linking.openSettings()}>
            <Text style={styles.blockedAction}>Abrir configurações</Text>
          </Pressable>
        </View>
      ) : null}

      {TOGGLES.map(({ key, label }) => (
        <View key={key} style={styles.row}>
          <Text style={styles.rowLabel}>{label}</Text>
          <Switch
            onValueChange={(enabled) => setSetting(key, enabled)}
            thumbColor={BrandColors.white}
            trackColor={{ false: BrandColors.inputBorder, true: BrandColors.primary }}
            value={settings[key]}
          />
        </View>
      ))}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    width: '100%',
    maxWidth: 430,
    alignSelf: 'center',
    backgroundColor: BrandColors.background,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: BrandColors.divider,
  },
  backButton: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 17,
    backgroundColor: '#78951A',
  },
  headerTitle: {
    flex: 1,
    color: BrandColors.textPrimary,
    fontSize: 18,
    fontWeight: '700',
  },
  pressed: {
    opacity: 0.75,
  },
  blocked: {
    gap: 8,
    margin: 16,
    padding: 16,
    borderRadius: 12,
    backgroundColor: BrandColors.inputBackground,
    borderWidth: 1,
    borderColor: BrandColors.inputBorder,
  },
  blockedText: { fontSize: 14, color: BrandColors.textPrimary },
  blockedAction: { fontSize: 14, fontWeight: '600', color: BrandColors.primary },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: BrandColors.divider,
  },
  rowLabel: { fontSize: 16, color: BrandColors.textPrimary },
});
