import { Stack } from 'expo-router';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AnimatedSplashOverlay } from '@/components/animated-icon';
import { AuthGuard } from '@/domains/auth/components';
import { PermissionBlockedBanner, useNotificationRouting, usePushRegistration } from '@/domains/notifications';

export default function LoggedLayout() {
  const { permissionState } = usePushRegistration();
  useNotificationRouting();
  const { top } = useSafeAreaInsets();

  return (
    <AuthGuard>
      <AnimatedSplashOverlay />
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="(tabs)" />
      </Stack>
      <View style={[styles.banner, { top: top + 8 }]} pointerEvents="box-none">
        <PermissionBlockedBanner state={permissionState} />
      </View>
    </AuthGuard>
  );
}

const styles = StyleSheet.create({
  banner: { position: 'absolute', left: 0, right: 0 },
});
