import { useCallback, useEffect, useState } from 'react';

import { useAuth } from '@/domains/auth';

import type { NotificationSettings, PermissionState } from '../models';
import { setNotificationSetting, subscribeToNotificationSettings } from '../services/notification-settings.service';
import { getPermissionState } from '../services/push-registration.service';

/** The user's chat and forum toggles plus the Android permission state. */
export function useNotificationSettings() {
  const { user } = useAuth();
  const userId = user?.id;
  const [settings, setSettings] = useState<NotificationSettings>({ chat: true, forum: true });
  const [permissionState, setPermissionState] = useState<PermissionState | null>(null);

  useEffect(() => {
    if (!userId) return;
    return subscribeToNotificationSettings(userId, setSettings);
  }, [userId]);

  useEffect(() => {
    getPermissionState()
      .then(setPermissionState)
      .catch((error) => console.warn('[push] permission check failed', error));
  }, []);

  const setSetting = useCallback(
    (key: keyof NotificationSettings, enabled: boolean) => {
      if (!userId) return;
      setSettings((current) => ({ ...current, [key]: enabled }));
      setNotificationSetting(userId, key, enabled).catch((error) => {
        console.warn('[push] settings write failed', error);
        setSettings((current) => ({ ...current, [key]: !enabled }));
      });
    },
    [userId]
  );

  return { settings, permissionState, setSetting };
}
