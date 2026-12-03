import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { BrandColors } from '@/shared/constants/colors';

import { FollowButton } from '../components/follow-button';
import { ForumHeader } from '../components/forum-header';
import { useFollowedTopics } from '../hooks/use-followed-topics';
import { formatRelativeTime } from '../utils/format';

/** The topics the user follows; each row opens the topic or unfollows it. */
export function FollowedTopicsScreen() {
  const { follows, isLoading } = useFollowedTopics();

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.screen}>
      <ForumHeader title="Tópicos seguidos" />
      {isLoading ? (
        <View style={styles.centered}>
          <ActivityIndicator color={BrandColors.primary} />
        </View>
      ) : (
        <FlatList
          contentContainerStyle={styles.list}
          data={follows}
          keyExtractor={(follow) => follow.topicId}
          ListEmptyComponent={
            <View style={styles.centered}>
              <Ionicons color={BrandColors.textMuted} name="notifications-off-outline" size={36} />
              <Text style={styles.emptyText}>Você ainda não segue nenhum tópico.</Text>
            </View>
          }
          renderItem={({ item }) => (
            <View style={styles.row}>
              <Pressable
                accessibilityRole="button"
                onPress={() => router.push({ pathname: '/forum/[topicId]', params: { topicId: item.topicId } })}
                style={({ pressed }) => [styles.rowMain, pressed && styles.pressed]}>
                <Text numberOfLines={2} style={styles.title}>{item.topicTitle}</Text>
                {item.lastReplyAt ? (
                  <Text style={styles.meta}>Última resposta {formatRelativeTime(item.lastReplyAt)}</Text>
                ) : null}
              </Pressable>
              <FollowButton topicId={item.topicId} topicTitle={item.topicTitle} />
            </View>
          )}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    width: '100%',
    maxWidth: 430,
    alignSelf: 'center',
    backgroundColor: BrandColors.background,
  },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 32 },
  emptyText: { fontSize: 14, color: BrandColors.textSecondary, textAlign: 'center' },
  list: { flexGrow: 1 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: BrandColors.divider,
  },
  rowMain: { flex: 1, gap: 4 },
  pressed: { opacity: 0.75 },
  title: { fontSize: 15, fontWeight: '600', color: BrandColors.textPrimary },
  meta: { fontSize: 12, color: BrandColors.textSecondary },
});
