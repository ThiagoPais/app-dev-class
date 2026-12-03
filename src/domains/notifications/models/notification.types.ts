export type NotificationData =
  | { type: 'chat'; chatId: string; chatType: 'direct' | 'group'; userId: string; name: string; avatarUrl: string | null }
  | { type: 'forum'; topicId: string; messageId: string };

export interface NotificationSettings {
  chat: boolean;
  forum: boolean;
}

export type PermissionState = 'granted' | 'undetermined' | 'denied-can-ask' | 'blocked';
