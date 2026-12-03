import { useEffect, useState } from 'react';

import { useAuth } from '@/domains/auth';

import type { TopicFollow } from '../models/forumTypes';
import { getForumTopic, subscribeToFollowedTopics } from '../services/forum.service';

const lastActivity = (follow: TopicFollow) => (follow.lastReplyAt ?? follow.followedAt).getTime();

/** Topics the signed-in user follows, without deleted ones, most recent reply first. */
export function useFollowedTopics() {
  const { user } = useAuth();
  const userId = user?.id;
  const [follows, setFollows] = useState<TopicFollow[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    if (!userId) return;
    let latest = 0;
    const unsubscribe = subscribeToFollowedTopics(userId, async (next) => {
      const version = ++latest;
      const topics = await Promise.all(
        next.map((follow) => getForumTopic(follow.topicId).catch(() => null))
      );
      if (version !== latest) return;
      setFollows(
        next.filter((_, index) => topics[index] && !topics[index].isDeleted).sort((a, b) => lastActivity(b) - lastActivity(a))
      );
      setIsLoading(false);
    });
    return () => {
      latest = -1;
      unsubscribe();
    };
  }, [userId]);

  return { follows, isLoading };
}
