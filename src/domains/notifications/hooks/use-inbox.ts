import { useCallback, useEffect, useMemo, useState } from 'react';

import { useAuth } from '@/domains/auth';
import { markChatAsRead, useUserChats, type ChatSummary } from '@/domains/chat';
import { getForumTopic, markTopicSeen, subscribeToUnreadFollowedTopics, type TopicFollow } from '@/domains/forum';

export type InboxItem =
  | { kind: 'chat'; id: string; chat: ChatSummary; lastActivityAt: Date }
  | { kind: 'forum'; id: string; follow: TopicFollow; lastActivityAt: Date };

/** Unread chats and followed topics with new replies, newest activity first (computed, not stored). */
export function useInbox() {
  const { user } = useAuth();
  const userId = user?.id;
  const chats = useUserChats();
  const [follows, setFollows] = useState<TopicFollow[]>([]);
  const [followsLoading, setFollowsLoading] = useState(true);

  useEffect(() => {
    if (!userId) return;
    let latest = 0;
    const unsubscribe = subscribeToUnreadFollowedTopics(userId, async (next) => {
      const version = ++latest;
      const topics = await Promise.all(next.map((follow) => getForumTopic(follow.topicId).catch(() => null)));
      if (version !== latest) return;
      // Deleted or missing topics leave the inbox (E6).
      setFollows(next.filter((_, index) => topics[index] && !topics[index].isDeleted));
      setFollowsLoading(false);
    });
    return () => {
      latest = -1;
      unsubscribe();
    };
  }, [userId]);

  const items = useMemo<InboxItem[]>(() => {
    const chatItems: InboxItem[] = chats.items
      .filter((chat) => chat.unreadCount > 0)
      .map((chat) => ({ kind: 'chat', id: `chat:${chat.id}`, chat, lastActivityAt: chat.lastMessageAt }));
    const forumItems: InboxItem[] = follows.map((follow) => ({
      kind: 'forum',
      id: `forum:${follow.topicId}`,
      follow,
      lastActivityAt: follow.lastReplyAt ?? follow.followedAt,
    }));
    return [...chatItems, ...forumItems].sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime());
  }, [chats.items, follows]);

  const markAsRead = useCallback(
    async (item: InboxItem) => {
      if (!userId) return;
      if (item.kind === 'chat') await markChatAsRead(item.chat.id, userId);
      else await markTopicSeen(item.follow.topicId, userId);
    },
    [userId]
  );

  const markAllAsRead = useCallback(async () => {
    await Promise.all(items.map(markAsRead));
  }, [items, markAsRead]);

  return {
    items,
    unreadCount: items.length,
    isLoading: chats.isLoading || (Boolean(userId) && followsLoading),
    markAsRead,
    markAllAsRead,
  };
}
