// Notification push transport tests (spec 005: E2, E3; plan D6).
// A local HTTP recorder stands in for the Expo push service via EXPO_PUSH_URL.
const assert = require('node:assert/strict');
const http = require('node:http');
const { after, before, beforeEach, test } = require('node:test');
const { getFirestore } = require('firebase-admin/firestore');

if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !process.env.GCLOUD_PROJECT?.startsWith('demo-')) {
  throw new Error('Run against Firestore and Auth emulators with a demo- project. See functions/README.md.');
}

const databaseId = process.env.FIRESTORE_DATABASE_ID || 'app-db';
// Assigned after requiring ../index, which initializes the default admin app.
let db;

// ---------------------------------------------------------------------------
// Push recorder
// ---------------------------------------------------------------------------
// mode 'ok'    -> 200 with one ticket per message; tokens in `deadTokens` get DeviceNotRegistered
// mode '500'   -> HTTP 500
// mode 'reset' -> connection destroyed before any response (service unreachable)
const recorder = { requests: [], mode: 'ok', deadTokens: new Set() };
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    let body;
    try { body = JSON.parse(raw); } catch { body = raw; }
    recorder.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (recorder.mode === 'reset') {
      req.socket.destroy();
      return;
    }
    if (recorder.mode === '500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ errors: [{ code: 'INTERNAL_SERVER_ERROR', message: 'recorder failure' }] }));
      return;
    }
    const messages = Array.isArray(body) ? body : [body];
    const data = messages.map((message, index) => (recorder.deadTokens.has(message.to)
      ? { status: 'error', message: `"${message.to}" is not a registered push notification recipient`, details: { error: 'DeviceNotRegistered' } }
      : { status: 'ok', id: `ticket-${recorder.requests.length}-${index}` }));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data }));
  });
});

const messagesOf = (request) => (Array.isArray(request.body) ? request.body : [request.body]);
const recordedMessages = () => recorder.requests.flatMap(messagesOf);
const recordedTokens = () => recordedMessages().map((message) => message.to);
const token = (name) => `ExponentPushToken[${name}]`;

// Captures everything written to stdout/stderr while `fn` runs (firebase-functions
// logger and console both end up there).
async function captureOutput(fn) {
  const written = [];
  const originalOut = process.stdout.write;
  const originalErr = process.stderr.write;
  process.stdout.write = function (chunk, ...rest) { written.push(String(chunk)); return originalOut.call(this, chunk, ...rest); };
  process.stderr.write = function (chunk, ...rest) { written.push(String(chunk)); return originalErr.call(this, chunk, ...rest); };
  try {
    const result = await fn();
    return { result, written };
  } finally {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  }
}

let handlers;

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.EXPO_PUSH_URL = `http://127.0.0.1:${server.address().port}/--/api/v2/push/send`;
  handlers = require('../index');
  db = getFirestore(databaseId);
});

beforeEach(() => {
  recorder.requests = [];
  recorder.mode = 'ok';
  recorder.deadTokens = new Set();
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db?.terminate();
});

// ---------------------------------------------------------------------------
// Chat fixtures (schema from doc/database-design-document.md §3.8, §3.9)
// ---------------------------------------------------------------------------
async function seedUser(uid, fullName, tokens) {
  await db.doc(`users/${uid}`).set({ fullName, avatarUrl: null, isActive: true, expo_push_tokens: tokens });
}

async function seedChat(chatId, type, members) {
  const participants = Object.fromEntries(members.map(([uid, fullName]) => [uid, { full_name: fullName, avatar_url: null }]));
  const userIds = members.map(([uid]) => uid);
  await db.recursiveDelete(db.doc(`chats/${chatId}`));
  await db.doc(`chats/${chatId}`).set({
    type, user_ids: userIds, participants,
    name: type === 'group' ? 'Notification group' : null, avatar_url: null,
    created_by: type === 'group' ? userIds[0] : null, admin_ids: type === 'group' ? [userIds[0]] : [],
    last_message: null, last_message_at: new Date(),
    unread_counts: Object.fromEntries(userIds.map((uid) => [uid, 0])),
    created_at: new Date(), updated_at: new Date(),
  });
}

// Writes a text message and runs notifyNewChatMessage with a fake v2 event (plan R7).
async function sendChatMessage(chatId, messageId, author, fullName, text) {
  const ref = db.doc(`chats/${chatId}/chat_messages/${messageId}`);
  await ref.set({
    chat_id: chatId, type: 'text', author_id: author,
    author_snapshot: { full_name: fullName, avatar_url: null },
    message: text, system_event: null, is_deleted: false,
    created_at: new Date(), updated_at: new Date(),
  });
  const snapshot = await ref.get();
  const event = {
    params: { chatId, messageId },
    data: snapshot,
    document: `chats/${chatId}/chat_messages/${messageId}`,
    database: databaseId,
    id: `event-${messageId}`,
    type: 'google.cloud.firestore.document.v1.created',
    time: new Date().toISOString(),
  };
  return handlers.notifyNewChatMessage.run(event);
}

// ---------------------------------------------------------------------------
// D6: chunking, endpoint, no Authorization header
// ---------------------------------------------------------------------------
test('D6: sendPushMessages posts at most 100 messages per request to EXPO_PUSH_URL without an Authorization header', async () => {
  assert.equal(typeof handlers.sendPushMessages, 'function', 'functions/index.js must export sendPushMessages');
  const messages = Array.from({ length: 250 }, (_, i) => ({ to: token(`chunk-${i}`), title: 'Title', body: `Body ${i}` }));
  await handlers.sendPushMessages(messages);

  assert.ok(recorder.requests.length >= 3, `expected at least 3 requests for 250 messages, got ${recorder.requests.length}`);
  for (const request of recorder.requests) {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/--/api/v2/push/send');
    assert.equal(request.headers.authorization, undefined, 'no Authorization header may be sent');
    assert.ok(messagesOf(request).length <= 100, `request carried ${messagesOf(request).length} messages`);
  }
  // Every message is sent exactly once.
  assert.deepEqual(recordedTokens().sort(), messages.map((m) => m.to).sort());
});

// ---------------------------------------------------------------------------
// E2: DeviceNotRegistered cleanup
// ---------------------------------------------------------------------------
test('E2: a DeviceNotRegistered ticket removes that token from every profile holding it, and only that token', async () => {
  assert.equal(typeof handlers.sendPushMessages, 'function', 'functions/index.js must export sendPushMessages');
  const dead = token('e2-dead');
  const liveA = token('e2-live-a');
  const liveC = token('e2-live-c');
  await seedUser('notif-e2-a', 'Ana Dead', [dead, liveA]);
  await seedUser('notif-e2-b', 'Bia Dead', [dead]);
  await seedUser('notif-e2-c', 'Caio Live', [liveC]);
  recorder.deadTokens = new Set([dead]);

  await handlers.sendPushMessages([
    { to: dead, title: 'T', body: 'B' },
    { to: liveA, title: 'T', body: 'B' },
    { to: liveC, title: 'T', body: 'B' },
  ]);

  assert.deepEqual((await db.doc('users/notif-e2-a').get()).data().expo_push_tokens, [liveA]);
  assert.deepEqual((await db.doc('users/notif-e2-b').get()).data().expo_push_tokens, []);
  assert.deepEqual((await db.doc('users/notif-e2-c').get()).data().expo_push_tokens, [liveC]);
});

test('E2: after cleanup, a new chat message produces no push request addressed to the removed token', async () => {
  assert.equal(typeof handlers.sendPushMessages, 'function', 'functions/index.js must export sendPushMessages');
  const dead = token('e2-chat-dead');
  const live = token('e2-chat-live');
  await seedUser('notif-e2-author', 'Davi Author', [token('e2-chat-author')]);
  await seedUser('notif-e2-recipient', 'Eva Recipient', [dead, live]);
  await seedChat('notif-e2-group', 'group', [['notif-e2-author', 'Davi Author'], ['notif-e2-recipient', 'Eva Recipient']]);
  recorder.deadTokens = new Set([dead]);

  await handlers.sendPushMessages([{ to: dead, title: 'T', body: 'B' }]);
  assert.deepEqual((await db.doc('users/notif-e2-recipient').get()).data().expo_push_tokens, [live]);

  recorder.requests = [];
  await sendChatMessage('notif-e2-group', 'notif-e2-msg', 'notif-e2-author', 'Davi Author', 'Hello after cleanup');
  const tokens = recordedTokens();
  assert.ok(tokens.includes(live), 'the remaining device still receives the push');
  assert.ok(!tokens.includes(dead), 'no push request is addressed to the removed token');
});

// ---------------------------------------------------------------------------
// E3: push service errors are logged, never thrown, never retried
// ---------------------------------------------------------------------------
test('E3: a 500 response is logged without throwing and nothing is sent twice', async () => {
  assert.equal(typeof handlers.sendPushMessages, 'function', 'functions/index.js must export sendPushMessages');
  recorder.mode = '500';
  const messages = Array.from({ length: 150 }, (_, i) => ({ to: token(`e3-500-${i}`), title: 'T', body: 'B' }));

  const { written } = await captureOutput(() => handlers.sendPushMessages(messages));

  assert.ok(written.length > 0, 'the failure must be logged');
  assert.ok(recorder.requests.length >= 2, 'each chunk is attempted');
  const tokens = recordedTokens();
  assert.equal(new Set(tokens).size, tokens.length, 'no message is sent twice');
  assert.equal(tokens.length, messages.length);
});

test('E3: an unreachable push service is logged without throwing and nothing is sent twice', async () => {
  assert.equal(typeof handlers.sendPushMessages, 'function', 'functions/index.js must export sendPushMessages');
  recorder.mode = 'reset';
  const messages = [{ to: token('e3-reset-1'), title: 'T', body: 'B' }, { to: token('e3-reset-2'), title: 'T', body: 'B' }];

  const { written } = await captureOutput(() => handlers.sendPushMessages(messages));

  assert.ok(written.length > 0, 'the failure must be logged');
  assert.equal(recorder.requests.length, 1, 'the failed request is not retried');
  assert.deepEqual(recordedTokens().sort(), messages.map((m) => m.to).sort());
});

test('E3: when the push service fails, notifyNewChatMessage does not throw, keeps the message and pushes it once', async () => {
  assert.equal(typeof handlers.sendPushMessages, 'function', 'functions/index.js must export sendPushMessages');
  const recipientToken = token('e3-chat-recipient');
  await seedUser('notif-e3-author', 'Fabio Author', [token('e3-chat-author')]);
  await seedUser('notif-e3-recipient', 'Gabi Recipient', [recipientToken]);
  const chatId = 'notif-e3-author_notif-e3-recipient';
  await seedChat(chatId, 'direct', [['notif-e3-author', 'Fabio Author'], ['notif-e3-recipient', 'Gabi Recipient']]);
  recorder.mode = '500';

  const { written } = await captureOutput(() => sendChatMessage(chatId, 'notif-e3-msg', 'notif-e3-author', 'Fabio Author', 'Message while push is down'));

  assert.ok(written.length > 0, 'the failure must be logged');
  assert.ok((await db.doc(`chats/${chatId}/chat_messages/notif-e3-msg`).get()).exists, 'the message is still saved');
  assert.deepEqual(recordedTokens().filter((t) => t === recipientToken), [recipientToken], 'pushed exactly once, not retried');
});

// ---------------------------------------------------------------------------
// notifyNewChatMessage goes through sendPushMessages
// ---------------------------------------------------------------------------
test('notifyNewChatMessage sends through sendPushMessages: EXPO_PUSH_URL, chunks of at most 100, no Authorization header', async () => {
  const recipientTokens = Array.from({ length: 150 }, (_, i) => token(`via-helper-${i}`));
  await seedUser('notif-helper-author', 'Hugo Author', [token('via-helper-author')]);
  await seedUser('notif-helper-recipient', 'Iris Recipient', recipientTokens);
  const chatId = 'notif-helper-author_notif-helper-recipient';
  await seedChat(chatId, 'direct', [['notif-helper-author', 'Hugo Author'], ['notif-helper-recipient', 'Iris Recipient']]);

  await sendChatMessage(chatId, 'notif-helper-msg', 'notif-helper-author', 'Hugo Author', 'Hi there');

  assert.ok(recorder.requests.length >= 2, `expected the push to reach EXPO_PUSH_URL in at least 2 chunks, got ${recorder.requests.length} requests`);
  for (const request of recorder.requests) {
    assert.equal(request.headers.authorization, undefined, 'no Authorization header may be sent');
    assert.ok(messagesOf(request).length <= 100, `request carried ${messagesOf(request).length} messages`);
  }
  assert.deepEqual(recordedTokens().sort(), [...recipientTokens].sort());
});

// ===========================================================================
// T6: notifyNewChatMessage with mute, toggle, cut, channel and payload
// (spec 005: AC2 server side, AC4, AC6, AC7, AC17, E1, E4, E5, E9, E13; plan D2, D5)
// ===========================================================================

// Profile with optional D2 fields. `tokens === undefined` leaves `expo_push_tokens` out.
async function seedProfile(uid, fullName, { tokens, avatarUrl = null, settings, muted } = {}) {
  const data = { fullName, avatarUrl, isActive: true };
  if (tokens !== undefined) data.expo_push_tokens = tokens;
  if (settings !== undefined) data.notification_settings = settings;
  if (muted !== undefined) data.muted_chat_ids = muted;
  await db.doc(`users/${uid}`).set(data);
}

// Chat whose participant snapshots carry avatars (DBDD §3.8).
async function seedChatWithAvatars(chatId, type, members) {
  await seedChat(chatId, type, members.map(([uid, fullName]) => [uid, fullName]));
  const participants = Object.fromEntries(members.map(([uid, fullName, avatarUrl]) => [uid, { full_name: fullName, avatar_url: avatarUrl ?? null }]));
  await db.doc(`chats/${chatId}`).update({ participants });
}

function createdEvent(chatId, messageId, snapshot) {
  return {
    params: { chatId, messageId },
    data: snapshot,
    document: `chats/${chatId}/chat_messages/${messageId}`,
    database: databaseId,
    id: `event-${messageId}`,
    type: 'google.cloud.firestore.document.v1.created',
    time: new Date().toISOString(),
  };
}

// Sends a text message the way the app does (DBDD §4.8 rule 8: one batch that
// creates the message and increments unread_counts for every member except the
// author), then runs notifyNewChatMessage with a fake v2 event.
async function sendTextLikeApp(chatId, messageId, author, fullName, text, avatarUrl = null) {
  const chatRef = db.doc(`chats/${chatId}`);
  const ref = db.doc(`chats/${chatId}/chat_messages/${messageId}`);
  const chat = (await chatRef.get()).data();
  const now = new Date();
  const batch = db.batch();
  batch.set(ref, {
    chat_id: chatId, type: 'text', author_id: author,
    author_snapshot: { full_name: fullName, avatar_url: avatarUrl },
    message: text, system_event: null, is_deleted: false,
    created_at: now, updated_at: now,
  });
  const update = {
    last_message: { message_id: messageId, author_id: author, message: text.slice(0, 200), created_at: now, is_deleted: false },
    last_message_at: now, updated_at: now,
  };
  for (const uid of chat.user_ids) {
    if (uid !== author) update[`unread_counts.${uid}`] = FieldValue.increment(1);
  }
  batch.update(chatRef, update);
  await batch.commit();
  return handlers.notifyNewChatMessage.run(createdEvent(chatId, messageId, await ref.get()));
}

const { FieldValue } = require('firebase-admin/firestore');
const unreadOf = async (chatId, uid) => (await db.doc(`chats/${chatId}`).get()).data().unread_counts[uid];

// ---------------------------------------------------------------------------
// E13 / A5 / D5 cut: truncateBody
// ---------------------------------------------------------------------------
test('E13: truncateBody is exported and leaves a text of at most 150 characters unchanged', () => {
  assert.equal(typeof handlers.truncateBody, 'function', 'functions/index.js must export truncateBody');
  assert.equal(handlers.truncateBody('Oi, tudo bem?'), 'Oi, tudo bem?');
  const exactly150 = 'a'.repeat(150);
  assert.equal(handlers.truncateBody(exactly150), exactly150);
});

test('E13: truncateBody cuts a text longer than 150 characters to the first 149 plus "…" (150 in total)', () => {
  assert.equal(typeof handlers.truncateBody, 'function', 'functions/index.js must export truncateBody');
  const long = 'x'.repeat(100) + 'y'.repeat(100);
  const cut = handlers.truncateBody(long);
  assert.equal(cut, long.slice(0, 149) + '…');
  assert.equal(cut.length, 150);
  const just151 = 'b'.repeat(151);
  assert.equal(handlers.truncateBody(just151), 'b'.repeat(149) + '…');
});

test('E13: truncateBody measures the trimmed text, so surrounding spaces do not trigger a cut', () => {
  assert.equal(typeof handlers.truncateBody, 'function', 'functions/index.js must export truncateBody');
  const padded = `   ${'c'.repeat(150)}   `;
  const result = handlers.truncateBody(padded);
  assert.ok(!result.endsWith('…'), `a 150-character trimmed text must not be cut, got ${JSON.stringify(result)}`);
  assert.equal(result.trim(), 'c'.repeat(150));
});

// ---------------------------------------------------------------------------
// AC4: direct chat, payload exactly as D5
// ---------------------------------------------------------------------------
test('AC4: a direct text message sends exactly one D5 chat payload per recipient device and none to the author', async () => {
  const authorAvatar = 'https://example.com/t6-ana.png';
  const recipientTokens = [token('t6-ac4-b-phone')];
  await seedProfile('t6-ac4-a', 'Ana Autora', { tokens: [token('t6-ac4-a-phone')], avatarUrl: authorAvatar });
  await seedProfile('t6-ac4-b', 'Bruno Leitor', { tokens: recipientTokens });
  const chatId = 't6-ac4-a_t6-ac4-b';
  await seedChatWithAvatars(chatId, 'direct', [['t6-ac4-a', 'Ana Autora', authorAvatar], ['t6-ac4-b', 'Bruno Leitor']]);

  await sendTextLikeApp(chatId, 't6-ac4-msg', 't6-ac4-a', 'Ana Autora', 'Oi Bruno, chegou?', authorAvatar);

  assert.deepEqual(recordedMessages(), [{
    to: recipientTokens[0],
    channelId: 'chat',
    title: 'Ana Autora',
    body: 'Oi Bruno, chegou?',
    sound: 'default',
    priority: 'high',
    data: { type: 'chat', chatId, chatType: 'direct', userId: 't6-ac4-a', name: 'Ana Autora', avatarUrl: authorAvatar },
  }]);
});

test('AC4: the title falls back to "Nova mensagem" when the author has no full name', async () => {
  await seedProfile('t6-fb-a', null, { tokens: [token('t6-fb-a-phone')] });
  await seedProfile('t6-fb-b', 'Bia Fallback', { tokens: [token('t6-fb-b-phone')] });
  const chatId = 't6-fb-a_t6-fb-b';
  await seedChatWithAvatars(chatId, 'direct', [['t6-fb-a', null], ['t6-fb-b', 'Bia Fallback']]);

  await sendTextLikeApp(chatId, 't6-fb-msg', 't6-fb-a', null, 'Sem nome');

  const messages = recordedMessages();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, token('t6-fb-b-phone'));
  assert.equal(messages[0].title, 'Nova mensagem');
});

// ---------------------------------------------------------------------------
// E13: the pushed body is cut by truncateBody
// ---------------------------------------------------------------------------
test('E13: a chat message longer than 150 characters is pushed with the body cut by truncateBody', async () => {
  await seedProfile('t6-e13-a', 'Caio Longo', { tokens: [token('t6-e13-a-phone')] });
  await seedProfile('t6-e13-b', 'Duda Leitora', { tokens: [token('t6-e13-b-phone')] });
  const chatId = 't6-e13-a_t6-e13-b';
  await seedChatWithAvatars(chatId, 'direct', [['t6-e13-a', 'Caio Longo'], ['t6-e13-b', 'Duda Leitora']]);
  const text = 'Mensagem longa '.repeat(20); // 300 characters

  await sendTextLikeApp(chatId, 't6-e13-msg', 't6-e13-a', 'Caio Longo', text);

  const messages = recordedMessages();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].body, text.slice(0, 149) + '…');
  assert.equal(messages[0].body.length, 150);
  if (typeof handlers.truncateBody === 'function') assert.equal(messages[0].body, handlers.truncateBody(text));
});

// ---------------------------------------------------------------------------
// AC17: group chat
// ---------------------------------------------------------------------------
test('AC17: a group text message sends one D5 payload per device of every other member and none to the author', async () => {
  const bTokens = [token('t6-ac17-b-phone'), token('t6-ac17-b-tablet')];
  const cTokens = [token('t6-ac17-c-phone')];
  await seedProfile('t6-ac17-a', 'Ana Grupo', { tokens: [token('t6-ac17-a-phone')] });
  await seedProfile('t6-ac17-b', 'Bia Grupo', { tokens: bTokens });
  await seedProfile('t6-ac17-c', 'Caio Grupo', { tokens: cTokens });
  const chatId = 't6-ac17-group';
  await seedChatWithAvatars(chatId, 'group', [['t6-ac17-a', 'Ana Grupo'], ['t6-ac17-b', 'Bia Grupo'], ['t6-ac17-c', 'Caio Grupo']]);

  await sendTextLikeApp(chatId, 't6-ac17-msg', 't6-ac17-a', 'Ana Grupo', 'Bom dia, grupo');

  const messages = recordedMessages();
  assert.deepEqual(messages.map((m) => m.to).sort(), [...bTokens, ...cTokens].sort(), 'exactly one push per device of B and C, none to A');
  for (const message of messages) {
    assert.deepEqual(message, {
      to: message.to,
      channelId: 'chat',
      title: 'Ana Grupo',
      body: 'Bom dia, grupo',
      sound: 'default',
      priority: 'high',
      data: { type: 'chat', chatId, chatType: 'group', userId: 't6-ac17-a', name: 'Ana Grupo', avatarUrl: null },
    });
  }
});

// ---------------------------------------------------------------------------
// E9: two devices of one recipient
// ---------------------------------------------------------------------------
test('E9: both devices of the same recipient receive the push', async () => {
  const bTokens = [token('t6-e9-b-phone'), token('t6-e9-b-tablet')];
  await seedProfile('t6-e9-a', 'Ana Dois', { tokens: [token('t6-e9-a-phone')] });
  await seedProfile('t6-e9-b', 'Bia Dois', { tokens: bTokens });
  const chatId = 't6-e9-a_t6-e9-b';
  await seedChatWithAvatars(chatId, 'direct', [['t6-e9-a', 'Ana Dois'], ['t6-e9-b', 'Bia Dois']]);

  await sendTextLikeApp(chatId, 't6-e9-msg', 't6-e9-a', 'Ana Dois', 'Para os dois aparelhos');

  assert.deepEqual(recordedTokens().sort(), [...bTokens].sort());
  for (const message of recordedMessages()) assert.equal(message.channelId, 'chat');
});

// ---------------------------------------------------------------------------
// AC6: muted chat
// ---------------------------------------------------------------------------
test('AC6: a recipient with the chat in muted_chat_ids gets no push, and the chat unread count still increments', async () => {
  const bToken = token('t6-ac6-b-phone');
  const cToken = token('t6-ac6-c-phone');
  const chatId = 't6-ac6-group';
  await seedProfile('t6-ac6-a', 'Ana Mute', { tokens: [token('t6-ac6-a-phone')] });
  await seedProfile('t6-ac6-b', 'Bia Mute', { tokens: [bToken], muted: [chatId] });
  await seedProfile('t6-ac6-c', 'Caio Mute', { tokens: [cToken], muted: ['t6-ac6-other-chat'] });
  await seedChatWithAvatars(chatId, 'group', [['t6-ac6-a', 'Ana Mute'], ['t6-ac6-b', 'Bia Mute'], ['t6-ac6-c', 'Caio Mute']]);

  await sendTextLikeApp(chatId, 't6-ac6-msg', 't6-ac6-a', 'Ana Mute', 'Alguem ai?');

  const tokens = recordedTokens();
  assert.ok(!tokens.includes(bToken), 'no push to the member who muted this chat');
  assert.deepEqual(tokens, [cToken], 'a member who muted only another chat still gets the push');
  assert.equal(await unreadOf(chatId, 't6-ac6-b'), 1, 'unread count of the muted member still increments');
});

test('AC6: muting a direct chat stops its push to that recipient, and the unread count still increments', async () => {
  const chatId = 't6-ac6d-a_t6-ac6d-b';
  await seedProfile('t6-ac6d-a', 'Ana Direct', { tokens: [token('t6-ac6d-a-phone')] });
  await seedProfile('t6-ac6d-b', 'Bia Direct', { tokens: [token('t6-ac6d-b-phone')], muted: [chatId] });
  await seedChatWithAvatars(chatId, 'direct', [['t6-ac6d-a', 'Ana Direct'], ['t6-ac6d-b', 'Bia Direct']]);

  await sendTextLikeApp(chatId, 't6-ac6d-msg', 't6-ac6d-a', 'Ana Direct', 'Silenciado?');

  assert.deepEqual(recordedTokens(), [], 'no push request is addressed to the muted recipient');
  assert.equal(await unreadOf(chatId, 't6-ac6d-b'), 1);
});

// ---------------------------------------------------------------------------
// AC7: chat notifications turned off
// ---------------------------------------------------------------------------
test('AC7: a recipient with notification_settings.chat == false gets no push, and the chat unread count still increments', async () => {
  const bToken = token('t6-ac7-b-phone');
  const cToken = token('t6-ac7-c-phone');
  const chatId = 't6-ac7-group';
  await seedProfile('t6-ac7-a', 'Ana Off', { tokens: [token('t6-ac7-a-phone')] });
  await seedProfile('t6-ac7-b', 'Bia Off', { tokens: [bToken], settings: { chat: false, forum: true } });
  await seedProfile('t6-ac7-c', 'Caio On', { tokens: [cToken], settings: { chat: true, forum: false } });
  await seedChatWithAvatars(chatId, 'group', [['t6-ac7-a', 'Ana Off'], ['t6-ac7-b', 'Bia Off'], ['t6-ac7-c', 'Caio On']]);

  await sendTextLikeApp(chatId, 't6-ac7-msg', 't6-ac7-a', 'Ana Off', 'Notificacao desligada');

  const tokens = recordedTokens();
  assert.ok(!tokens.includes(bToken), 'no push to the member with chat notifications off');
  assert.deepEqual(tokens, [cToken], 'turning only forum off does not stop chat pushes');
  assert.equal(await unreadOf(chatId, 't6-ac7-b'), 1, 'the message still counts as unread');
});

test('AC7 / A4: a missing notification_settings field or missing chat key means chat notifications are on', async () => {
  const bToken = token('t6-a4-b-phone');
  const cToken = token('t6-a4-c-phone');
  await seedProfile('t6-a4-a', 'Ana Default', { tokens: [token('t6-a4-a-phone')] });
  await seedProfile('t6-a4-b', 'Bia Default', { tokens: [bToken] });
  await seedProfile('t6-a4-c', 'Caio Partial', { tokens: [cToken], settings: { forum: false } });
  const chatId = 't6-a4-group';
  await seedChatWithAvatars(chatId, 'group', [['t6-a4-a', 'Ana Default'], ['t6-a4-b', 'Bia Default'], ['t6-a4-c', 'Caio Partial']]);

  await sendTextLikeApp(chatId, 't6-a4-msg', 't6-a4-a', 'Ana Default', 'Padrao ligado');

  assert.deepEqual(recordedTokens().sort(), [bToken, cToken].sort());
});

// ---------------------------------------------------------------------------
// E1 / AC2 (server side): recipients without tokens
// ---------------------------------------------------------------------------
test('E1: a recipient with no expo_push_tokens field gets no push request, and the unread count still increments', async () => {
  const chatId = 't6-e1-a_t6-e1-b';
  await seedProfile('t6-e1-a', 'Ana Sem', { tokens: [token('t6-e1-a-phone')] });
  await seedProfile('t6-e1-b', 'Bia Sem'); // never allowed notifications
  await seedChatWithAvatars(chatId, 'direct', [['t6-e1-a', 'Ana Sem'], ['t6-e1-b', 'Bia Sem']]);

  await sendTextLikeApp(chatId, 't6-e1-msg', 't6-e1-a', 'Ana Sem', 'Ninguem recebe');

  assert.equal(recorder.requests.length, 0, 'no push request is sent at all');
  assert.equal(await unreadOf(chatId, 't6-e1-b'), 1);
});

test('E1: in a group, only members with registered devices get a push', async () => {
  const cToken = token('t6-e1g-c-phone');
  await seedProfile('t6-e1g-a', 'Ana Grupo Sem', { tokens: [token('t6-e1g-a-phone')] });
  await seedProfile('t6-e1g-b', 'Bia Grupo Sem', { tokens: [] });
  await seedProfile('t6-e1g-c', 'Caio Grupo Com', { tokens: [cToken] });
  const chatId = 't6-e1g-group';
  await seedChatWithAvatars(chatId, 'group', [['t6-e1g-a', 'Ana Grupo Sem'], ['t6-e1g-b', 'Bia Grupo Sem'], ['t6-e1g-c', 'Caio Grupo Com']]);

  await sendTextLikeApp(chatId, 't6-e1g-msg', 't6-e1g-a', 'Ana Grupo Sem', 'So o Caio');

  assert.deepEqual(recordedTokens(), [cToken]);
});

test('AC2 (server side): after logout empties the recipient tokens, a direct message produces no push request', async () => {
  const chatId = 't6-ac2-a_t6-ac2-b';
  await seedProfile('t6-ac2-a', 'Ana Logout', { tokens: [token('t6-ac2-a-phone')] });
  await seedProfile('t6-ac2-b', 'Bia Logout', { tokens: [] }); // token removed on logout (D9)
  await seedChatWithAvatars(chatId, 'direct', [['t6-ac2-a', 'Ana Logout'], ['t6-ac2-b', 'Bia Logout']]);

  await sendTextLikeApp(chatId, 't6-ac2-msg', 't6-ac2-a', 'Ana Logout', 'Depois do logout');

  assert.equal(recorder.requests.length, 0);
});

test('AC2 (server side) / E9: after logout on one of two devices, only the remaining device gets the push', async () => {
  const loggedOut = token('t6-ac2e9-b-phone');
  const remaining = token('t6-ac2e9-b-tablet');
  const chatId = 't6-ac2e9-a_t6-ac2e9-b';
  await seedProfile('t6-ac2e9-a', 'Ana Dois Aparelhos', { tokens: [token('t6-ac2e9-a-phone')] });
  await seedProfile('t6-ac2e9-b', 'Bia Dois Aparelhos', { tokens: [loggedOut, remaining] });
  await seedChatWithAvatars(chatId, 'direct', [['t6-ac2e9-a', 'Ana Dois Aparelhos'], ['t6-ac2e9-b', 'Bia Dois Aparelhos']]);
  // Logout on the phone removes its token (D9).
  await db.doc('users/t6-ac2e9-b').update({ expo_push_tokens: FieldValue.arrayRemove(loggedOut) });

  await sendTextLikeApp(chatId, 't6-ac2e9-msg', 't6-ac2e9-a', 'Ana Dois Aparelhos', 'Ainda logada no tablet');

  assert.deepEqual(recordedTokens(), [remaining]);
});

// ---------------------------------------------------------------------------
// E5: system messages
// ---------------------------------------------------------------------------
test('E5: a system message in a chat produces no push request', async () => {
  await seedProfile('t6-e5-a', 'Ana Admin', { tokens: [token('t6-e5-a-phone')] });
  await seedProfile('t6-e5-b', 'Bia Membro', { tokens: [token('t6-e5-b-phone')] });
  await seedProfile('t6-e5-c', 'Caio Novo', { tokens: [token('t6-e5-c-phone')] });
  const chatId = 't6-e5-group';
  await seedChatWithAvatars(chatId, 'group', [['t6-e5-a', 'Ana Admin'], ['t6-e5-b', 'Bia Membro'], ['t6-e5-c', 'Caio Novo']]);
  const ref = db.doc(`chats/${chatId}/chat_messages/t6-e5-msg`);
  await ref.set({
    chat_id: chatId, type: 'system', author_id: null, author_snapshot: null, message: null,
    system_event: { kind: 'member_added', actor_id: 't6-e5-a', target_ids: ['t6-e5-c'] },
    is_deleted: false, created_at: new Date(), updated_at: new Date(),
  });

  await handlers.notifyNewChatMessage.run(createdEvent(chatId, 't6-e5-msg', await ref.get()));

  assert.equal(recorder.requests.length, 0);
});

// ---------------------------------------------------------------------------
// E4: edits and soft deletes
// ---------------------------------------------------------------------------
test('E4: chat messages only trigger on create, so edits and soft deletes send no push', async () => {
  const chatMessageTriggers = Object.entries(handlers)
    .filter(([, fn]) => fn && fn.__endpoint && fn.__endpoint.eventTrigger)
    .filter(([, fn]) => {
      const document = fn.__endpoint.eventTrigger.eventFilterPathPatterns?.document
        ?? fn.__endpoint.eventTrigger.eventFilters?.document;
      return typeof document === 'string' && /^chats\/[^/]+\/chat_messages\/[^/]+$/.test(document);
    });
  assert.ok(chatMessageTriggers.some(([name]) => name === 'notifyNewChatMessage'), 'notifyNewChatMessage must trigger on chat messages');
  for (const [name, fn] of chatMessageTriggers) {
    assert.match(fn.__endpoint.eventTrigger.eventType, /\.created(\.withauthcontext)?$/,
      `${name} on chat messages must be create-only, got ${fn.__endpoint.eventTrigger.eventType}`);
  }
  assert.equal(handlers.notifyNewChatMessage.__endpoint.eventTrigger.eventFilters?.database, databaseId);

  // Behaviour: the push is sent once on create; editing and soft-deleting afterwards adds nothing.
  await seedProfile('t6-e4-a', 'Ana Edita', { tokens: [token('t6-e4-a-phone')] });
  await seedProfile('t6-e4-b', 'Bia Edita', { tokens: [token('t6-e4-b-phone')] });
  const chatId = 't6-e4-a_t6-e4-b';
  await seedChatWithAvatars(chatId, 'direct', [['t6-e4-a', 'Ana Edita'], ['t6-e4-b', 'Bia Edita']]);
  await sendTextLikeApp(chatId, 't6-e4-msg', 't6-e4-a', 'Ana Edita', 'Texto original');
  assert.equal(recordedMessages().length, 1);
  const ref = db.doc(`chats/${chatId}/chat_messages/t6-e4-msg`);
  await ref.update({ message: 'Texto editado', updated_at: new Date() });
  await ref.update({ is_deleted: true, updated_at: new Date() });
  assert.equal(recordedMessages().length, 1, 'no new push after edit or soft delete');
});

// ===========================================================================
// T7: onUserTokensChanged, a token belongs to one account
// (spec 005: E10; plan D7)
// ===========================================================================

// Applies `update` to users/{uid} and runs onUserTokensChanged with a fake v2
// "updated" event whose data is the before/after change (plan R7 pattern).
async function updateUserAndTrigger(uid, update) {
  assert.equal(typeof handlers.onUserTokensChanged?.run, 'function', 'functions/index.js must export onUserTokensChanged');
  const ref = db.doc(`users/${uid}`);
  const before = await ref.get();
  await ref.update(update);
  const afterSnap = await ref.get();
  const event = {
    params: { userId: uid },
    data: { before, after: afterSnap },
    document: `users/${uid}`,
    database: databaseId,
    id: `event-users-${uid}-${Date.now()}`,
    type: 'google.cloud.firestore.document.v1.updated',
    time: new Date().toISOString(),
  };
  return handlers.onUserTokensChanged.run(event);
}

const tokensOf = async (uid) => (await db.doc(`users/${uid}`).get()).data().expo_push_tokens;

test('D7: onUserTokensChanged triggers on updates of users/{userId} in database app-db', () => {
  const fn = handlers.onUserTokensChanged;
  assert.ok(fn && fn.__endpoint && fn.__endpoint.eventTrigger, 'functions/index.js must export onUserTokensChanged as a Firestore trigger');
  const trigger = fn.__endpoint.eventTrigger;
  const document = trigger.eventFilterPathPatterns?.document ?? trigger.eventFilters?.document;
  assert.equal(document, 'users/{userId}');
  assert.match(trigger.eventType, /\.updated(\.withauthcontext)?$/, `expected an update trigger, got ${trigger.eventType}`);
  assert.equal(trigger.eventFilters?.database, databaseId);
});

test('E10: adding token X to user B removes X from user A, and a message to A produces no push request for X', async () => {
  const shared = token('t7-e10-shared-device');
  const bOther = token('t7-e10-b-tablet');
  await seedProfile('t7-e10-a', 'Ana Primeira', { tokens: [shared] });
  await seedProfile('t7-e10-b', 'Bia Segunda', { tokens: [bOther] });
  await seedProfile('t7-e10-c', 'Caio Remetente', { tokens: [token('t7-e10-c-phone')] });

  // B signs in on the device A used before; the app adds the device token to B.
  await updateUserAndTrigger('t7-e10-b', { expo_push_tokens: FieldValue.arrayUnion(shared) });

  assert.ok(!(await tokensOf('t7-e10-a')).includes(shared), 'A no longer holds X');
  assert.deepEqual([...(await tokensOf('t7-e10-b'))].sort(), [bOther, shared].sort(), 'B keeps X and its other tokens');

  // A message to A must not reach the shared device.
  const chatId = 't7-e10-a_t7-e10-c';
  await seedChatWithAvatars(chatId, 'direct', [['t7-e10-a', 'Ana Primeira'], ['t7-e10-c', 'Caio Remetente']]);
  await sendTextLikeApp(chatId, 't7-e10-msg-a', 't7-e10-c', 'Caio Remetente', 'Para a Ana');
  assert.ok(!recordedTokens().includes(shared), 'no push request for X when messaging A');
});

test('E10: after the switch, a message to B (the account now signed in) is pushed to X', async () => {
  const shared = token('t7-e10b-shared-device');
  await seedProfile('t7-e10b-a', 'Ana Antes', { tokens: [shared] });
  await seedProfile('t7-e10b-b', 'Bia Depois', { tokens: [] });
  await seedProfile('t7-e10b-c', 'Caio Envia', { tokens: [token('t7-e10b-c-phone')] });

  await updateUserAndTrigger('t7-e10b-b', { expo_push_tokens: FieldValue.arrayUnion(shared) });

  const chatId = 't7-e10b-group';
  await seedChatWithAvatars(chatId, 'group', [['t7-e10b-a', 'Ana Antes'], ['t7-e10b-b', 'Bia Depois'], ['t7-e10b-c', 'Caio Envia']]);
  await sendTextLikeApp(chatId, 't7-e10b-msg', 't7-e10b-c', 'Caio Envia', 'Para o grupo');
  assert.deepEqual(recordedTokens(), [shared], 'the shared device receives exactly one push, as B');
});

test('E10: the new token is removed from every other profile that holds it, and only that token', async () => {
  const shared = token('t7-multi-shared');
  const aOther = token('t7-multi-a-phone');
  const cOther = token('t7-multi-c-phone');
  const dOnly = token('t7-multi-d-phone');
  await seedProfile('t7-multi-a', 'Ana Multi', { tokens: [shared, aOther] });
  await seedProfile('t7-multi-c', 'Caio Multi', { tokens: [cOther, shared] });
  await seedProfile('t7-multi-d', 'Duda Multi', { tokens: [dOnly] });
  await seedProfile('t7-multi-b', 'Bia Multi', { tokens: [] });

  await updateUserAndTrigger('t7-multi-b', { expo_push_tokens: FieldValue.arrayUnion(shared) });

  assert.deepEqual(await tokensOf('t7-multi-a'), [aOther]);
  assert.deepEqual(await tokensOf('t7-multi-c'), [cOther]);
  assert.deepEqual(await tokensOf('t7-multi-d'), [dOnly]);
  assert.deepEqual(await tokensOf('t7-multi-b'), [shared]);
});

test('D7: an update that adds no new token removes nothing from other profiles', async () => {
  const kept = token('t7-noop-shared');
  await seedProfile('t7-noop-a', 'Ana Noop', { tokens: [kept] });
  await seedProfile('t7-noop-b', 'Bia Noop', { tokens: [kept] });

  await updateUserAndTrigger('t7-noop-b', { fullName: 'Bia Renomeada' });

  assert.deepEqual(await tokensOf('t7-noop-a'), [kept], 'A keeps its token when B adds nothing new');
  assert.deepEqual(await tokensOf('t7-noop-b'), [kept]);
});

// ===========================================================================
// T10: notifyNewForumReply, pushes and unread counters for topic followers
// (spec 005: AC10, AC12 server side, E1, E6, E12; plan D2, D3, D5;
//  grouping field from T3: `threadId: topicId`, user decision 2026-12-03)
// ===========================================================================

const { Query, Timestamp } = require('firebase-admin/firestore');

// Topic per DBDD §3.5.
async function seedTopic(topicId, authorId, authorName, title, { isDeleted = false } = {}) {
  await db.recursiveDelete(db.doc(`forum_topics/${topicId}`));
  const now = new Date();
  await db.doc(`forum_topics/${topicId}`).set({
    author_id: authorId,
    author_snapshot: { full_name: authorName, avatar_url: null },
    title, content: 'Conteudo inicial do topico',
    region: 'SP', city: 'São Paulo', city_normalized: 'sao paulo',
    upvotes_count: 0, downvotes_count: 0, net_votes: 0, replies_count: 0,
    last_reply_at: now, is_pinned: false, is_locked: false, is_deleted: isDeleted,
    created_at: now, updated_at: now,
  });
}

// Follower per plan "Data models and interfaces" (D3), as the app creates it.
async function seedFollower(topicId, uid, topicTitle, { unread = 0 } = {}) {
  await db.doc(`forum_topics/${topicId}/followers/${uid}`).set({
    user_id: uid, topic_id: topicId, topic_title: topicTitle,
    followed_at: new Date(), unread_replies: unread,
    last_reply_at: null, last_reply_author_name: null,
  });
}

function forumCreatedEvent(topicId, messageId, snapshot) {
  return {
    params: { topicId, messageId },
    data: snapshot,
    document: `forum_topics/${topicId}/messages/${messageId}`,
    database: databaseId,
    id: `event-${topicId}-${messageId}`,
    type: 'google.cloud.firestore.document.v1.created',
    time: new Date().toISOString(),
  };
}

// Writes a reply per DBDD §3.6 and runs notifyNewForumReply with a fake v2 event.
async function postReply(topicId, messageId, authorId, authorName, content) {
  assert.equal(typeof handlers.notifyNewForumReply?.run, 'function', 'functions/index.js must export notifyNewForumReply');
  const ref = db.doc(`forum_topics/${topicId}/messages/${messageId}`);
  const now = new Date();
  await ref.set({
    topic_id: topicId, author_id: authorId,
    author_snapshot: { full_name: authorName, avatar_url: null },
    content, upvotes_count: 0, downvotes_count: 0, net_votes: 0,
    is_deleted: false, created_at: now, updated_at: now,
  });
  return handlers.notifyNewForumReply.run(forumCreatedEvent(topicId, messageId, await ref.get()));
}

const followerOf = async (topicId, uid) => (await db.doc(`forum_topics/${topicId}/followers/${uid}`).get()).data();

const forumPayload = (to, topicId, messageId, title, body) => ({
  to, channelId: 'forum', title, body, sound: 'default', priority: 'high',
  threadId: topicId,
  data: { type: 'forum', topicId, messageId },
});

// ---------------------------------------------------------------------------
// Trigger definition (brief: onDocumentCreated on forum messages, app-db)
// ---------------------------------------------------------------------------
test('T10: notifyNewForumReply triggers on creation of forum_topics/{topicId}/messages/{messageId} in database app-db', () => {
  const fn = handlers.notifyNewForumReply;
  assert.ok(fn && fn.__endpoint && fn.__endpoint.eventTrigger, 'functions/index.js must export notifyNewForumReply as a Firestore trigger');
  const trigger = fn.__endpoint.eventTrigger;
  const document = trigger.eventFilterPathPatterns?.document ?? trigger.eventFilters?.document;
  assert.equal(document, 'forum_topics/{topicId}/messages/{messageId}');
  assert.match(trigger.eventType, /\.created(\.withauthcontext)?$/, `expected a create trigger, got ${trigger.eventType}`);
  assert.equal(trigger.eventFilters?.database, databaseId);
});

// ---------------------------------------------------------------------------
// AC10: one push per device of each follower except the reply author
// ---------------------------------------------------------------------------
test('AC10: a reply by follower F1 (not the topic author) pushes one D5 forum payload per device of every other follower and none to F1', async () => {
  const topicId = 't10-ac10-topic';
  const title = 'Buraco na Rua das Flores';
  const ownerTokens = [token('t10-ac10-owner-phone')];
  const f2Tokens = [token('t10-ac10-f2-phone'), token('t10-ac10-f2-tablet')];
  await seedProfile('t10-ac10-owner', 'Olga Dona', { tokens: ownerTokens });
  await seedProfile('t10-ac10-f1', 'Fabio Um', { tokens: [token('t10-ac10-f1-phone')] });
  await seedProfile('t10-ac10-f2', 'Flavia Dois', { tokens: f2Tokens });
  await seedProfile('t10-ac10-stranger', 'Sergio Fora', { tokens: [token('t10-ac10-stranger-phone')] });
  await seedTopic(topicId, 't10-ac10-owner', 'Olga Dona', title);
  for (const uid of ['t10-ac10-owner', 't10-ac10-f1', 't10-ac10-f2']) await seedFollower(topicId, uid, title);

  await postReply(topicId, 't10-ac10-msg', 't10-ac10-f1', 'Fabio Um', 'Ja liguei para a prefeitura');

  const messages = recordedMessages();
  assert.deepEqual(messages.map((m) => m.to).sort(), [...ownerTokens, ...f2Tokens].sort(),
    'exactly one push per device of the topic author and F2; none to F1 or to a non-follower');
  for (const message of messages) {
    assert.deepEqual(message, forumPayload(message.to, topicId, 't10-ac10-msg', title, 'Fabio Um: Ja liguei para a prefeitura'));
  }
});

test('AC10: when the reply author is the topic author, every other follower is pushed and the author is not', async () => {
  const topicId = 't10-ac10a-topic';
  const title = 'Feira de domingo cancelada?';
  const f2Tokens = [token('t10-ac10a-f2-phone')];
  const f3Tokens = [token('t10-ac10a-f3-phone')];
  await seedProfile('t10-ac10a-owner', 'Otavio Autor', { tokens: [token('t10-ac10a-owner-phone'), token('t10-ac10a-owner-tablet')] });
  await seedProfile('t10-ac10a-f2', 'Paula Segue', { tokens: f2Tokens });
  await seedProfile('t10-ac10a-f3', 'Rui Segue', { tokens: f3Tokens });
  await seedTopic(topicId, 't10-ac10a-owner', 'Otavio Autor', title);
  for (const uid of ['t10-ac10a-owner', 't10-ac10a-f2', 't10-ac10a-f3']) await seedFollower(topicId, uid, title);

  await postReply(topicId, 't10-ac10a-msg', 't10-ac10a-owner', 'Otavio Autor', 'Confirmado, sera no sabado');

  const messages = recordedMessages();
  assert.deepEqual(messages.map((m) => m.to).sort(), [...f2Tokens, ...f3Tokens].sort());
  for (const message of messages) {
    assert.deepEqual(message, forumPayload(message.to, topicId, 't10-ac10a-msg', title, 'Otavio Autor: Confirmado, sera no sabado'));
  }
});

test('AC10 / D5: a reply longer than 150 characters is pushed with body "<author>: " + truncateBody(text)', async () => {
  const topicId = 't10-cut-topic';
  const title = 'Topico com resposta longa';
  await seedProfile('t10-cut-a', 'Ana Longa', { tokens: [token('t10-cut-a-phone')] });
  await seedProfile('t10-cut-b', 'Bia Le', { tokens: [token('t10-cut-b-phone')] });
  await seedTopic(topicId, 't10-cut-a', 'Ana Longa', title);
  await seedFollower(topicId, 't10-cut-a', title);
  await seedFollower(topicId, 't10-cut-b', title);
  const text = 'Resposta longa '.repeat(20); // 300 characters

  await postReply(topicId, 't10-cut-msg', 't10-cut-a', 'Ana Longa', text);

  const messages = recordedMessages();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].body, `Ana Longa: ${text.slice(0, 149)}…`);
  if (typeof handlers.truncateBody === 'function') assert.equal(messages[0].body, `Ana Longa: ${handlers.truncateBody(text)}`);
});

test('AC11 / T3: pushes for different topics carry their own topic ID in threadId', async () => {
  const title1 = 'Topico Um';
  const title2 = 'Topico Dois';
  await seedProfile('t10-thr-a', 'Ana Thread', { tokens: [token('t10-thr-a-phone')] });
  await seedProfile('t10-thr-b', 'Bia Thread', { tokens: [token('t10-thr-b-phone')] });
  await seedTopic('t10-thr-topic-1', 't10-thr-a', 'Ana Thread', title1);
  await seedTopic('t10-thr-topic-2', 't10-thr-a', 'Ana Thread', title2);
  for (const [topicId, title] of [['t10-thr-topic-1', title1], ['t10-thr-topic-2', title2]]) {
    await seedFollower(topicId, 't10-thr-a', title);
    await seedFollower(topicId, 't10-thr-b', title);
  }

  await postReply('t10-thr-topic-1', 't10-thr-msg-1', 't10-thr-a', 'Ana Thread', 'Primeira');
  await postReply('t10-thr-topic-1', 't10-thr-msg-2', 't10-thr-a', 'Ana Thread', 'Segunda');
  await postReply('t10-thr-topic-2', 't10-thr-msg-3', 't10-thr-a', 'Ana Thread', 'Terceira');

  assert.deepEqual(recordedMessages().map((m) => [m.data?.messageId, m.threadId]), [
    ['t10-thr-msg-1', 't10-thr-topic-1'],
    ['t10-thr-msg-2', 't10-thr-topic-1'],
    ['t10-thr-msg-3', 't10-thr-topic-2'],
  ]);
});

// ---------------------------------------------------------------------------
// D3: follower counters and last_* fields
// ---------------------------------------------------------------------------
test('D3: every follower except the reply author gets unread_replies +1 and updated last_reply_at, last_reply_author_name and topic_title', async () => {
  const topicId = 't10-d3-topic';
  const title = 'Titulo atual do topico';
  await seedProfile('t10-d3-a', 'Ana Contador', { tokens: [token('t10-d3-a-phone')] });
  await seedProfile('t10-d3-b', 'Bia Contador', { tokens: [token('t10-d3-b-phone')] });
  await seedProfile('t10-d3-c', 'Caio Contador', { tokens: [token('t10-d3-c-phone')] });
  await seedTopic(topicId, 't10-d3-a', 'Ana Contador', title);
  await seedFollower(topicId, 't10-d3-a', title);
  await seedFollower(topicId, 't10-d3-b', 'Titulo antigo', { unread: 0 });
  await seedFollower(topicId, 't10-d3-c', 'Titulo antigo', { unread: 2 });
  const startedAt = Date.now() - 1000;

  await postReply(topicId, 't10-d3-msg', 't10-d3-a', 'Ana Contador', 'Atualizacao do topico');

  for (const [uid, expected] of [['t10-d3-b', 1], ['t10-d3-c', 3]]) {
    const follower = await followerOf(topicId, uid);
    assert.equal(follower.unread_replies, expected, `${uid}: unread_replies incremented by 1`);
    assert.ok(follower.last_reply_at instanceof Timestamp, `${uid}: last_reply_at is a timestamp`);
    assert.ok(follower.last_reply_at.toMillis() >= startedAt, `${uid}: last_reply_at updated to this reply`);
    assert.equal(follower.last_reply_author_name, 'Ana Contador');
    assert.equal(follower.topic_title, title);
    assert.equal(follower.user_id, uid, 'other follower fields are kept');
    assert.equal(follower.topic_id, topicId);
  }
  const author = await followerOf(topicId, 't10-d3-a');
  assert.equal(author.unread_replies, 0, 'the reply author is not counted');
  assert.equal(author.last_reply_at, null, 'the reply author follower is not updated');
  assert.equal(author.last_reply_author_name, null);
});

test('D3: two replies add 2 to unread_replies and keep the latest author name', async () => {
  const topicId = 't10-d3x2-topic';
  const title = 'Duas respostas';
  await seedProfile('t10-d3x2-a', 'Ana Primeira', { tokens: [token('t10-d3x2-a-phone')] });
  await seedProfile('t10-d3x2-b', 'Bia Segunda', { tokens: [token('t10-d3x2-b-phone')] });
  await seedProfile('t10-d3x2-c', 'Caio Leitor', { tokens: [token('t10-d3x2-c-phone')] });
  await seedTopic(topicId, 't10-d3x2-a', 'Ana Primeira', title);
  for (const uid of ['t10-d3x2-a', 't10-d3x2-b', 't10-d3x2-c']) await seedFollower(topicId, uid, title);

  await postReply(topicId, 't10-d3x2-msg-1', 't10-d3x2-a', 'Ana Primeira', 'Um');
  await postReply(topicId, 't10-d3x2-msg-2', 't10-d3x2-b', 'Bia Segunda', 'Dois');

  const c = await followerOf(topicId, 't10-d3x2-c');
  assert.equal(c.unread_replies, 2);
  assert.equal(c.last_reply_author_name, 'Bia Segunda');
  assert.equal((await followerOf(topicId, 't10-d3x2-a')).unread_replies, 1, 'A counts only the reply by B');
  assert.equal((await followerOf(topicId, 't10-d3x2-b')).unread_replies, 1, 'B counts only the reply by A');
});

// ---------------------------------------------------------------------------
// AC12: forum notifications turned off
// ---------------------------------------------------------------------------
test('AC12: a follower with notification_settings.forum == false gets no push, and unread_replies still increments', async () => {
  const topicId = 't10-ac12-topic';
  const title = 'Forum desligado';
  const bToken = token('t10-ac12-b-phone');
  const cToken = token('t10-ac12-c-phone');
  await seedProfile('t10-ac12-a', 'Ana Autora', { tokens: [token('t10-ac12-a-phone')] });
  await seedProfile('t10-ac12-b', 'Bia Off', { tokens: [bToken], settings: { chat: true, forum: false } });
  await seedProfile('t10-ac12-c', 'Caio On', { tokens: [cToken], settings: { chat: false, forum: true } });
  await seedTopic(topicId, 't10-ac12-a', 'Ana Autora', title);
  for (const uid of ['t10-ac12-a', 't10-ac12-b', 't10-ac12-c']) await seedFollower(topicId, uid, title);

  await postReply(topicId, 't10-ac12-msg', 't10-ac12-a', 'Ana Autora', 'Novidade');

  const tokens = recordedTokens();
  assert.ok(!tokens.includes(bToken), 'no push to the follower with forum notifications off');
  assert.deepEqual(tokens, [cToken], 'turning only chat off does not stop forum pushes');
  const b = await followerOf(topicId, 't10-ac12-b');
  assert.equal(b.unread_replies, 1, 'the topic still shows new replies for B');
  assert.equal(b.last_reply_author_name, 'Ana Autora');
});

test('AC12 / A4: a missing notification_settings field or missing forum key means forum notifications are on', async () => {
  const topicId = 't10-a4-topic';
  const title = 'Padrao ligado';
  const bToken = token('t10-a4-b-phone');
  const cToken = token('t10-a4-c-phone');
  await seedProfile('t10-a4-a', 'Ana Padrao', { tokens: [token('t10-a4-a-phone')] });
  await seedProfile('t10-a4-b', 'Bia Padrao', { tokens: [bToken] });
  await seedProfile('t10-a4-c', 'Caio Parcial', { tokens: [cToken], settings: { chat: false } });
  await seedTopic(topicId, 't10-a4-a', 'Ana Padrao', title);
  for (const uid of ['t10-a4-a', 't10-a4-b', 't10-a4-c']) await seedFollower(topicId, uid, title);

  await postReply(topicId, 't10-a4-msg', 't10-a4-a', 'Ana Padrao', 'Oi');

  assert.deepEqual(recordedTokens().sort(), [bToken, cToken].sort());
});

// ---------------------------------------------------------------------------
// E1: followers without registered devices
// ---------------------------------------------------------------------------
test('E1: followers with no expo_push_tokens field or an empty list get no push, and their unread_replies still increments', async () => {
  const topicId = 't10-e1-topic';
  const title = 'Sem aparelhos';
  const dToken = token('t10-e1-d-phone');
  await seedProfile('t10-e1-a', 'Ana Com', { tokens: [token('t10-e1-a-phone')] });
  await seedProfile('t10-e1-b', 'Bia Nunca'); // never allowed notifications
  await seedProfile('t10-e1-c', 'Caio Saiu', { tokens: [] }); // logged out everywhere
  await seedProfile('t10-e1-d', 'Duda Com', { tokens: [dToken] });
  await seedTopic(topicId, 't10-e1-a', 'Ana Com', title);
  for (const uid of ['t10-e1-a', 't10-e1-b', 't10-e1-c', 't10-e1-d']) await seedFollower(topicId, uid, title);

  await postReply(topicId, 't10-e1-msg', 't10-e1-a', 'Ana Com', 'Resposta');

  assert.deepEqual(recordedTokens(), [dToken], 'only the follower with a device is pushed');
  assert.equal((await followerOf(topicId, 't10-e1-b')).unread_replies, 1);
  assert.equal((await followerOf(topicId, 't10-e1-c')).unread_replies, 1);
});

test('E1: when no follower other than the author has a device, no push request is sent at all', async () => {
  const topicId = 't10-e1n-topic';
  const title = 'Ninguem recebe';
  await seedProfile('t10-e1n-a', 'Ana Sozinha', { tokens: [token('t10-e1n-a-phone')] });
  await seedProfile('t10-e1n-b', 'Bia Sem');
  await seedTopic(topicId, 't10-e1n-a', 'Ana Sozinha', title);
  await seedFollower(topicId, 't10-e1n-a', title);
  await seedFollower(topicId, 't10-e1n-b', title);

  await postReply(topicId, 't10-e1n-msg', 't10-e1n-a', 'Ana Sozinha', 'Alguem?');

  assert.equal(recorder.requests.length, 0);
  assert.equal((await followerOf(topicId, 't10-e1n-b')).unread_replies, 1);
});

// ---------------------------------------------------------------------------
// E6: deleted topic
// ---------------------------------------------------------------------------
test('E6: a reply in a soft-deleted topic (is_deleted == true) produces no push request', async () => {
  const topicId = 't10-e6-topic';
  const title = 'Topico removido';
  await seedProfile('t10-e6-a', 'Ana Removida', { tokens: [token('t10-e6-a-phone')] });
  await seedProfile('t10-e6-b', 'Bia Seguidora', { tokens: [token('t10-e6-b-phone')] });
  await seedTopic(topicId, 't10-e6-a', 'Ana Removida', title, { isDeleted: true });
  await seedFollower(topicId, 't10-e6-a', title);
  await seedFollower(topicId, 't10-e6-b', title);

  await postReply(topicId, 't10-e6-msg', 't10-e6-a', 'Ana Removida', 'Resposta tardia');

  assert.equal(recorder.requests.length, 0);
});

test('E6: after a followed topic is deleted, later replies produce no push request', async () => {
  const topicId = 't10-e6b-topic';
  const title = 'Topico apagado depois';
  const bToken = token('t10-e6b-b-phone');
  await seedProfile('t10-e6b-a', 'Ana Apaga', { tokens: [token('t10-e6b-a-phone')] });
  await seedProfile('t10-e6b-b', 'Bia Segue', { tokens: [bToken] });
  await seedTopic(topicId, 't10-e6b-a', 'Ana Apaga', title);
  await seedFollower(topicId, 't10-e6b-a', title);
  await seedFollower(topicId, 't10-e6b-b', title);

  await postReply(topicId, 't10-e6b-msg-1', 't10-e6b-a', 'Ana Apaga', 'Antes de apagar');
  assert.deepEqual(recordedTokens(), [bToken], 'pushed while the topic exists');

  await db.doc(`forum_topics/${topicId}`).update({ is_deleted: true, updated_at: new Date() });
  recorder.requests = [];
  await postReply(topicId, 't10-e6b-msg-2', 't10-e6b-a', 'Ana Apaga', 'Depois de apagar');
  assert.equal(recorder.requests.length, 0, 'no push after the topic is deleted');
});

// ---------------------------------------------------------------------------
// E12: unfollow during a reply; followers read once per reply
// ---------------------------------------------------------------------------

// Counts reads of the given topic's `followers` subcollection (queries, including
// those run inside transactions, and streams) while `fn` runs.
async function countFollowerReads(topicId, fn) {
  const originalGetResponse = Query.prototype._getResponse;
  const originalStream = Query.prototype.stream;
  let reads = 0;
  const isFollowersOfTopic = (query) => {
    const options = query._queryOptions;
    if (!options || options.collectionId !== 'followers') return false;
    // A collection-group query on `followers` also counts as a read of this topic's followers.
    if (options.allDescendants === true) return true;
    return options.parentPath?.relativeName === `forum_topics/${topicId}`;
  };
  Query.prototype._getResponse = function (...args) {
    if (isFollowersOfTopic(this)) reads += 1;
    return originalGetResponse.apply(this, args);
  };
  Query.prototype.stream = function (...args) {
    if (isFollowersOfTopic(this)) reads += 1;
    return originalStream.apply(this, args);
  };
  try {
    await fn();
  } finally {
    Query.prototype._getResponse = originalGetResponse;
    Query.prototype.stream = originalStream;
  }
  return reads;
}

test('E12: the followers of the topic are read exactly once per reply', async () => {
  const topicId = 't10-e12r-topic';
  const title = 'Uma leitura';
  await seedProfile('t10-e12r-a', 'Ana Leitura', { tokens: [token('t10-e12r-a-phone')] });
  await seedProfile('t10-e12r-b', 'Bia Leitura', { tokens: [token('t10-e12r-b-phone')] });
  await seedProfile('t10-e12r-c', 'Caio Leitura', { settings: { forum: false }, tokens: [token('t10-e12r-c-phone')] });
  await seedTopic(topicId, 't10-e12r-a', 'Ana Leitura', title);
  for (const uid of ['t10-e12r-a', 't10-e12r-b', 't10-e12r-c']) await seedFollower(topicId, uid, title);

  const reads = await countFollowerReads(topicId, () => postReply(topicId, 't10-e12r-msg', 't10-e12r-a', 'Ana Leitura', 'Uma vez'));

  assert.equal(reads, 1, `followers must be read once per reply, read ${reads} times`);
  assert.deepEqual(recordedTokens(), [token('t10-e12r-b-phone')]);
});

test('E12: a follower who unfollows while a reply is processed gets at most one push for it and none for later replies', async () => {
  const topicId = 't10-e12-topic';
  const title = 'Deixar de seguir';
  const bToken = token('t10-e12-b-phone');
  const cToken = token('t10-e12-c-phone');
  await seedProfile('t10-e12-a', 'Ana Responde', { tokens: [token('t10-e12-a-phone')] });
  await seedProfile('t10-e12-b', 'Bia Sai', { tokens: [bToken] });
  await seedProfile('t10-e12-c', 'Caio Fica', { tokens: [cToken] });
  await seedTopic(topicId, 't10-e12-a', 'Ana Responde', title);
  for (const uid of ['t10-e12-a', 't10-e12-b', 't10-e12-c']) await seedFollower(topicId, uid, title);

  assert.equal(typeof handlers.notifyNewForumReply?.run, 'function', 'functions/index.js must export notifyNewForumReply');
  // The reply and B's unfollow (app deletes the follower document, D3) happen together.
  await Promise.allSettled([
    postReply(topicId, 't10-e12-msg-1', 't10-e12-a', 'Ana Responde', 'Ao mesmo tempo'),
    db.doc(`forum_topics/${topicId}/followers/t10-e12-b`).delete(),
  ]);
  assert.ok(recordedTokens().filter((t) => t === bToken).length <= 1, 'at most one push to B for the concurrent reply');

  // B's unfollow must stick: the function must not recreate the follower document.
  await db.doc(`forum_topics/${topicId}/followers/t10-e12-b`).delete();
  recorder.requests = [];
  await postReply(topicId, 't10-e12-msg-2', 't10-e12-a', 'Ana Responde', 'Depois');
  const tokens = recordedTokens();
  assert.ok(!tokens.includes(bToken), 'no push to B for later replies');
  assert.deepEqual(tokens, [cToken], 'the remaining follower still gets the later reply');
  assert.equal((await db.doc(`forum_topics/${topicId}/followers/t10-e12-b`).get()).exists, false, 'the unfollowed document stays deleted');
});

test('E12: an unfollowed user (follower document deleted) is not pushed and no follower document is recreated for them', async () => {
  const topicId = 't10-e12u-topic';
  const title = 'Ja deixou';
  await seedProfile('t10-e12u-a', 'Ana Posta', { tokens: [token('t10-e12u-a-phone')] });
  await seedProfile('t10-e12u-b', 'Bia Saiu', { tokens: [token('t10-e12u-b-phone')] });
  await seedTopic(topicId, 't10-e12u-a', 'Ana Posta', title);
  await seedFollower(topicId, 't10-e12u-a', title);
  await seedFollower(topicId, 't10-e12u-b', title);
  await db.doc(`forum_topics/${topicId}/followers/t10-e12u-b`).delete();

  await postReply(topicId, 't10-e12u-msg', 't10-e12u-a', 'Ana Posta', 'Sem seguidores');

  assert.equal(recorder.requests.length, 0);
  assert.equal((await db.doc(`forum_topics/${topicId}/followers/t10-e12u-b`).get()).exists, false);
});
