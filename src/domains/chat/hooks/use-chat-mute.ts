import { useCallback, useEffect, useState } from 'react';

import { useAuth } from '@/domains/auth';

import { setChatMuted, subscribeToMutedChats } from '../services/chat.service';

/** Whether the signed-in user muted push notifications for this chat, and a toggle. */
export function useChatMute(chatId: string | null) {
  const { user } = useAuth();
  const userId = user?.id;
  const [mutedChatIds, setMutedChatIds] = useState<string[]>([]);

  useEffect(() => {
    if (!userId) return;
    return subscribeToMutedChats(userId, setMutedChatIds);
  }, [userId]);

  const isMuted = Boolean(chatId && mutedChatIds.includes(chatId));

  const toggleMute = useCallback(async () => {
    if (!userId || !chatId) return;
    await setChatMuted(userId, chatId, !isMuted);
  }, [chatId, isMuted, userId]);

  return { isMuted, toggleMute };
}
