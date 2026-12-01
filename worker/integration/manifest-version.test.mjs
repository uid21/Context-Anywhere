import assert from "node:assert/strict";
import test from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { beginManifestWrite, finishManifestWrite, readManifest, rebuildManifestVersion } from "../src/manifest-version.js";

test("conditional manifests use zero R2 lists and withhold validators across concurrent and interrupted R2 writes", async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({ cf: false, workers: [{
    name: "manifest-tests", modules: true, script: "export default {fetch(){return new Response()}}",
    compatibilityDate: "2026-08-29", d1Databases: ["MIRROR_INDEX"], r2Buckets: ["AI_MIRROR"],
  }] }));
  t.after(() => mf.dispose());
  const { MIRROR_INDEX, AI_MIRROR } = await mf.getBindings("manifest-tests");
  const env = { MIRROR_INDEX, MIRROR_DATASET_ID: "default", CF_VERSION_METADATA: { id: "v1" } };
  let lists = 0, duringList;
  async function list() {
    const groups = [];
    for (const prefix of ["notes/", "assets/", "sync/tombstones/notes/", "sync/tombstones/assets/"]) {
      lists++;
      groups.push((await AI_MIRROR.list({ prefix })).objects.map(o => o.key));
      if (duringList) {
        const run = duringList; duringList = undefined;
        await run();
      }
    }
    return groups;
  }
  const read = (tag, scope = env) => readManifest(new Request("https://unit.test/sync/manifest", {
    headers: tag ? { "If-None-Match": tag } : {},
  }), scope, list, (data, status, headers) => Response.json(data, { status, headers }));
  const initial = await read();
  const old = initial.headers.get("etag");
  assert.ok(old);
  assert.equal(lists, 4);
  const hit = await read('W/' + old, { ...env });
  assert.equal(hit.status, 304);
  assert.equal(await hit.text(), "");
  assert.equal(lists, 4);

  const first = await beginManifestWrite(env), second = await beginManifestWrite(env);
  await AI_MIRROR.put("notes/new.md", "a");
  await finishManifestWrite(env, second);
  const inFlight = await read(old);
  assert.equal(inFlight.status, 200);
  assert.equal(inFlight.headers.get("etag"), null);
  assert.deepEqual((await inFlight.json())[0], ["notes/new.md"]);
  await finishManifestWrite(env, first);
  const changed = (await read(old)).headers.get("etag");
  assert.ok(changed && changed !== old);

  duringList = async () => {
    const ticket = await beginManifestWrite(env);
    await AI_MIRROR.put("assets/new.gif", "x");
    await finishManifestWrite(env, ticket);
  };
  assert.equal((await read()).headers.get("etag"), null);
  const stable = (await read()).headers.get("etag");
  const remoteScope = { ...env, MIRROR_DATASET_ID: "other" };
  const otherTag = (await read(undefined, remoteScope)).headers.get("etag");
  assert.notEqual(otherTag, stable);
  const noop = await beginManifestWrite(env);
  await finishManifestWrite(env, noop, false);
  assert.equal((await read(stable)).status, 304);
  assert.equal((await read(stable, { ...env, CF_VERSION_METADATA: { id: "v2" } })).status, 200);

  await beginManifestWrite(env); // Simulate eviction after R2 changed, before the D1 completion.
  await AI_MIRROR.delete("notes/new.md");
  const interrupted = await read(stable);
  assert.equal(interrupted.status, 200);
  assert.equal(interrupted.headers.get("etag"), null);
  assert.deepEqual((await interrupted.json())[0], []);
  assert.equal((await read(otherTag, remoteScope)).status, 304);
  const seed = MIRROR_INDEX.prepare("INSERT INTO mirror_manifest_write(ticket,dataset) VALUES (?,?)");
  await MIRROR_INDEX.batch(Array.from({ length: 64 }, (_, i) => seed.bind("abandoned-" + i, "default")));
  assert.deepEqual(await rebuildManifestVersion(env), { done: false, retired: 64 });
  assert.deepEqual(await rebuildManifestVersion(env), { done: true, retired: 1 });
  const recovery = await read(stable);
  assert.equal(recovery.status, 200);
  assert.ok(recovery.headers.get("etag") && recovery.headers.get("etag") !== stable);
  assert.equal((await read(recovery.headers.get("etag"))).status, 304);
  assert.equal((await read(otherTag, remoteScope)).status, 304);
  const legacy = await read(stable, { ...env, MIRROR_INDEX: undefined });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.headers.get("etag"), null);
});
