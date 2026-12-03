import { useEffect, useState } from 'react';

import { useAuth } from '@/domains/auth';

import {
  canUsePush,
  ensureChannels,
  getPermissionState,
  registerDevice,
  requestPermission,
} from '../services/push-registration.service';
import type { PermissionState } from '../models';

async function registerPushToken(uid: string): Promise<PermissionState | null> {
  if (!canUsePush()) return null;
  await ensureChannels();

  let state = await getPermissionState();
  if (state === 'undetermined' || state === 'denied-can-ask') state = await requestPermission();
  if (state === 'granted') await registerDevice(uid);
  return state;
}

/** Asks for permission and registers this device for push at login and app start; returns the permission state for the blocked banner. */
export function usePushRegistration(): { permissionState: PermissionState | null } {
  const { user } = useAuth();
  const uid = user?.id;
  const [permissionState, setPermissionState] = useState<PermissionState | null>(null);

  useEffect(() => {
    if (!uid) return;
    registerPushToken(uid)
      .then(setPermissionState)
      .catch((error) => console.warn('[push] register failed', error));
  }, [uid]);

  return { permissionState };
}
