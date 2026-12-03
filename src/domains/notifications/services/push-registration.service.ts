import Constants from 'expo-constants';
import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import { arrayRemove, arrayUnion, doc, updateDoc } from 'firebase/firestore';
import { Platform } from 'react-native';

import { db } from '@/services/firebase';

import type { PermissionState } from '../models';

/** Remote push only works on physical Android/iOS devices with a dev or production build. */
export function canUsePush(): boolean {
  return Platform.OS !== 'web' && Device.isDevice;
}

/** Creates the chat and forum channels; Android 13+ only shows the permission prompt after one exists. */
export async function ensureChannels(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync('chat', {
    name: 'Conversas',
    importance: Notifications.AndroidImportance.HIGH,
  });
  await Notifications.setNotificationChannelAsync('forum', {
    name: 'Fórum',
    importance: Notifications.AndroidImportance.HIGH,
  });
  await Notifications.deleteNotificationChannelAsync('default');
}

function toPermissionState(permissions: Notifications.NotificationPermissionsStatus): PermissionState {
  if (permissions.status === 'granted') return 'granted';
  if (!permissions.canAskAgain) return 'blocked';
  return permissions.status === 'undetermined' ? 'undetermined' : 'denied-can-ask';
}

export async function getPermissionState(): Promise<PermissionState> {
  return toPermissionState(await Notifications.getPermissionsAsync());
}

export async function requestPermission(): Promise<PermissionState> {
  return toPermissionState(await Notifications.requestPermissionsAsync());
}

async function getDeviceToken(): Promise<string> {
  const projectId = Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
  const { data } = await Notifications.getExpoPushTokenAsync({ projectId });
  return data;
}

/** Adds this device's push token to the user's profile. Call only once permission is granted. */
export async function registerDevice(userId: string): Promise<void> {
  const token = await getDeviceToken();
  await updateDoc(doc(db, 'users', userId), { expo_push_tokens: arrayUnion(token) });
}

/** Removes only this device's push token from the user's profile. */
export async function unregisterDevice(userId: string): Promise<void> {
  if (!canUsePush()) return;
  const token = await getDeviceToken();
  await updateDoc(doc(db, 'users', userId), { expo_push_tokens: arrayRemove(token) });
}
