import * as Notifications from 'expo-notifications';
import { router } from 'expo-router';
import { useEffect } from 'react';

import { getActiveScreen } from '@/shared/utils/active-screen';

/** True when the push is about the chat or topic already on screen. */
function isForActiveScreen(data: Record<string, unknown> | undefined): boolean {
  const screen = getActiveScreen();
  if (!screen || !data) return false;
  if (screen.type === 'chat') return data.type === 'chat' && data.chatId === screen.chatId;
  return data.type === 'forum' && data.topicId === screen.topicId;
}

Notifications.setNotificationHandler({
  handleNotification: async (notification) => {
    const show = !isForActiveScreen(notification.request.content.data);
    return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
  },
});

function openNotification(data: Record<string, unknown> | undefined): void {
  if (!data) return;
  if (data.type === 'forum' && typeof data.topicId === 'string') {
    router.push({ pathname: '/forum/[topicId]', params: { topicId: data.topicId } });
    return;
  }
  if (data.type === 'chat' && data.chatType === 'group') {
    router.push('/chat');
    return;
  }
  // Direct chats; older pushes only carry the author's userId.
  if (typeof data.userId === 'string') {
    const params: { userId: string; name?: string; avatarUrl?: string } = { userId: data.userId };
    if (typeof data.name === 'string') params.name = data.name;
    if (typeof data.avatarUrl === 'string') params.avatarUrl = data.avatarUrl;
    router.push({ pathname: '/chat/[userId]', params });
  }
}

/** Opens the conversation or topic of a tapped notification and hides pushes for the screen already open. */
export function useNotificationRouting(): void {
  const response = Notifications.useLastNotificationResponse();

  useEffect(() => {
    if (!response) return;
    openNotification(response.notification.request.content.data);
    // Cleared so a remount does not open it again.
    Notifications.clearLastNotificationResponseAsync().catch(() => {});
  }, [response]);
}
