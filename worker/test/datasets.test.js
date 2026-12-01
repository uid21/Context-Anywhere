import assert from 'node:assert/strict';
import test from 'node:test';
import { configuredDataset } from '../src/datasets.js';

const methods = { head() {}, get() {}, put() {}, list() {}, delete() {} };
function fixture(overrides = {}) {
  return {
    AI_MIRROR: methods, MIRROR_DATASETS: { work: 'AI_MIRROR' }, MIRROR_TOKEN: 'default-write', MIRROR_READ_KEY_17: 'legacy-slot',
    DATASET_WORK_READ_KEY: 'work-read', DATASET_WORK_WRITE_TOKEN: 'work-write', ...overrides,
  };
}

test('an incomplete or ambiguous dataset never resolves to the default bucket', () => {
  for (const overrides of [
    { MIRROR_DATASETS: undefined }, { MIRROR_DATASETS: '{' }, { MIRROR_DATASETS: [] },
    { MIRROR_DATASETS: { work: 'OAUTH_KV' }, OAUTH_KV: methods },
    { MIRROR_DATASETS: { work: 'AI_MIRROR_MISSING' } },
    { MIRROR_DATASETS: { work: ['AI_MIRROR'] } }, { AI_MIRROR: { get() {} } },
    { DATASET_WORK_READ_KEY: '' }, { DATASET_WORK_WRITE_TOKEN: undefined },
    { DATASET_WORK_WRITE_TOKEN: 'work-read' }, { DATASET_WORK_READ_KEY: 'default-write' },
    { DATASET_WORK_WRITE_TOKEN: 'legacy-slot' }, { DATASET_OTHER_READ_KEY: 'work-write' },
  ]) assert.equal(configuredDataset(fixture(overrides), 'work'), null);
  for (const id of ['default', 'constructor', '__proto__', 'AI_MIRROR', 'work/notes', 'WORK']) {
    assert.equal(configuredDataset(fixture(), id), null);
  }
});

test('shared R2 listings translate keys, startAfter and directory prefixes across pages', async () => {
  const requests = [];
  const env = fixture({ AI_MIRROR: { ...methods, list(options) {
    requests.push(options);
    return { objects: [{ key: 'datasets/work/notes/b.md' }], delimitedPrefixes: ['datasets/work/notes/Inbox/'],
      truncated: true, cursor: 'opaque-cursor' };
  } } });
  const { env: scoped } = configuredDataset(env, 'work');
  const page = await scoped.AI_MIRROR.list({ prefix: 'notes/', delimiter: '/', startAfter: 'notes/a.md', cursor: 'previous-page' });
  assert.deepEqual(requests, [{ prefix: 'datasets/work/notes/', delimiter: '/', startAfter: 'datasets/work/notes/a.md', cursor: 'previous-page' }]);
  assert.deepEqual(page.delimitedPrefixes, ['notes/Inbox/']);
  assert.equal(page.objects[0].key, 'notes/b.md');
  assert.equal(page.cursor, 'opaque-cursor');
  assert.equal(scoped.MIRROR_DATASET_ID, 'work');
  assert.equal(env.MIRROR_DATASET_ID, undefined);
});
