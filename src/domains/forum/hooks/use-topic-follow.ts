import { useCallback, useEffect, useState } from 'react';

import { useAuth } from '@/domains/auth';

import { followTopic, subscribeToTopicFollow, unfollowTopic } from '../services/forum.service';

/** Whether the signed-in user follows the topic, and a toggle. */
export function useTopicFollow(topicId: string, topicTitle: string) {
  const { user } = useAuth();
  const userId = user?.id;
  const [isFollowing, setIsFollowing] = useState(false);

  useEffect(() => {
    if (!userId) return;
    return subscribeToTopicFollow(topicId, userId, (follow) => setIsFollowing(Boolean(follow)));
  }, [topicId, userId]);

  const toggleFollow = useCallback(async () => {
    if (!userId) return;
    if (isFollowing) await unfollowTopic(topicId, userId);
    else await followTopic(topicId, userId, topicTitle);
  }, [isFollowing, topicId, topicTitle, userId]);

  return { isFollowing, toggleFollow };
}
