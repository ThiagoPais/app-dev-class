import { Ionicons } from '@expo/vector-icons';
import { useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import { BrandColors } from '@/shared/constants/colors';

import type { PermissionState } from '../models';

interface PermissionBlockedBannerProps {
  state: PermissionState | null;
}

/** Tells the user that Android blocks notifications and links to the app settings; closing hides it until the next app start. */
export function PermissionBlockedBanner({ state }: PermissionBlockedBannerProps) {
  const [closed, setClosed] = useState(false);
  if (state !== 'blocked' || closed) return null;

  return (
    <View style={styles.banner}>
      <Text style={styles.text}>As notificações estão bloqueadas no Android.</Text>
      <Pressable onPress={() => Linking.openSettings()} hitSlop={8}>
        <Text style={styles.action}>Abrir configurações</Text>
      </Pressable>
      <Pressable onPress={() => setClosed(true)} accessibilityLabel="Fechar" hitSlop={8}>
        <Ionicons name="close" size={20} color={BrandColors.textSecondary} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginHorizontal: 16,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 12,
    backgroundColor: BrandColors.inputBackground,
    borderWidth: 1,
    borderColor: BrandColors.inputBorder,
  },
  text: { flex: 1, fontSize: 14, color: BrandColors.textPrimary },
  action: { fontSize: 14, fontWeight: '600', color: BrandColors.primary },
});
