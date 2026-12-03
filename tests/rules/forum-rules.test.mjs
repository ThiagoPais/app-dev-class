// Runs the real forum.service.ts writes against the Firestore emulator to check
// that firestore.rules accept honest votes/replies and reject forged counters.
// Usage: see README in this folder.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { deleteApp, initializeApp } from 'firebase/app';
import {
  collection,
  collectionGroup,
  connectFirestoreEmulator,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  increment,
  query,
  serverTimestamp,
  setDoc,
  terminate,
  updateDoc,
  where,
  writeBatch,
  setLogLevel,
} from 'firebase/firestore';
import { readFileSync } from 'node:fs';

import { useClient } from './firebase-stub.mjs';

const projectId = process.env.GCLOUD_PROJECT;
if (!process.env.FIRESTORE_EMULATOR_HOST || !projectId?.startsWith('demo-')) {
  throw new Error('Run inside `firebase emulators:exec` with a demo- project.');
}
setLogLevel('silent');

const databaseId = 'app-db';
const [host, port] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
const apps = [];
const clients = {};

function client(uid) {
  const app = initializeApp({ projectId }, uid);
  apps.push(app);
  const firestore = getFirestore(app, databaseId);
  connectFirestoreEmulator(firestore, host, Number(port), { mockUserToken: { sub: uid, user_id: uid } });
  return firestore;
}

/** Seeds a document through the emulator REST API, bypassing security rules. */
async function seed(path, data) {
  const toValue = (value) => {
    if (value === null) return { nullValue: null };
    if (typeof value === 'boolean') return { booleanValue: value };
    if (typeof value === 'number') return { integerValue: String(value) };
    if (typeof value === 'string') return { stringValue: value };
    if (value instanceof Date) return { timestampValue: value.toISOString() };
    return { mapValue: { fields: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toValue(v)])) } };
  };
  const url = `http://${host}:${port}/v1/projects/${projectId}/databases/${databaseId}/documents/${path}`;
  const response = await fetch(url, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: toValue(data).mapValue.fields }),
  });
  assert.ok(response.ok, `seed ${path}: ${response.status} ${await response.text()}`);
}

const denied = (promise) => assert.rejects(promise, (error) => error.code === 'permission-denied');

const topicData = (overrides = {}) => ({
  author_id: 'alice',
  author_snapshot: { full_name: 'Alice', avatar_url: null },
  title: 'Tópico de teste',
  content: 'Conteúdo do tópico',
  region: 'DF',
  city: 'Plano Piloto',
  city_normalized: 'plano piloto',
  upvotes_count: 0,
  downvotes_count: 0,
  net_votes: 0,
  replies_count: 0,
  is_pinned: false,
  is_locked: false,
  is_deleted: false,
  last_reply_at: new Date(0),
  created_at: new Date(0),
  updated_at: new Date(0),
  ...overrides,
});

let service;
const as = (uid) => {
  useClient(clients[uid], uid);
  return service;
};
const counts = async (path) => {
  const data = (await getDoc(doc(clients.alice, path))).data();
  return [data.upvotes_count ?? data.replies_count, data.downvotes_count, data.net_votes];
};

before(async () => {
  clients.alice = client('alice');
  clients.bob = client('bob');
  service = await import('../../src/domains/forum/services/forum.service.ts');

  await seed('users/alice', { fullName: 'Alice', avatarUrl: null, isActive: true });
  await seed('users/bob', { fullName: 'Bob', avatarUrl: null, isActive: true });
  await seed('forum_topics/topic', topicData());
  await seed('forum_topics/locked', topicData({ is_locked: true }));
});

after(async () => {
  await Promise.all(Object.values(clients).map(terminate));
  await Promise.all(apps.map(deleteApp));
});

test('topic votes toggle, switch and count several users', async () => {
  const path = 'forum_topics/topic';
  await as('alice').castTopicVote('topic', 'alice', 'up');
  assert.deepEqual(await counts(path), [1, 0, 1]);
  await as('alice').castTopicVote('topic', 'alice', 'up');
  assert.deepEqual(await counts(path), [0, 0, 0]);
  await as('alice').castTopicVote('topic', 'alice', 'down');
  assert.deepEqual(await counts(path), [0, 1, -1]);
  await as('alice').castTopicVote('topic', 'alice', 'up');
  assert.deepEqual(await counts(path), [1, 0, 1]);
  await as('bob').castTopicVote('topic', 'bob', 'up');
  assert.deepEqual(await counts(path), [2, 0, 2]);
  assert.equal(await as('bob').getUserTopicVote('topic', 'bob'), 'up');
});

test('clients cannot forge topic counters or votes', async () => {
  const topicRef = doc(clients.bob, 'forum_topics', 'topic');
  for (const changes of [
    { net_votes: 1000000 },
    { upvotes_count: increment(1), net_votes: increment(1) },
    { replies_count: -100 },
    { replies_count: increment(1), last_reply_at: serverTimestamp(), last_reply_id: 'ghost' },
    { last_reply_at: serverTimestamp() },
    { is_pinned: true },
  ]) {
    await denied(updateDoc(topicRef, changes));
  }

  // A vote without the counter change, and a counter change bigger than the vote.
  await denied(setDoc(doc(clients.bob, 'forum_topics', 'topic', 'votes', 'bob'), { vote_type: 'down', created_at: serverTimestamp() }));
  const batch = writeBatch(clients.bob);
  batch.update(doc(clients.bob, 'forum_topics', 'topic', 'votes', 'bob'), { vote_type: 'down', created_at: serverTimestamp() });
  batch.update(topicRef, { upvotes_count: increment(-1), downvotes_count: increment(5), net_votes: increment(-6) });
  await denied(batch.commit());

  // Someone else's vote document.
  const other = writeBatch(clients.bob);
  other.delete(doc(clients.bob, 'forum_topics', 'topic', 'votes', 'alice'));
  other.update(topicRef, { upvotes_count: increment(-1), net_votes: increment(-1) });
  await denied(other.commit());
});

test('replies increment the topic once and need a matching author', async () => {
  const before = (await getDoc(doc(clients.alice, 'forum_topics', 'topic'))).data().replies_count;
  const reply = await as('bob').createForumMessage({
    topicId: 'topic',
    authorId: 'bob',
    authorSnapshot: { fullName: 'Bob', avatarUrl: null },
    content: 'Primeira resposta',
  });
  const topic = (await getDoc(doc(clients.alice, 'forum_topics', 'topic'))).data();
  assert.equal(topic.replies_count, before + 1);
  assert.equal(topic.last_reply_id, reply.id);

  await assert.rejects(
    as('bob').createForumMessage({
      topicId: 'topic',
      authorId: 'bob',
      authorSnapshot: { fullName: 'Alice', avatarUrl: null },
      content: 'Fingindo ser outra pessoa',
    })
  );

  // A reply written without bumping the counter.
  const lonely = doc(collection(clients.bob, 'forum_topics', 'topic', 'messages'));
  await denied(
    setDoc(lonely, {
      topic_id: 'topic', author_id: 'bob', author_snapshot: { full_name: 'Bob', avatar_url: null },
      content: 'Sem contador', upvotes_count: 0, downvotes_count: 0, net_votes: 0, is_deleted: false,
      created_at: serverTimestamp(), updated_at: serverTimestamp(),
    })
  );
});

test('locked topics reject replies', async () => {
  await assert.rejects(
    as('bob').createForumMessage({
      topicId: 'locked',
      authorId: 'bob',
      authorSnapshot: { fullName: 'Bob', avatarUrl: null },
      content: 'Trancado',
    })
  );
});

test('only the author removes a reply, and the counter drops once', async () => {
  const reply = await as('alice').createForumMessage({
    topicId: 'topic',
    authorId: 'alice',
    authorSnapshot: { fullName: 'Alice', avatarUrl: null },
    content: 'Vou apagar',
  });
  const repliesBefore = (await getDoc(doc(clients.alice, 'forum_topics', 'topic'))).data().replies_count;

  await assert.rejects(as('bob').softDeleteForumMessage('topic', reply.id));

  await as('alice').softDeleteForumMessage('topic', reply.id);
  await as('alice').softDeleteForumMessage('topic', reply.id);
  const topicRef = doc(clients.alice, 'forum_topics', 'topic');
  assert.equal((await getDoc(topicRef)).data().replies_count, repliesBefore - 1);

  // Decrementing again by pointing at an already removed reply.
  await denied(updateDoc(topicRef, { replies_count: increment(-1), last_removed_reply_id: reply.id }));
});

test('reply votes toggle and cannot be forged', async () => {
  const reply = await as('alice').createForumMessage({
    topicId: 'topic',
    authorId: 'alice',
    authorSnapshot: { fullName: 'Alice', avatarUrl: null },
    content: 'Votem aqui',
  });
  const path = `forum_topics/topic/messages/${reply.id}`;
  await as('bob').castMessageVote('topic', reply.id, 'bob', 'down');
  assert.deepEqual(await counts(path), [0, 1, -1]);
  await as('bob').castMessageVote('topic', reply.id, 'bob', 'down');
  assert.deepEqual(await counts(path), [0, 0, 0]);
  await denied(updateDoc(doc(clients.bob, path), { net_votes: 50 }));
});

test('authors still edit topics and replies directly', async () => {
  await updateDoc(doc(clients.alice, 'forum_topics', 'topic'), { title: 'Novo título', updated_at: serverTimestamp() });
  await denied(updateDoc(doc(clients.bob, 'forum_topics', 'topic'), { title: 'Sequestro', updated_at: serverTimestamp() }));
});

// ---------------------------------------------------------------------------
// Topic followers (spec 005-notifications: AC8, AC9, E8; plan D3, D4, D13 and
// "Data models and interfaces").
// ---------------------------------------------------------------------------

/** A follower document as the app writes it on create (plan "Data models and interfaces"). */
const followerData = (uid, topicId, overrides = {}) => ({
  user_id: uid,
  topic_id: topicId,
  topic_title: 'Tópico de teste',
  followed_at: serverTimestamp(),
  unread_replies: 0,
  last_reply_at: null,
  last_reply_author_name: null,
  ...overrides,
});

const followerRef = (uid, topicId, followerId = uid) => doc(clients[uid], 'forum_topics', topicId, 'followers', followerId);

before(async () => {
  await seed('forum_topics/follow-open', topicData());
  await seed('forum_topics/follow-dup', topicData());
  await seed('forum_topics/follow-read', topicData());
  await seed('forum_topics/follow-update', topicData());
  await seed('forum_topics/follow-delete', topicData());
  await seed('forum_topics/follow-locked', topicData({ is_locked: true }));
  await seed('forum_topics/follow-deleted', topicData({ is_deleted: true }));

  // Existing follower documents, written as the function would (bypassing rules).
  const seeded = (uid, topicId, unread) => ({
    user_id: uid,
    topic_id: topicId,
    topic_title: 'Tópico de teste',
    followed_at: new Date(0),
    unread_replies: unread,
    last_reply_at: new Date(0),
    last_reply_author_name: 'Bob',
  });
  await seed('forum_topics/follow-read/followers/alice', seeded('alice', 'follow-read', 0));
  await seed('forum_topics/follow-update/followers/alice', seeded('alice', 'follow-update', 3));
  await seed('forum_topics/follow-delete/followers/alice', seeded('alice', 'follow-delete', 0));
});

test('followers: a user follows a topic with their own, exact follower document (AC9)', async () => {
  await setDoc(followerRef('bob', 'follow-open'), followerData('bob', 'follow-open'));
  const saved = (await getDoc(followerRef('bob', 'follow-open'))).data();
  assert.equal(saved.user_id, 'bob');
  assert.equal(saved.topic_id, 'follow-open');
  assert.equal(saved.unread_replies, 0);
  assert.equal(saved.last_reply_at, null);
  assert.equal(saved.last_reply_author_name, null);

  // Locked topics can still be followed (spec A8).
  await setDoc(followerRef('bob', 'follow-locked'), followerData('bob', 'follow-locked'));
});

test('followers: create is denied for another user or a malformed document', async () => {
  // Someone else's follower document (doc ID or user_id not the caller).
  await denied(setDoc(followerRef('bob', 'follow-open', 'alice'), followerData('alice', 'follow-open')));
  await denied(setDoc(followerRef('bob', 'follow-open', 'alice'), followerData('bob', 'follow-open')));
  await denied(setDoc(followerRef('alice', 'follow-open'), followerData('bob', 'follow-open')));

  for (const bad of [
    followerData('alice', 'follow-open', { unread_replies: 1 }),
    followerData('alice', 'follow-open', { unread_replies: 99 }),
    followerData('alice', 'follow-open', { topic_id: 'other-topic' }),
    followerData('alice', 'follow-open', { followed_at: new Date(0) }),
    followerData('alice', 'follow-open', { last_reply_at: serverTimestamp() }),
    followerData('alice', 'follow-open', { last_reply_author_name: 'Bob' }),
    followerData('alice', 'follow-open', { extra_field: true }),
  ]) {
    await denied(setDoc(followerRef('alice', 'follow-open'), bad));
  }
  // Missing keys.
  for (const key of ['user_id', 'topic_id', 'topic_title', 'followed_at', 'unread_replies', 'last_reply_at', 'last_reply_author_name']) {
    const data = followerData('alice', 'follow-open');
    delete data[key];
    await denied(setDoc(followerRef('alice', 'follow-open'), data));
  }
  assert.equal((await getDoc(followerRef('alice', 'follow-open'))).exists(), false);
});

test('followers: following a deleted or missing topic is denied', async () => {
  await denied(setDoc(followerRef('bob', 'follow-deleted'), followerData('bob', 'follow-deleted')));
  await denied(setDoc(followerRef('bob', 'no-such-topic'), followerData('bob', 'no-such-topic')));
});

test('followers: a topic and its author follower document are accepted in one batch (AC8, D4)', async () => {
  const topicRef = doc(collection(clients.alice, 'forum_topics'));
  const batch = writeBatch(clients.alice);
  batch.set(topicRef, topicData({
    title: 'Tópico com follow',
    last_reply_at: serverTimestamp(),
    created_at: serverTimestamp(),
    updated_at: serverTimestamp(),
  }));
  batch.set(doc(clients.alice, 'forum_topics', topicRef.id, 'followers', 'alice'), followerData('alice', topicRef.id, { topic_title: 'Tópico com follow' }));
  await batch.commit();

  const follower = await getDoc(doc(clients.alice, 'forum_topics', topicRef.id, 'followers', 'alice'));
  assert.equal(follower.exists(), true);
  assert.equal(follower.data().user_id, 'alice');
  assert.equal(follower.data().topic_id, topicRef.id);
});

test('followers: following twice leaves exactly one follower document (E8)', async () => {
  await setDoc(followerRef('bob', 'follow-dup'), followerData('bob', 'follow-dup'));
  // The second follow may be accepted or denied; either way no second document appears.
  await Promise.allSettled([
    setDoc(followerRef('bob', 'follow-dup'), followerData('bob', 'follow-dup')),
    setDoc(followerRef('bob', 'follow-dup'), followerData('bob', 'follow-dup')),
  ]);
  const mine = await getDocs(query(collection(clients.bob, 'forum_topics', 'follow-dup', 'followers'), where('user_id', '==', 'bob')));
  assert.equal(mine.size, 1);
  assert.equal(mine.docs[0].id, 'bob');
  assert.equal(mine.docs[0].data().unread_replies, 0);
});

test('followers: only the owner reads their follower documents (A10, D13)', async () => {
  assert.equal((await getDoc(followerRef('alice', 'follow-read'))).exists(), true);
  await denied(getDoc(followerRef('bob', 'follow-read', 'alice')));

  // Collection-group queries on `followers` filtered by the caller's uid (D13).
  const followed = await getDocs(query(collectionGroup(clients.alice, 'followers'), where('user_id', '==', 'alice')));
  assert.ok(followed.docs.some((d) => d.ref.path === 'forum_topics/follow-read/followers/alice'));
  assert.ok(followed.docs.every((d) => d.data().user_id === 'alice'));
  const unread = await getDocs(query(collectionGroup(clients.alice, 'followers'), where('user_id', '==', 'alice'), where('unread_replies', '>', 0)));
  assert.deepEqual(unread.docs.map((d) => d.ref.path), ['forum_topics/follow-update/followers/alice']);

  // Reading other users' follows through the collection group is denied.
  await denied(getDocs(query(collectionGroup(clients.bob, 'followers'), where('user_id', '==', 'alice'))));
  await denied(getDocs(collectionGroup(clients.bob, 'followers')));
});

test('followers: update only resets unread_replies to 0, by the owner', async () => {
  const ref = followerRef('alice', 'follow-update');
  await denied(updateDoc(followerRef('bob', 'follow-update', 'alice'), { unread_replies: 0 }));
  for (const changes of [
    { unread_replies: 5 },
    { unread_replies: increment(1) },
    { unread_replies: -1 },
    { unread_replies: 0, topic_title: 'Outro título' },
    { unread_replies: 0, last_reply_at: serverTimestamp() },
    { topic_title: 'Outro título' },
    { last_reply_author_name: 'Alice' },
    { user_id: 'bob' },
    { followed_at: serverTimestamp() },
  ]) {
    await denied(updateDoc(ref, changes));
  }
  assert.equal((await getDoc(ref)).data().unread_replies, 3);

  await updateDoc(ref, { unread_replies: 0 });
  assert.equal((await getDoc(ref)).data().unread_replies, 0);
});

test('followers: only the owner unfollows (AC9)', async () => {
  await denied(deleteDoc(followerRef('bob', 'follow-delete', 'alice')));
  assert.equal((await getDoc(followerRef('alice', 'follow-delete'))).exists(), true);

  await deleteDoc(followerRef('alice', 'follow-delete'));
  assert.equal((await getDoc(followerRef('alice', 'follow-delete'))).exists(), false);
});

test('firestore.indexes.json has the D13 followers field override and composite index', () => {
  const config = JSON.parse(readFileSync(new URL('../../firestore.indexes.json', import.meta.url), 'utf8'));

  const override = (config.fieldOverrides ?? []).find((o) => o.collectionGroup === 'followers' && o.fieldPath === 'user_id');
  assert.ok(override, 'fieldOverrides entry for followers.user_id');
  assert.ok(
    (override.indexes ?? []).some((i) => i.queryScope === 'COLLECTION_GROUP' && (i.order === 'ASCENDING' || i.order === 'DESCENDING')),
    'followers.user_id override enables a collection-group single-field index'
  );

  const composite = config.indexes.find(
    (i) =>
      i.collectionGroup === 'followers' &&
      i.queryScope === 'COLLECTION_GROUP' &&
      JSON.stringify(i.fields) ===
        JSON.stringify([
          { fieldPath: 'user_id', order: 'ASCENDING' },
          { fieldPath: 'unread_replies', order: 'ASCENDING' },
        ])
  );
  assert.ok(composite, 'collection-group composite index followers: user_id ASC, unread_replies ASC');
});

// ---------------------------------------------------------------------------
// Follow functions in forum.service.ts (spec 005-notifications: AC8, AC9 service
// side, E8; plan D3, D4, D13, "Data models and interfaces" and "Signatures").
// ---------------------------------------------------------------------------

/**
 * Subscribes through a service function and lets the test wait until the latest
 * callback value matches a predicate.
 */
function watch(subscribe) {
  const values = [];
  const waiters = new Set();
  const unsubscribe = subscribe((value) => {
    values.push(value);
    for (const waiter of waiters) waiter();
  });
  const until = (predicate, label, timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      const check = () => values.length > 0 && predicate(values.at(-1));
      if (check()) return resolve(values.at(-1));
      const timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error(`timed out waiting for ${label}; last value: ${JSON.stringify(values.at(-1))}`));
      }, timeoutMs);
      const waiter = () => {
        if (check()) {
          clearTimeout(timer);
          waiters.delete(waiter);
          resolve(values.at(-1));
        }
      };
      waiters.add(waiter);
    });
  return { unsubscribe, until };
}

const topicIds = (follows) => follows.map((f) => f.topicId).sort();

before(async () => {
  clients.carol = client('carol');
  await seed('users/carol', { fullName: 'Carol', avatarUrl: null, isActive: true });
  for (const id of ['svc-follow', 'svc-twice', 'svc-race', 'svc-unfollow', 'svc-seen', 'svc-seen-none', 'svc-sub', 'svc-list-a', 'svc-list-b', 'svc-unread-a', 'svc-unread-b']) {
    await seed(`forum_topics/${id}`, topicData({ title: `Título ${id}` }));
  }
  const seeded = (uid, topicId, unread) => ({
    user_id: uid,
    topic_id: topicId,
    topic_title: `Título ${topicId}`,
    followed_at: new Date(0),
    unread_replies: unread,
    last_reply_at: new Date(1000),
    last_reply_author_name: 'Bob',
  });
  await seed('forum_topics/svc-seen/followers/carol', seeded('carol', 'svc-seen', 3));
  await seed('forum_topics/svc-unread-a/followers/carol', seeded('carol', 'svc-unread-a', 2));
  await seed('forum_topics/svc-unread-b/followers/carol', seeded('carol', 'svc-unread-b', 0));
  // Another user's unread follow on the same topic must not leak into carol's lists.
  await seed('forum_topics/svc-unread-a/followers/bob', seeded('bob', 'svc-unread-a', 5));
});

test('service: createForumTopic auto-follows the author in the same batch (AC8, D4)', async () => {
  const created = await as('alice').createForumTopic({
    authorId: 'alice',
    authorSnapshot: { fullName: 'Alice', avatarUrl: null },
    title: 'Tópico seguido automaticamente',
    content: 'Conteúdo',
    // `category` is required by the existing create DTO; its value set is not in
    // the spec or plan and the rules do not check it, so any string is used.
    category: 'test-category',
    region: 'DF',
    city: 'Plano Piloto',
  });
  const topicId = typeof created === 'string' ? created : created?.id;
  assert.ok(topicId, 'createForumTopic returns the new topic or its ID');

  const topic = await getDoc(doc(clients.alice, 'forum_topics', topicId));
  assert.equal(topic.exists(), true);
  const follower = await getDoc(doc(clients.alice, 'forum_topics', topicId, 'followers', 'alice'));
  assert.equal(follower.exists(), true, 'author follower document written with the topic');
  const data = follower.data();
  assert.equal(data.user_id, 'alice');
  assert.equal(data.topic_id, topicId);
  assert.equal(data.topic_title, 'Tópico seguido automaticamente');
  assert.equal(data.unread_replies, 0);
  assert.equal(data.last_reply_at, null);
  assert.equal(data.last_reply_author_name, null);
  assert.ok(typeof data.followed_at?.toMillis === 'function', 'followed_at is a timestamp');
  // One batch: both server timestamps resolve to the same commit time.
  assert.equal(data.followed_at.toMillis(), topic.data().created_at.toMillis(), 'topic and follower share one commit');

  // Only the author follows a new topic.
  const followers = await getDocs(query(collection(clients.alice, 'forum_topics', topicId, 'followers'), where('user_id', '==', 'alice')));
  assert.equal(followers.size, 1);
});

test('service: followTopic writes the caller follower document (AC9)', async () => {
  await as('bob').followTopic('svc-follow', 'bob', 'Título svc-follow');
  const saved = await getDoc(doc(clients.bob, 'forum_topics', 'svc-follow', 'followers', 'bob'));
  assert.equal(saved.exists(), true);
  const data = saved.data();
  assert.equal(data.user_id, 'bob');
  assert.equal(data.topic_id, 'svc-follow');
  assert.equal(data.topic_title, 'Título svc-follow');
  assert.equal(data.unread_replies, 0);
  assert.equal(data.last_reply_at, null);
  assert.equal(data.last_reply_author_name, null);
});

test('service: following an already followed topic keeps one follow (E8)', async () => {
  await as('bob').followTopic('svc-twice', 'bob', 'Título svc-twice');
  await assert.doesNotReject(as('bob').followTopic('svc-twice', 'bob', 'Título svc-twice'));

  // Two quick taps.
  await Promise.allSettled([
    as('bob').followTopic('svc-race', 'bob', 'Título svc-race'),
    as('bob').followTopic('svc-race', 'bob', 'Título svc-race'),
  ]);

  for (const topicId of ['svc-twice', 'svc-race']) {
    const mine = await getDocs(query(collection(clients.bob, 'forum_topics', topicId, 'followers'), where('user_id', '==', 'bob')));
    assert.equal(mine.size, 1, `${topicId}: exactly one follower document`);
    assert.equal(mine.docs[0].id, 'bob');
    assert.equal(mine.docs[0].data().unread_replies, 0);
  }
});

test('service: unfollowTopic removes the follower document (AC9)', async () => {
  await as('bob').followTopic('svc-unfollow', 'bob', 'Título svc-unfollow');
  const ref = doc(clients.bob, 'forum_topics', 'svc-unfollow', 'followers', 'bob');
  assert.equal((await getDoc(ref)).exists(), true);
  await as('bob').unfollowTopic('svc-unfollow', 'bob');
  assert.equal((await getDoc(ref)).exists(), false);
});

test('service: markTopicSeen resets unread replies, and is a no-op when not following', async () => {
  const ref = doc(clients.carol, 'forum_topics', 'svc-seen', 'followers', 'carol');
  assert.equal((await getDoc(ref)).data().unread_replies, 3);
  await as('carol').markTopicSeen('svc-seen', 'carol');
  const after = (await getDoc(ref)).data();
  assert.equal(after.unread_replies, 0);
  assert.equal(after.last_reply_author_name, 'Bob', 'other fields untouched');

  const none = doc(clients.carol, 'forum_topics', 'svc-seen-none', 'followers', 'carol');
  await assert.doesNotReject(as('carol').markTopicSeen('svc-seen-none', 'carol'));
  assert.equal((await getDoc(none)).exists(), false, 'markTopicSeen does not create a follow');
});

test('service: subscribeToTopicFollow reports the live follow state (AC8, AC9)', async () => {
  const sub = watch((cb) => as('bob').subscribeToTopicFollow('svc-sub', 'bob', cb));
  try {
    assert.equal(typeof sub.unsubscribe, 'function', 'returns an unsubscribe function');
    await sub.until((value) => value == null, 'not following');

    await as('bob').followTopic('svc-sub', 'bob', 'Título svc-sub');
    const follow = await sub.until((value) => value != null, 'following');
    assert.equal(follow.topicId, 'svc-sub');
    assert.equal(follow.topicTitle, 'Título svc-sub');
    assert.equal(follow.unreadReplies, 0);
    assert.equal(follow.lastReplyAt, null);
    assert.equal(follow.lastReplyAuthorName, null);

    await as('bob').unfollowTopic('svc-sub', 'bob');
    await sub.until((value) => value == null, 'not following after unfollow');
  } finally {
    sub.unsubscribe?.();
  }
});

test('service: subscribeToFollowedTopics lists the user follows live (AC9, D13)', async () => {
  const sub = watch((cb) => as('carol').subscribeToFollowedTopics('carol', cb));
  try {
    assert.equal(typeof sub.unsubscribe, 'function', 'returns an unsubscribe function');
    const initial = await sub.until((list) => Array.isArray(list) && list.some((f) => f.topicId === 'svc-unread-a'), 'seeded follows');
    assert.ok(!initial.some((f) => f.topicId === 'svc-list-a'));

    await as('carol').followTopic('svc-list-a', 'carol', 'Título svc-list-a');
    await as('carol').followTopic('svc-list-b', 'carol', 'Título svc-list-b');
    const listed = await sub.until(
      (list) => ['svc-list-a', 'svc-list-b'].every((id) => list.some((f) => f.topicId === id)),
      'both new follows listed'
    );
    // Only carol's follows; each topic once.
    assert.deepEqual(topicIds(listed), [...new Set(topicIds(listed))]);
    for (const id of ['svc-seen', 'svc-unread-a', 'svc-unread-b', 'svc-list-a', 'svc-list-b']) {
      assert.ok(listed.some((f) => f.topicId === id), `${id} listed`);
    }
    for (const id of ['svc-follow', 'svc-twice', 'svc-sub']) {
      assert.ok(!listed.some((f) => f.topicId === id), `${id} (bob's follow) not listed`);
    }

    const seeded = listed.find((f) => f.topicId === 'svc-unread-a');
    assert.equal(seeded.topicTitle, 'Título svc-unread-a');
    assert.equal(seeded.unreadReplies, 2, "carol's counter, not bob's");
    assert.ok(seeded.followedAt instanceof Date, 'followedAt is a Date');
    assert.ok(seeded.lastReplyAt instanceof Date, 'lastReplyAt is a Date');
    assert.equal(seeded.lastReplyAt.getTime(), 1000);
    assert.equal(seeded.lastReplyAuthorName, 'Bob');

    await as('carol').unfollowTopic('svc-list-a', 'carol');
    await sub.until((list) => !list.some((f) => f.topicId === 'svc-list-a') && list.some((f) => f.topicId === 'svc-list-b'), 'unfollowed topic leaves the list');
  } finally {
    sub.unsubscribe?.();
  }
});

test('service: subscribeToUnreadFollowedTopics lists only follows with unread replies (D3, D13)', async () => {
  const sub = watch((cb) => as('carol').subscribeToUnreadFollowedTopics('carol', cb));
  try {
    assert.equal(typeof sub.unsubscribe, 'function', 'returns an unsubscribe function');
    const initial = await sub.until((list) => Array.isArray(list) && list.some((f) => f.topicId === 'svc-unread-a'), 'unread follow listed');
    assert.ok(initial.every((f) => f.unreadReplies > 0), 'only follows with unread replies');
    assert.ok(!initial.some((f) => f.topicId === 'svc-unread-b'));
    assert.equal(initial.find((f) => f.topicId === 'svc-unread-a').unreadReplies, 2);

    // The function bumps a counter (written here bypassing rules): the topic appears live.
    await seed('forum_topics/svc-unread-b/followers/carol', {
      user_id: 'carol', topic_id: 'svc-unread-b', topic_title: 'Título svc-unread-b',
      followed_at: new Date(0), unread_replies: 1, last_reply_at: new Date(2000), last_reply_author_name: 'Bob',
    });
    await sub.until((list) => list.some((f) => f.topicId === 'svc-unread-b' && f.unreadReplies === 1), 'newly unread follow listed');

    // Opening the topic clears it from the unread list.
    await as('carol').markTopicSeen('svc-unread-a', 'carol');
    await sub.until((list) => !list.some((f) => f.topicId === 'svc-unread-a'), 'seen topic leaves the unread list');
  } finally {
    sub.unsubscribe?.();
  }
});
