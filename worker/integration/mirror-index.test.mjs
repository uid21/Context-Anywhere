import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import {
  backfillIndex, beginNoteMutation, finishNoteMutation, indexedRecent, indexedSearch, indexReady, repairPendingNote,
} from "../src/mirror-index.js";

test("D1 substring and time indexes follow authoritative scoped R2 across writes, races and rebuilds", async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({ cf: false, workers: [{
    name: "index-tests", script: "export default {fetch(){return new Response()}}", modules: true,
    compatibilityDate: "2026-08-29", d1Databases: ["MIRROR_INDEX"], r2Buckets: ["AI_MIRROR", "OTHER"],
  }] }));
  t.after(() => mf.dispose());
  const { AI_MIRROR: bucket, MIRROR_INDEX, OTHER } = await mf.getBindings("index-tests");
  const calls = { list: 0, get: 0, head: 0 };
  const env = { MIRROR_INDEX, AI_MIRROR: {
    list(options) { calls.list++; return bucket.list(options); },
    get(key) { calls.get++; return bucket.get(key); },
    head(key) { calls.head++; return bucket.head(key); },
  } };
  const put = (path, body, mtime) => bucket.put("notes/" + path, body, { customMetadata: { mtime: String(mtime) } });
  async function fill(scope, restart = false) {
    for (let round = 0; round < 12; round++) {
      if ((await backfillIndex(scope, restart && !round)).done) return;
    }
    assert.fail("backfill cursor failed to finish");
  }
  async function matches(q, limit = 8, scope = env) {
    return (await indexedSearch(scope, q.toLowerCase(), limit)).map(note => note.path);
  }
  assert.equal(await indexReady(env), false);
  for (let i = 0; i < 13; i++) await put("ignore-" + i + ".md", "irrelevant", i + 1);
  const long = "z".repeat(48 * 1024 - 1) + '中英文 ÜBUNGEN "quotes" %_*' + "\0good";
  await put("Inbox/GUIDE.md", long, 202);
  await fill(env);
  assert.equal(await indexReady(env), true);
  calls.list = calls.get = 0;
  for (const q of ["中", "英文", "Z中英", "üBUNG", "guide", '"quotes"', "%_*", "\0good"]) {
    assert.deepEqual(await matches(q), ["Inbox/GUIDE.md"], q);
  }
  assert.equal(calls.get, 8, "search only fetches matching candidates");
  assert.equal(calls.list, 0);
  const [match] = await indexedSearch(env, "中", 1);
  assert.equal(match.snippet.indexOf("中"), 160);
  assert.deepEqual(await indexedRecent(env, 0, 2), [{ path: "Inbox/GUIDE.md", mtime: 202 }, { path: "ignore-12.md", mtime: 13 }]);
  assert.equal(calls.list, 0);

  const other = { MIRROR_INDEX, MIRROR_DATASET_ID: "other", AI_MIRROR: OTHER };
  await OTHER.put("notes/Inbox/GUIDE.md", "different tenant");
  await fill(other);
  assert.deepEqual(await matches("tenant", 8, other), ["Inbox/GUIDE.md"]);
  assert.deepEqual(await matches("tenant"), []);
  assert.deepEqual(await matches("中文", 8, other), []);

  const ticket = await beginNoteMutation(env, "Inbox/GUIDE.md");
  await put("Inbox/GUIDE.md", "new matching phrase", 250);
  assert.deepEqual(await matches("new matching"), ["Inbox/GUIDE.md"]);
  assert.deepEqual(await matches("ÜBUNG"), []);
  assert.equal((await indexedRecent(env, 230, 1))[0].mtime, 250);

  // Park the first snapshot, then let a later request commit and release it.
  const { promise: snapshotTaken, resolve: signalSnapshot } = Promise.withResolvers();
  const { promise: mayFinish, resolve: releaseSnapshot } = Promise.withResolvers();
  const paused = { ...env, AI_MIRROR: { async get(key) {
    const snapshot = await bucket.get(key);
    signalSnapshot();
    await mayFinish;
    return snapshot;
  } } };
  const earlier = finishNoteMutation(paused, "Inbox/GUIDE.md", ticket);
  await snapshotTaken;
  const newer = await beginNoteMutation(env, "Inbox/GUIDE.md");
  await put("Inbox/GUIDE.md", "last concurrent write", 300);
  await finishNoteMutation(env, "Inbox/GUIDE.md", newer);
  releaseSnapshot();
  await earlier;
  assert.deepEqual(await matches("concurrent"), ["Inbox/GUIDE.md"]);
  assert.deepEqual(await matches("new matching"), []);
  await bucket.delete("notes/Inbox/GUIDE.md");
  assert.deepEqual(await matches("concurrent"), []);
  assert.deepEqual(await indexedRecent(env, 250, 2), []);
  await fill(env, true);
  assert.equal(await MIRROR_INDEX.prepare("SELECT count(*) AS n FROM mirror_notes WHERE dataset='default' AND path='Inbox/GUIDE.md'").first("n"), 0);
  assert.deepEqual(await matches("different", 8, other), ["Inbox/GUIDE.md"]);

  // An acknowledged R2 write is recoverable without erasing an overlapping
  // writer that still hasn't touched R2. A later PUT can retire the previous
  // owner even when both of them lost the final D1 response.
  const path = "recover.md";
  const apply = (content, ticket) => bucket.put("notes/" + path, content, {
    customMetadata: { mtime: "305", indexTicket: ticket },
  });
  const dirty = async () => (await MIRROR_INDEX.prepare("SELECT ticket FROM mirror_dirty WHERE path=? ORDER BY ticket")
    .bind(path).all()).results.map(row => row.ticket);
  const late = await beginNoteMutation(env, path);
  const interrupted = await beginNoteMutation(env, path);
  await apply("after crash", interrupted);
  await repairPendingNote(env, path);
  assert.deepEqual(await dirty(), [late]);
  const second = await beginNoteMutation(env, path, await bucket.head("notes/" + path));
  await apply("second crash", second);
  const third = await beginNoteMutation(env, path, await bucket.head("notes/" + path));
  await apply("third crash", third);
  await fill(env, true);
  assert.deepEqual(await dirty(), [late]);
  await apply("late writer is still searchable", late);
  assert.deepEqual(await matches("late writer"), [path]);
  await finishNoteMutation(env, path, late);
  assert.deepEqual(await dirty(), []);
  const deletion = await beginNoteMutation(env, path, await bucket.head("notes/" + path));
  await bucket.put("sync/tombstones/notes/" + path, "", { customMetadata: { indexTicket: deletion } });
  await bucket.delete("notes/" + path);
  await fill(env, true);
  assert.deepEqual(await dirty(), []);
  assert.deepEqual(await matches("late writer"), []);

  // Count actual binding calls, including batches containing several chunk
  // statements. Cloudflare counts one D1 query per batch for this quota.
  let queries = 0, widestBatch = 0;
  function counted(statement) {
    return {
      statement, bind: (...args) => counted(statement.bind(...args)),
      first: (...args) => { queries++; return statement.first(...args); },
      all: () => { queries++; return statement.all(); },
      run: () => { queries++; return statement.run(); },
    };
  }
  const limited = { ...other, MIRROR_DATASET_ID: "budget", MIRROR_INDEX: {
    prepare: sql => counted(MIRROR_INDEX.prepare(sql)),
    batch: statements => {
      queries++;
      widestBatch = Math.max(widestBatch, statements.length);
      return MIRROR_INDEX.batch(statements.map(item => item.statement));
    },
  } };
  for (let i = 0; i < 8; i++) {
    const text = i === 7 ? "界".repeat(1050000) + "最后的词" : "界".repeat(99000) + i;
    await OTHER.put("notes/0-" + i + ".md", text);
  }
  const first = await backfillIndex(limited, false);
  assert.equal(first.processed, 8);
  assert.ok(queries < 50, queries);
  assert.ok(widestBatch >= 6);
  await fill(limited);
  assert.deepEqual(await matches("最后的词", 2, limited), ["0-7.md"]);
});

test("packaged REST backfill and incremental writes partition data and credentials", async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({ cf: false, workers: [{
    name: "index-rest", modules: true,
    scriptPath: process.env.CA_TEST_PAYLOAD || fileURLToPath(new URL("../.wrangler-dry-run/index.js", import.meta.url)),
    compatibilityDate: "2026-08-29", compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
    d1Databases: ["MIRROR_INDEX"], r2Buckets: ["AI_MIRROR"], kvNamespaces: ["OAUTH_KV"],
    bindings: { MIRROR_READ_KEY: "read", MIRROR_TOKEN: "write", MIRROR_DATASETS: '{"work":"AI_MIRROR"}',
      DATASET_WORK_READ_KEY: "work-read", DATASET_WORK_WRITE_TOKEN: "work-write" },
  }] }));
  t.after(() => mf.dispose());
  const origin = await mf.ready;
  const call = (route, key, method = "GET", payload) => fetch(new URL(route, origin), {
    method, headers: { authorization: "Bearer " + key }, ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  for (const [prefix, read, write] of [["", "read", "write"], ["/datasets/work", "work-read", "work-write"]]) {
    assert.equal((await call(prefix + "/admin/index/backfill", read, "POST")).status, 403);
    assert.equal((await call(prefix + "/admin/index/backfill", prefix ? "write" : "work-write", "POST")).status, 401);
    assert.equal((await (await call(prefix + "/admin/index/backfill", write, "POST")).json()).done, true);
    assert.equal((await call(prefix + "/note", write, "PUT", { path: "equal.md", content: "Marker " + write })).status, 200);
    const matches = (await (await call(prefix + "/search?q=marker", read)).json()).matches;
    assert.deepEqual(matches.map(row => row.snippet), ["Marker " + write]);
  }
  assert.equal((await call("/note?path=equal.md", "write", "DELETE")).status, 200);
  assert.deepEqual((await (await call("/search?q=marker", "read")).json()).matches, []);
  assert.deepEqual((await (await call("/recent", "read")).json()).notes, []);
  assert.equal((await (await call("/datasets/work/recent", "work-read")).json()).notes[0].path, "equal.md");
});
