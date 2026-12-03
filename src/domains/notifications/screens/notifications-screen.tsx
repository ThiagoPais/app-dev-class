import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { BrandColors } from '@/shared/constants/colors';

import { useInbox, type InboxItem } from '../hooks/use-inbox';

type Filter = 'all' | InboxItem['kind'];

const FILTERS: { key: Filter; label: string }[] = [
  { key: 'all', label: 'Todas' },
  { key: 'chat', label: 'Conversas' },
  { key: 'forum', label: 'Fórum' },
];

function goBack() {
  if (router.canGoBack()) router.back();
  else router.replace('/(logged)/(tabs)/profile');
}

function formatTime(date: Date): string {
  return date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function openItem(item: InboxItem) {
  if (item.kind === 'forum') {
    router.push({ pathname: '/forum/[topicId]', params: { topicId: item.follow.topicId } });
    return;
  }
  const { contact } = item.chat;
  if (!contact) {
    router.push('/chat');
    return;
  }
  router.push({
    pathname: '/chat/[userId]',
    params: { userId: contact.id, name: contact.fullName, avatarUrl: contact.avatarUrl ?? undefined },
  });
}

function InboxRow({ item, onPress }: { item: InboxItem; onPress: (item: InboxItem) => void }) {
  const isChat = item.kind === 'chat';
  const title = isChat ? 'Nova mensagem' : `Novas respostas em ${item.follow.topicTitle}`;
  const count = isChat ? item.chat.unreadCount : item.follow.unreadReplies;

  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onPress(item)}
      style={({ pressed }) => [styles.row, styles.rowUnread, pressed && styles.pressed]}>
      <View style={[styles.iconWrap, isChat ? styles.iconChat : styles.iconForum]}>
        <Ionicons color={BrandColors.white} name={isChat ? 'chatbubble-ellipses' : 'chatbox-ellipses'} size={18} />
      </View>
      <View style={styles.rowBody}>
        <View style={styles.rowTop}>
          <Text numberOfLines={1} style={styles.rowTitle}>
            {title}
          </Text>
          <Text style={styles.rowTime}>{formatTime(item.lastActivityAt)}</Text>
        </View>
        {isChat ? (
          <>
            <Text numberOfLines={1} style={styles.rowActor}>
              {item.chat.title}
              <Text style={styles.rowContext}> · {count}</Text>
            </Text>
            <Text numberOfLines={2} style={styles.rowMessage}>
              {item.chat.preview}
            </Text>
          </>
        ) : (
          <Text numberOfLines={2} style={styles.rowMessage}>
            {count} nova(s) resposta(s)
          </Text>
        )}
      </View>
      <View style={styles.unreadDot} />
    </Pressable>
  );
}

/** Unread conversations and followed topics with new replies; opening one marks it read or seen. */
export function NotificationsScreen() {
  const { items, unreadCount, markAsRead, markAllAsRead } = useInbox();
  const [filter, setFilter] = useState<Filter>('all');

  const visible = useMemo(
    () => (filter === 'all' ? items : items.filter((item) => item.kind === filter)),
    [filter, items]
  );

  const handlePress = useCallback(
    (item: InboxItem) => {
      markAsRead(item).catch((error) => console.warn('[inbox] Failed to mark as read:', error));
      openItem(item);
    },
    [markAsRead]
  );

  const markAllRead = useCallback(() => {
    markAllAsRead().catch((error) => console.warn('[inbox] Failed to mark all as read:', error));
  }, [markAllAsRead]);

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={styles.screen}>
      <View style={styles.header}>
        <Pressable
          accessibilityLabel="Voltar"
          accessibilityRole="button"
          hitSlop={8}
          onPress={goBack}
          style={({ pressed }) => [styles.backButton, pressed && styles.pressed]}>
          <Ionicons color={BrandColors.white} name="arrow-back" size={20} />
        </Pressable>
        <Text style={styles.headerTitle}>Notificações</Text>
        {unreadCount > 0 ? (
          <Pressable accessibilityRole="button" hitSlop={8} onPress={markAllRead}>
            <Text style={styles.markAll}>Marcar todas como lidas</Text>
          </Pressable>
        ) : null}
      </View>

      <View style={styles.filters}>
        {FILTERS.map((f) => {
          const active = filter === f.key;
          return (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              key={f.key}
              onPress={() => setFilter(f.key)}
              style={[styles.chip, active && styles.chipActive]}>
              <Text style={[styles.chipText, active && styles.chipTextActive]}>{f.label}</Text>
            </Pressable>
          );
        })}
      </View>

      <FlatList
        contentContainerStyle={styles.list}
        data={visible}
        keyExtractor={(item) => item.id}
        ItemSeparatorComponent={() => <View style={styles.separator} />}
        ListEmptyComponent={
          <View style={styles.empty}>
            <Ionicons color={BrandColors.textMuted} name="notifications-off-outline" size={36} />
            <Text style={styles.emptyText}>Nenhuma notificação por aqui.</Text>
          </View>
        }
        renderItem={({ item }) => <InboxRow item={item} onPress={handlePress} />}
        showsVerticalScrollIndicator={false}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    width: '100%',
    maxWidth: 430,
    alignSelf: 'center',
    backgroundColor: '#FEF9FA',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: BrandColors.divider,
    backgroundColor: BrandColors.white,
  },
  backButton: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 17,
    backgroundColor: '#78951A',
  },
  headerTitle: {
    flex: 1,
    color: BrandColors.textPrimary,
    fontSize: 18,
    fontWeight: '700',
  },
  markAll: {
    color: BrandColors.primary,
    fontSize: 11,
    fontWeight: '600',
  },
  pressed: {
    opacity: 0.75,
  },
  filters: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderWidth: 1,
    borderColor: BrandColors.inputBorder,
    borderRadius: 16,
    backgroundColor: BrandColors.white,
  },
  chipActive: {
    borderColor: BrandColors.primary,
    backgroundColor: BrandColors.primary,
  },
  chipText: {
    color: BrandColors.textSecondary,
    fontSize: 12,
    fontWeight: '500',
  },
  chipTextActive: {
    color: BrandColors.white,
  },
  list: {
    paddingHorizontal: 16,
    paddingBottom: 40,
  },
  separator: {
    height: 10,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    padding: 13,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#EEEEEE',
    borderRadius: 12,
    backgroundColor: BrandColors.white,
    shadowColor: '#6A3448',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.07,
    shadowRadius: 10,
    elevation: 2,
  },
  rowUnread: {
    borderColor: '#F3C6D6',
    backgroundColor: '#FFF4F8',
  },
  iconWrap: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 19,
  },
  iconChat: {
    backgroundColor: BrandColors.secondary,
  },
  iconForum: {
    backgroundColor: BrandColors.primary,
  },
  rowBody: {
    flex: 1,
    gap: 2,
  },
  rowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  rowTitle: {
    flex: 1,
    color: BrandColors.textPrimary,
    fontSize: 13,
    fontWeight: '700',
  },
  rowTime: {
    color: BrandColors.textMuted,
    fontSize: 10,
  },
  rowActor: {
    color: '#444444',
    fontSize: 12,
    fontWeight: '600',
  },
  rowContext: {
    color: BrandColors.textSecondary,
    fontWeight: '400',
  },
  rowMessage: {
    color: BrandColors.textSecondary,
    fontSize: 12,
    lineHeight: 16,
  },
  unreadDot: {
    width: 8,
    height: 8,
    marginTop: 4,
    borderRadius: 4,
    backgroundColor: BrandColors.secondary,
  },
  empty: {
    alignItems: 'center',
    gap: 8,
    paddingTop: 60,
  },
  emptyText: {
    color: BrandColors.textSecondary,
    fontSize: 13,
  },
});
