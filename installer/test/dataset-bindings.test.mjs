import assert from 'node:assert/strict';
import test from 'node:test';
import { uploadWorker } from '../src/cloudflare.mjs';

test('a code-only installer upload retains custom dataset, bucket, index and credential bindings', async () => {
  const state = { id: 'ab12cd34', accountId: 'a'.repeat(32), names: { worker: 'test-worker', bucket: 'default-bucket' }, kvId: 'test-oauth' };
  for (const configType of ['json', 'plain_text']) {
    const previous = { bindings: [
      { type: 'r2_bucket', name: 'AI_MIRROR_ARCHIVE', bucket_name: 'archive-bucket' },
      { type: 'd1', name: 'MIRROR_INDEX', id: 'test-index' },
      { type: configType, name: 'MIRROR_DATASETS' },
      { type: 'secret_text', name: 'DATASET_ARCHIVE_READ_KEY' },
      { type: 'secret_text', name: 'DATASET_ARCHIVE_WRITE_TOKEN' },
    ] };
    let metadata;
    const cf = { request: async (_path, _method, body) => { metadata = JSON.parse(await body.get('metadata').text()); } };
    await uploadWorker(cf, state, 'export default {}', true, previous);
    for (const binding of previous.bindings) {
      assert.ok(metadata.keep_bindings.includes(binding.type));
      assert.ok(!metadata.bindings.some(update => update.name === binding.name));
    }
    assert.equal(metadata.bindings.find(binding => binding.name === 'AI_MIRROR').bucket_name, state.names.bucket);
  }
});
