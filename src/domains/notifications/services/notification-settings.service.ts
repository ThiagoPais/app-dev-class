import { doc, onSnapshot, updateDoc, type Unsubscribe } from 'firebase/firestore';

import { db } from '@/services/firebase';

import type { NotificationSettings } from '../models';

/** Live notification settings of a user; a missing field or key means on. */
export function subscribeToNotificationSettings(
  userId: string,
  cb: (settings: NotificationSettings) => void
): Unsubscribe {
  return onSnapshot(doc(db, 'users', userId), (snap) => {
    const stored = snap.data()?.notification_settings ?? {};
    cb({ chat: stored.chat !== false, forum: stored.forum !== false });
  });
}

/** Writes only the changed key, so the other setting is kept. */
export async function setNotificationSetting(
  userId: string,
  key: keyof NotificationSettings,
  enabled: boolean
): Promise<void> {
  await updateDoc(doc(db, 'users', userId), { [`notification_settings.${key}`]: enabled });
}
