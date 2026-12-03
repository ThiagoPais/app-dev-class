const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore, Timestamp } = require('firebase-admin/firestore');
const { defineString } = require('firebase-functions/params');
const { onDocumentCreated, onDocumentUpdated } = require('firebase-functions/v2/firestore');
const { HttpsError, onCall } = require('firebase-functions/v2/https');

initializeApp();
const databaseId = defineString('FIRESTORE_DATABASE_ID', { default: 'app-db' });
const apiKey = defineString('AUTH_WEB_API_KEY');
const db = () => getFirestore(databaseId.value());

function requireUser(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Entre na sua conta.');
  return request.auth.uid;
}

function documentId(value) {
  if (typeof value !== 'string' || !value || value.includes('/') || value.length > 1500) {
    throw new HttpsError('invalid-argument', 'Identificador inválido.');
  }
  return value;
}

function requireTopic(snapshot) {
  if (!snapshot.exists || snapshot.data().is_deleted) {
    throw new HttpsError('not-found', 'Este tópico foi removido.');
  }
  return snapshot.data();
}

exports.signInWithCpf = onCall(async (request) => {
  const { cpf, password } = request.data ?? {};
  const invalid = () => new HttpsError('unauthenticated', 'CPF ou senha incorretos.');
  if (typeof cpf !== 'string' || !/^\d{11}$/.test(cpf) || typeof password !== 'string' || !password) {
    throw invalid();
  }

  const registry = await db().doc(`cpf_registry/${cpf}`).get();
  if (!registry.exists) throw invalid();
  const uid = registry.data().userId;
  if (typeof uid !== 'string' || !uid || uid.includes('/')) throw invalid();
  const profile = await db().doc(`users/${uid}`).get();
  const user = profile.data();
  if (!user || user.isActive !== true || user.authProviders?.password?.enabled !== true) throw invalid();

  // Verify the password with Firebase Auth before issuing any session token.
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const endpoint = host
    ? `http://${host}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword`
    : 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword';
  let response;
  try {
    response = await fetch(`${endpoint}?key=${encodeURIComponent(apiKey.value())}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: user.email, password, returnSecureToken: true }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new HttpsError('unavailable', 'Erro de conexão. Tente novamente.');
  }
  const result = await response.json();
  if (!response.ok) {
    if (result.error?.message?.startsWith('TOO_MANY_ATTEMPTS_TRY_LATER')) {
      throw new HttpsError('resource-exhausted', 'Muitas tentativas. Tente novamente mais tarde.');
    }
    throw invalid();
  }
  if (result.localId !== uid) throw invalid();
  return { customToken: await getAuth().createCustomToken(uid) };
});

exports.createForumMessage = onCall(async (request) => {
  const uid = requireUser(request);
  const topicId = documentId(request.data?.topicId);
  const content = request.data?.content;
  if (typeof content !== 'string' || !content.trim() || content.trim().length > 2000) {
    throw new HttpsError('invalid-argument', 'Escreva uma resposta de até 2000 caracteres.');
  }
  const topicRef = db().doc(`forum_topics/${topicId}`);
  const messageRef = topicRef.collection('messages').doc();
  const author = await db().doc(`users/${uid}`).get();
  if (!author.exists || !author.data().isActive) {
    throw new HttpsError('permission-denied', 'Perfil indisponível.');
  }
  const now = Timestamp.now();
  const message = {
    topic_id: topicId,
    author_id: uid,
    author_snapshot: { full_name: author.data().fullName, avatar_url: author.data().avatarUrl ?? null },
    content: content.trim(),
    upvotes_count: 0,
    downvotes_count: 0,
    net_votes: 0,
    is_deleted: false,
    created_at: now,
    updated_at: now,
  };
  await db().runTransaction(async (transaction) => {
    const topic = requireTopic(await transaction.get(topicRef));
    if (topic.is_locked) throw new HttpsError('failed-precondition', 'Este tópico está trancado.');
    transaction.create(messageRef, message);
    transaction.update(topicRef, { replies_count: FieldValue.increment(1), last_reply_at: FieldValue.serverTimestamp() });
  });
  return { id: messageRef.id, ...message, created_at: now.toMillis(), updated_at: now.toMillis() };
});

exports.deleteForumMessage = onCall(async (request) => {
  const uid = requireUser(request);
  const topicId = documentId(request.data?.topicId);
  const messageId = documentId(request.data?.messageId);
  const topicRef = db().doc(`forum_topics/${topicId}`);
  const messageRef = topicRef.collection('messages').doc(messageId);
  await db().runTransaction(async (transaction) => {
    const [topicSnap, messageSnap] = await transaction.getAll(topicRef, messageRef);
    requireTopic(topicSnap);
    if (!messageSnap.exists) return;
    const message = messageSnap.data();
    if (message.author_id !== uid) throw new HttpsError('permission-denied', 'Esta resposta pertence a outra pessoa.');
    if (message.is_deleted) return;
    transaction.update(messageRef, { is_deleted: true, updated_at: FieldValue.serverTimestamp() });
    transaction.update(topicRef, { replies_count: FieldValue.increment(-1) });
  });
  return { deleted: true };
});

exports.castForumVote = onCall(async (request) => {
  const uid = requireUser(request);
  const topicId = documentId(request.data?.topicId);
  const messageId = request.data?.messageId;
  const voteType = request.data?.voteType;
  if (voteType !== 'up' && voteType !== 'down') {
    throw new HttpsError('invalid-argument', 'Voto inválido.');
  }
  const topicRef = db().doc(`forum_topics/${topicId}`);
  const itemRef = messageId === undefined ? topicRef : topicRef.collection('messages').doc(documentId(messageId));
  const voteRef = itemRef.collection('votes').doc(uid);
  await db().runTransaction(async (transaction) => {
    const [topicSnap, itemSnap, voteSnap] = await transaction.getAll(topicRef, itemRef, voteRef);
    requireTopic(topicSnap);
    if (!itemSnap.exists || itemSnap.data().is_deleted) throw new HttpsError('not-found', 'Conteúdo removido.');
    const previous = voteSnap.exists ? voteSnap.data().vote_type : null;
    const next = previous === voteType ? null : voteType;
    const up = Number(next === 'up') - Number(previous === 'up');
    const down = Number(next === 'down') - Number(previous === 'down');
    if (next === null) transaction.delete(voteRef);
    else transaction.set(voteRef, { vote_type: next, created_at: FieldValue.serverTimestamp() });
    transaction.update(itemRef, {
      upvotes_count: FieldValue.increment(up),
      downvotes_count: FieldValue.increment(down),
      net_votes: FieldValue.increment(up - down),
    });
  });
  return { voted: true };
});

// Cuts a push body to 150 characters, ending with "…" when the trimmed text is longer.
function truncateBody(text) {
  const trimmed = (text ?? '').trim();
  return trimmed.length > 150 ? `${trimmed.slice(0, 149)}…` : trimmed;
}

exports.truncateBody = truncateBody;

// Sends Expo push messages in chunks of 100. Never throws, so a trigger is not retried and no push is sent twice.
async function sendPushMessages(messages) {
  const url = process.env.EXPO_PUSH_URL || 'https://exp.host/--/api/v2/push/send';
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(chunk),
      });
      if (!res.ok) {
        console.error('[push] send failed', res.status, await res.text());
        continue;
      }
      const tickets = (await res.json()).data ?? [];
      const dead = chunk
        .filter((_, index) => tickets[index]?.details?.error === 'DeviceNotRegistered')
        .map((message) => message.to);
      await Promise.all(dead.map(removePushToken));
    } catch (error) {
      console.error('[push] send failed', error);
    }
  }
}

async function removePushToken(token) {
  const holders = await db().collection('users').where('expo_push_tokens', 'array-contains', token).get();
  await Promise.all(
    holders.docs.map((user) => user.ref.update({ expo_push_tokens: FieldValue.arrayRemove(token) }))
  );
}

exports.sendPushMessages = sendPushMessages;

// Sends an Expo push to every other chat member when a message is created.
exports.notifyNewChatMessage = onDocumentCreated(
  { document: 'chats/{chatId}/chat_messages/{messageId}', database: 'app-db' },
  async (event) => {
    const msg = event.data?.data();
    if (!msg || msg.type !== 'text') return;

    const { chatId } = event.params;
    const chat = (await db().doc(`chats/${chatId}`).get()).data();
    const recipients = (chat?.user_ids ?? []).filter((id) => id !== msg.author_id);
    const users = await Promise.all(recipients.map((id) => db().doc(`users/${id}`).get()));
    const name = msg.author_snapshot?.full_name ?? null;
    const messages = users
      .filter(
        (user) =>
          user.get('notification_settings.chat') !== false &&
          !(user.get('muted_chat_ids') ?? []).includes(chatId)
      )
      .flatMap((user) =>
        (user.get('expo_push_tokens') ?? []).map((to) => ({
          to,
          channelId: 'chat',
          title: name || 'Nova mensagem',
          body: truncateBody(msg.message),
          sound: 'default',
          priority: 'high',
          data: {
            type: 'chat',
            chatId,
            chatType: chat?.type,
            userId: msg.author_id,
            name,
            avatarUrl: msg.author_snapshot?.avatar_url ?? null,
          },
        }))
      );
    await sendPushMessages(messages);
  }
);

// Keeps each device token on one account: a token newly added to a profile is removed from every other profile.
exports.onUserTokensChanged = onDocumentUpdated(
  { document: 'users/{userId}', database: 'app-db' },
  async (event) => {
    const before = new Set(event.data?.before.get('expo_push_tokens') ?? []);
    const added = (event.data?.after.get('expo_push_tokens') ?? []).filter((token) => !before.has(token));
    await Promise.all(
      added.map(async (token) => {
        const holders = await db().collection('users').where('expo_push_tokens', 'array-contains', token).get();
        await Promise.all(
          holders.docs
            .filter((user) => user.id !== event.params.userId)
            .map((user) => user.ref.update({ expo_push_tokens: FieldValue.arrayRemove(token) }))
        );
      })
    );
  }
);

// Counts a new reply on every other follower of the topic and pushes it to those who allow forum notifications.
exports.notifyNewForumReply = onDocumentCreated(
  { document: 'forum_topics/{topicId}/messages/{messageId}', database: 'app-db' },
  async (event) => {
    const reply = event.data?.data();
    if (!reply || reply.is_deleted) return;
    const { topicId, messageId } = event.params;
    const topic = (await db().doc(`forum_topics/${topicId}`).get()).data();
    if (!topic || topic.is_deleted) return;

    const authorName = reply.author_snapshot?.full_name ?? null;
    const followers = (await db().collection(`forum_topics/${topicId}/followers`).get()).docs.filter(
      (follower) => follower.id !== reply.author_id
    );
    // Updated one by one so a follower who unfollows meanwhile is skipped without failing the others.
    const results = await Promise.allSettled(
      followers.map((follower) =>
        follower.ref.update({
          unread_replies: FieldValue.increment(1),
          last_reply_at: reply.created_at ?? FieldValue.serverTimestamp(),
          last_reply_author_name: authorName,
          topic_title: topic.title,
        })
      )
    );
    const recipients = followers.filter((_, index) => results[index].status === 'fulfilled').map((f) => f.id);
    const users = await Promise.all(recipients.map((id) => db().doc(`users/${id}`).get()));
    const messages = users
      .filter((user) => user.get('notification_settings.forum') !== false)
      .flatMap((user) =>
        (user.get('expo_push_tokens') ?? []).map((to) => ({
          to,
          channelId: 'forum',
          title: topic.title,
          body: `${authorName}: ${truncateBody(reply.content)}`,
          sound: 'default',
          priority: 'high',
          threadId: topicId,
          data: { type: 'forum', topicId, messageId },
        }))
      );
    await sendPushMessages(messages);
  }
);
