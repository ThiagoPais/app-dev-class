# Firebase backend

CPF login and forum counters use callable functions in `us-central1`. The app calls these functions through the existing Firebase JavaScript SDK. No native dependency is needed.

`signInWithCpf` reads the CPF mapping on the server, verifies the password with Firebase Auth, and returns a custom token. Invalid credentials and unknown CPFs return the same error. User profiles stay private.

`createForumMessage`, `deleteForumMessage`, and `castForumVote` are no longer called by the app. The app writes votes, replies, and counters in client transactions (`src/domains/forum/services/forum.service.ts`). `firestore.rules` only accepts a counter change together with the vote or reply that justifies it, so forged counters are still denied. Run `bun run test:rules` to check the rules against the Firestore emulator.

## Push notifications

The project is on the Blaze plan, which Cloud Functions need. Set a budget alert in the Google Cloud console; class-scale usage stays in the free tier.

Three Firestore triggers on the `app-db` database send push notifications through the Expo push service (`https://exp.host/--/api/v2/push/send`, no access token):

- `notifyNewChatMessage` (`chats/{chatId}/chat_messages/{messageId}` created): pushes a text message to every other member of a direct or group chat, on the `chat` channel. It skips system messages, members with the chat in `muted_chat_ids`, and members with `notification_settings.chat == false`.
- `notifyNewForumReply` (`forum_topics/{topicId}/messages/{messageId}` created): adds 1 to `unread_replies` and updates the `last_reply_*` fields on every follower except the reply author, then pushes to followers with forum notifications on, on the `forum` channel with `threadId` set to the topic ID so Android groups replies per topic. Nothing is sent for deleted replies or topics.
- `onUserTokensChanged` (`users/{userId}` updated): removes a newly added push token from every other profile, so a shared phone only notifies the account signed in on it.

Bodies are cut to 150 characters with `…`. `sendPushMessages` posts in chunks of 100, removes tokens the service reports as `DeviceNotRegistered`, and logs errors without throwing, so a push is never sent twice. Tests point it at a local recorder with `EXPO_PUSH_URL`.

The Android app needs the Firebase Cloud Messaging V1 service-account key uploaded to the EAS project (`bunx eas-cli credentials`, Android, Google Service Account, FCM V1). See the root `README.md`.

## Deploy

Install the backend's Node.js dependencies with `npm ci --prefix functions`. Install the app's dependencies with `bun install`.

Set `AUTH_WEB_API_KEY` in `functions/.env.app-dev-class-c3f1e` to the web API key used by the app. Set `FIRESTORE_DATABASE_ID=app-db`, matching `firebase.json` and the app's `FIRESTORE_DB_NAME`. Firebase also prompts for missing parameter values during deployment. Do not commit environment files.

The runtime service account must have permission to sign custom tokens. Enable the IAM Service Account Credentials API and grant that account the Service Account Token Creator role, as described in [Firebase's custom-token setup](https://firebase.google.com/docs/auth/admin/create-custom-tokens#letting_the_admin_sdk_discover_a_service_account).

Deploy in this order: indexes, then functions, then rules.

```bash
bunx firebase-tools deploy --only firestore:indexes
bunx firebase-tools deploy --only functions
bunx firebase-tools deploy --only firestore:rules
```

After the first deploy with topic follows, make every existing topic followed by its author. Run a dry run first; the script only creates missing follower documents, so running it again changes nothing:

```bash
ACCESS_TOKEN=$(gcloud auth print-access-token) bun scripts/backfill-topic-followers.mjs --project app-dev-class-c3f1e --dry-run
ACCESS_TOKEN=$(gcloud auth print-access-token) bun scripts/backfill-topic-followers.mjs --project app-dev-class-c3f1e
```

Then ship a new app build.

These service changes and rules must ship together. Older clients write counters directly and will be denied by the new rules. Existing documents and vote formats are unchanged; no data migration is required.

## Test

Install the app and backend dependencies, then run the regression suite against Auth and Firestore emulators. Use Node.js 22 and the Java version required by your Firebase CLI.

```bash
FIRESTORE_DATABASE_ID=app-db AUTH_WEB_API_KEY=demo-key \
  bunx firebase-tools emulators:exec --only firestore,auth \
  --project demo-app-dev-class-review 'npm test --prefix functions && bun run test:forum:emulator'
```

The tests cover CPF login with a real emulated password check and custom-token session, private profiles, counter tampering, vote toggles, ownership, locked and deleted topics, and concurrent reply deletion. `test/notifications.test.js` covers the three push functions against a local HTTP recorder used as `EXPO_PUSH_URL`. They refuse to run without emulator addresses and a `demo-` project.

Test the backfill script and the notification UI:

```bash
bun run test:backfill
bun run test:notifications
```

The forum pagination tests read through multiple pages of topics and replies, including tied timestamps and deleted documents. They also search older topics by title, content, or city. Search scans cursor pages until it finds matches or reaches the end. Sparse searches read more documents; canceled searches stop before requesting another page.

Run the React component and hook tests without emulators:

```bash
bun run test:forum
```

These tests cover switching between replies with identical text, native Google button visibility, pagination retries, and stale requests after refresh or a search change.

Run the app checks from the repository root:

```bash
bunx expo lint
bunx tsc --noEmit
```
