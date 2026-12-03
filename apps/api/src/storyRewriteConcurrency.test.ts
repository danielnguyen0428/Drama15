import assert from 'node:assert/strict';
import test from 'node:test';
import { StoryStore, type StoredStoryDetail } from './storyStore.js';
import type { AuthenticatedUser } from './supabaseServer.js';
import type { Chapter } from '../../../src/types/story.js';

function setup() {
  const user = { id: 'author' } as AuthenticatedUser;
  const chapters: Chapter[] = [16, 17].map(chapterNumber => ({ chapterNumber, text: 'Bản cũ', title: String(chapterNumber), summary: 'Tóm tắt' }));
  const snapshot = { id: 'story', title: 'Tên mới trong tủ truyện', status: 'completed', updatedAt: new Date(0).toISOString(),
    storyPayload: { chapters, title: 'Tên cũ', meta: {} } } as StoredStoryDetail;
  let row = structuredClone(snapshot);
  const db = {
    from: () => ({
      update(values: { story_payload: StoredStoryDetail['storyPayload']; updated_at: string }) {
        const filters = new Map<string, string>();
        return {
          eq(key: string, value: string) { filters.set(key, value); return this; },
          select() { return this; },
          async maybeSingle() {
            assert.equal(filters.get('user_id'), user.id);
            assert.equal(filters.get('id'), row.id);
            assert.equal(filters.get('status'), 'completed');
            if (filters.get('updated_at') !== row.updatedAt) return { data: null };
            row = { ...row, storyPayload: values.story_payload, updatedAt: values.updated_at };
            return { data: { id: row.id } };
          },
        };
      },
    }),
  };
  const store = new StoryStore(db as unknown as ConstructorParameters<typeof StoryStore>[0]);
  store.getStory = async () => structuredClone(row);
  return { store, snapshot, user, chapters, row: () => row };
}

test('concurrent rewrites of chapters 16 and 17 survive without reverting the story title', async () => {
  const { store, snapshot, user, chapters, row } = setup();
  const results = await Promise.all(chapters.map(c => store.saveRewrittenChapter(user, snapshot, { ...c, text: 'Mới ' + c.chapterNumber })));
  assert.ok(results.every(Boolean));
  assert.deepEqual(row().storyPayload!.chapters.map(c => c.text), ['Mới 16', 'Mới 17']);
  assert.equal(row().storyPayload!.title, snapshot.title);
});

test('only one concurrent rewrite of the same chapter is stored', async () => {
  const { store, snapshot, user, chapters, row } = setup();
  const results = await Promise.all(['A', 'B'].map(text => store.saveRewrittenChapter(user, snapshot, { ...chapters[0], text })));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(row().storyPayload!.chapters[0].text, 'A');
  assert.equal(await store.saveRewrittenChapter(user, { ...snapshot, status: 'failed' }, chapters[0]), null);
});
