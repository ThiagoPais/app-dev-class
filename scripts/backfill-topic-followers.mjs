/**
 * Makes every existing forum topic followed by its author (one-time backfill for topics created
 * before follows existed):
 *
 *   forum_topics/{topicId}/followers/{author_id}
 *
 * Only non-deleted topics are handled, and a follower document is created only when it is
 * missing, so running the script again changes nothing.
 *
 * Usage (Bun):
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 bun scripts/backfill-topic-followers.mjs --project demo-x --dry-run
 *   ACCESS_TOKEN=<oauth token> bun scripts/backfill-topic-followers.mjs --project app-dev-class-c3f1e
 *
 * Production needs an OAuth access token with Firestore access, e.g.
 * `gcloud auth print-access-token`. Security rules block these writes for clients, so the script
 * talks to the Firestore REST API directly. --dry-run reads the topics and prints what it would
 * create without writing.
 */

/** Writes per commit request; keeps each request far below Firestore's size limit. */
const COMMIT_SIZE = 40;

function argument(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const dryRun = process.argv.includes('--dry-run');
const projectId = argument('--project') ?? process.env.FIREBASE_PROJECT_ID;
const databaseId = argument('--database') ?? process.env.FIRESTORE_DB_NAME ?? 'app-db';
const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;

async function main() {
  if (!projectId) throw new Error('Pass --project <id> or set FIREBASE_PROJECT_ID.');
  const token = emulatorHost ? 'owner' : process.env.ACCESS_TOKEN;
  if (!token) throw new Error('Set ACCESS_TOKEN (or FIRESTORE_EMULATOR_HOST for the emulator).');

  const baseUrl = emulatorHost ? `http://${emulatorHost}/v1` : 'https://firestore.googleapis.com/v1';
  const database = `projects/${projectId}/databases/${databaseId}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const queryResponse = await fetch(`${baseUrl}/${database}/documents:runQuery`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'forum_topics' }],
        where: {
          fieldFilter: { field: { fieldPath: 'is_deleted' }, op: 'EQUAL', value: { booleanValue: false } },
        },
        select: { fields: [{ fieldPath: 'author_id' }, { fieldPath: 'title' }] },
      },
    }),
  });
  if (!queryResponse.ok) throw new Error(`runQuery failed: ${queryResponse.status} ${await queryResponse.text()}`);
  const topics = (await queryResponse.json())
    .filter((result) => result.document)
    .map(({ document }) => ({
      id: document.name.split('/').pop(),
      authorId: document.fields?.author_id?.stringValue,
      title: document.fields?.title?.stringValue ?? '',
    }))
    .filter((topic) => topic.authorId);

  const followers = topics.map((topic) => ({
    ...topic,
    name: `${database}/documents/forum_topics/${topic.id}/followers/${topic.authorId}`,
  }));

  const existing = new Set();
  for (let i = 0; i < followers.length; i += 100) {
    const response = await fetch(`${baseUrl}/${database}/documents:batchGet`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        documents: followers.slice(i, i + 100).map((follower) => follower.name),
        mask: { fieldPaths: ['__name__'] },
      }),
    });
    if (!response.ok) throw new Error(`batchGet failed: ${response.status} ${await response.text()}`);
    for (const result of await response.json()) if (result.found) existing.add(result.found.name);
  }
  const pending = followers.filter((follower) => !existing.has(follower.name));

  if (dryRun) {
    for (const follower of pending) console.log(`would follow forum_topics/${follower.id} as ${follower.authorId}`);
    console.error(`${pending.length} follower documents to create (dry run, nothing written).`);
    return;
  }

  for (let i = 0; i < pending.length; i += COMMIT_SIZE) {
    const response = await fetch(`${baseUrl}/${database}/documents:commit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        writes: pending.slice(i, i + COMMIT_SIZE).map((follower) => ({
          update: {
            name: follower.name,
            fields: {
              user_id: { stringValue: follower.authorId },
              topic_id: { stringValue: follower.id },
              topic_title: { stringValue: follower.title },
              unread_replies: { integerValue: '0' },
              last_reply_at: { nullValue: null },
              last_reply_author_name: { nullValue: null },
            },
          },
          updateTransforms: [{ fieldPath: 'followed_at', setToServerValue: 'REQUEST_TIME' }],
          // A follow created meanwhile by the app wins.
          currentDocument: { exists: false },
        })),
      }),
    });
    if (!response.ok) throw new Error(`Firestore commit failed: ${response.status} ${await response.text()}`);
  }

  console.log(
    `Created ${pending.length} follower documents in ${database}` + (emulatorHost ? ` (emulator ${emulatorHost})` : '')
  );
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
