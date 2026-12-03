// AC13 / plan D14: scripts/backfill-topic-followers.mjs makes every existing,
// non-deleted topic followed by its author, only creating missing follower
// documents, idempotent, and `--dry-run` writes nothing.
// Usage: bun run test:backfill (runs inside the Firestore emulator).
import { beforeEach, describe, expect, test } from 'bun:test';
import path from 'node:path';

const projectId = 'demo-backfill-followers';
const databaseId = 'app-db';
const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
if (!emulatorHost) {
  throw new Error('Run inside `firebase emulators:exec` (bun run test:backfill).');
}

const root = path.resolve(import.meta.dir, '..');
const scriptPath = path.join(root, 'scripts', 'backfill-topic-followers.mjs');
const base = `http://${emulatorHost}/v1/projects/${projectId}/databases/${databaseId}/documents`;
// "Bearer owner" bypasses security rules in the emulator.
const headers = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' };

function toValue(v) {
  if (v === null) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  return { stringValue: String(v) };
}

function fromValue(v) {
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('timestampValue' in v) return { timestamp: v.timestampValue };
  if ('stringValue' in v) return v.stringValue;
  return v;
}

async function writeDoc(docPath, data) {
  const fields = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, toValue(v)]));
  const res = await fetch(`${base}/${docPath}`, { method: 'PATCH', headers, body: JSON.stringify({ fields }) });
  if (!res.ok) throw new Error(`seed ${docPath} failed: ${res.status} ${await res.text()}`);
}

async function listFollowers(topicId) {
  const res = await fetch(`${base}/forum_topics/${topicId}/followers?pageSize=100`, { headers });
  if (!res.ok) throw new Error(`list followers ${topicId} failed: ${res.status} ${await res.text()}`);
  const body = await res.json();
  return (body.documents ?? []).map((d) => ({
    id: d.name.split('/').pop(),
    updateTime: d.updateTime,
    fields: Object.fromEntries(Object.entries(d.fields ?? {}).map(([k, v]) => [k, fromValue(v)])),
  }));
}

async function clearDatabase() {
  const res = await fetch(
    `http://${emulatorHost}/emulator/v1/projects/${projectId}/databases/${databaseId}/documents`,
    { method: 'DELETE' }
  );
  if (!res.ok) throw new Error(`clear failed: ${res.status}`);
}

function runBackfill(extraArgs = []) {
  const proc = Bun.spawnSync(
    ['bun', scriptPath, '--project', projectId, ...extraArgs],
    { cwd: root, env: { ...process.env, FIRESTORE_EMULATOR_HOST: emulatorHost }, stdout: 'pipe', stderr: 'pipe' }
  );
  return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

function expectSuccess(result) {
  if (result.exitCode !== 0) {
    throw new Error(`backfill exited ${result.exitCode}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  }
}

const topic = (authorId, title, isDeleted) => ({
  author_id: authorId,
  title,
  is_deleted: isDeleted,
  created_at: new Date('2026-01-01T00:00:00Z'),
});

// Seed: two plain topics, one already followed by its author, one deleted.
async function seed() {
  await writeDoc('forum_topics/topic-a', topic('author-a', 'Topic A title', false));
  await writeDoc('forum_topics/topic-b', topic('author-b', 'Topic B title', false));
  await writeDoc('forum_topics/topic-followed', topic('author-f', 'Followed topic', false));
  await writeDoc('forum_topics/topic-deleted', topic('author-d', 'Deleted topic', true));
  // Pre-existing follow with a non-default counter: the backfill must leave it alone.
  await writeDoc('forum_topics/topic-followed/followers/author-f', {
    user_id: 'author-f',
    topic_id: 'topic-followed',
    topic_title: 'Followed topic',
    followed_at: new Date('2026-02-01T00:00:00Z'),
    unread_replies: 3,
    last_reply_at: new Date('2026-02-02T00:00:00Z'),
    last_reply_author_name: 'Someone',
  });
}

async function snapshotAll() {
  const out = {};
  for (const id of ['topic-a', 'topic-b', 'topic-followed', 'topic-deleted']) {
    out[id] = await listFollowers(id);
  }
  return out;
}

describe('backfill-topic-followers (AC13, D14)', () => {
  beforeEach(async () => {
    await clearDatabase();
    await seed();
  });

  test('each non-deleted topic gets exactly one follower document for its author', async () => {
    expectSuccess(runBackfill());

    for (const [topicId, authorId, title] of [
      ['topic-a', 'author-a', 'Topic A title'],
      ['topic-b', 'author-b', 'Topic B title'],
    ]) {
      const followers = await listFollowers(topicId);
      expect(followers.map((f) => f.id)).toEqual([authorId]);
      const f = followers[0].fields;
      expect(f.user_id).toBe(authorId);
      expect(f.topic_id).toBe(topicId);
      expect(f.topic_title).toBe(title);
      expect(f.unread_replies).toBe(0);
      expect(f.last_reply_at).toBeNull();
      expect(f.last_reply_author_name).toBeNull();
      expect(f.followed_at).toHaveProperty('timestamp');
    }
  });

  test('a topic already followed by its author keeps its single, unchanged follower document', async () => {
    const before = await listFollowers('topic-followed');
    expectSuccess(runBackfill());
    const after = await listFollowers('topic-followed');
    expect(after.map((f) => f.id)).toEqual(['author-f']);
    expect(after).toEqual(before);
    expect(after[0].fields.unread_replies).toBe(3);
  });

  test('a deleted topic gets no follower document', async () => {
    expectSuccess(runBackfill());
    expect(await listFollowers('topic-deleted')).toEqual([]);
  });

  test('a second run changes nothing', async () => {
    expectSuccess(runBackfill());
    const first = await snapshotAll();
    expectSuccess(runBackfill());
    const second = await snapshotAll();
    expect(second).toEqual(first);
  });

  test('--dry-run writes nothing', async () => {
    const before = await snapshotAll();
    expectSuccess(runBackfill(['--dry-run']));
    const after = await snapshotAll();
    expect(after).toEqual(before);
    expect(after['topic-a']).toEqual([]);
    expect(after['topic-b']).toEqual([]);
  });
});
