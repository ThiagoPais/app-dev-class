import { Ionicons } from '@expo/vector-icons';
import { Pressable, StyleSheet, Text } from 'react-native';

import { BrandColors } from '@/shared/constants/colors';
import { showAlert } from '@/shared/utils/dialogs';

import { useTopicFollow } from '../hooks/use-topic-follow';

/** Follows or unfollows a topic; followers get a push for every new reply. */
export function FollowButton({ topicId, topicTitle }: { topicId: string; topicTitle: string }) {
  const { isFollowing, toggleFollow } = useTopicFollow(topicId, topicTitle);

  const handlePress = () => {
    toggleFollow().catch((error) => {
      console.warn('[forum] Failed to change follow:', error);
      showAlert('Ops!', 'Não foi possível atualizar. Tente novamente.');
    });
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: isFollowing }}
      hitSlop={6}
      onPress={handlePress}
      style={({ pressed }) => [styles.button, isFollowing && styles.following, pressed && styles.pressed]}>
      <Ionicons
        color={isFollowing ? BrandColors.white : BrandColors.primary}
        name={isFollowing ? 'notifications' : 'notifications-outline'}
        size={14}
      />
      <Text style={[styles.label, isFollowing && styles.labelFollowing]}>
        {isFollowing ? 'Seguindo' : 'Seguir'}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: BrandColors.primary,
  },
  following: { backgroundColor: BrandColors.primary },
  pressed: { opacity: 0.75 },
  label: { fontSize: 13, fontWeight: '600', color: BrandColors.primary },
  labelFollowing: { color: BrandColors.white },
});
