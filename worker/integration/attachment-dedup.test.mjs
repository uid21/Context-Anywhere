import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

test("attachment writes and checks share authorization, reference, version and tombstone rules", async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", port: 0, cf: false,
    workers: [{
      name: "attachment-dedup", modules: true,
      scriptPath: process.env.CA_TEST_PAYLOAD || fileURLToPath(new URL("../.wrangler-dry-run/index.js", import.meta.url)),
      compatibilityDate: "2026-08-29", compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
      r2Buckets: ["AI_MIRROR"], kvNamespaces: ["OAUTH_KV"],
      bindings: { MIRROR_TOKEN: "test-write", MIRROR_READ_KEY: "test-read" },
    }],
  }));
  t.after(() => mf.dispose());
  const origin = await mf.ready;
  const bucket = await mf.getR2Bucket("AI_MIRROR");
  const token = { Authorization: "Bearer test-write" };
  const putNote = (path, content, attachmentPaths) => fetch(new URL("/note", origin), {
    method: "PUT", headers: token, body: JSON.stringify({ path, content, attachmentPaths, mtime: 1 }),
  });
  const file = Buffer.from("first image"), path = "one/image.png";
  const hash = createHash("sha256").update(file).digest("hex");
  const upload = (method, { note = "one.md", asset = path, key = "test-write", mime = "image/png",
    mtime = "100", version = "0", data = file, check = hash } = {}) => {
    const target = new URL("/asset", origin);
    target.search = new URLSearchParams({ path: asset, note });
    return fetch(target, { method, headers: {
      Authorization: "Bearer " + key, "Content-Type": mime, "X-Mirror-Base-Version": version, "X-Mirror-Mtime": mtime,
      ...(method === "POST" ? { "X-Mirror-Check-Hash": check } : {}),
    }, ...(method === "PUT" ? { body: data } : {}) });
  };
  assert.equal((await putNote("one.md", "![[image.png]]", [path])).status, 200);
  assert.equal((await putNote("two.md", "![[image.png]]", [path])).status, 200);
  const first = await upload("PUT");
  assert.equal(first.status, 200);
  assert.equal((await first.json()).hash, hash);
  const firstR2 = await bucket.head("assets/" + path);
  for (const method of ["PUT", "POST"]) {
    const response = await upload(method, { note: "two.md", mtime: "200" });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.unchanged, true);
    assert.equal(result.mtime, 100);
    assert.equal(result.version, 1);
    assert.equal(result.sourceNote, "one.md");
    assert.equal((await bucket.head("assets/" + path)).version, firstR2.version);
    for (const [options, status] of [
      [{ key: "test-read" }, 403], [{ key: "invalid" }, 401], [{ note: "absent.md" }, 409],
      [{ version: "9" }, 409], [{ mtime: "10" }, 409], [{ asset: "other/image.png" }, 409],
    ]) assert.equal((await upload(method, options)).status, status);
  }
  assert.equal((await upload("POST", { check: "bad" })).status, 400);
  const pdf = "handout.pdf";
  assert.equal((await putNote("pdf.md", "![[handout.pdf]]", [pdf])).status, 200);
  for (const method of ["POST", "PUT"]) {
    assert.equal((await upload(method, { note: "pdf.md", asset: pdf, mime: "application/pdf" })).status, 403);
  }
  const miss = await upload("POST", { check: "0".repeat(64) });
  assert.equal(miss.status, 412);
  assert.deepEqual(await miss.json(), { bodyRequired: true, version: 1 });
  assert.equal((await bucket.head("assets/" + path)).version, firstR2.version);
  assert.equal((await upload("PUT", { data: Buffer.from("new image"), mtime: "200" }).then(r => r.json())).version, 2);
  const del = await fetch(new URL("/asset?path=" + encodeURIComponent(path) + "&mtime=300", origin), { method: "DELETE", headers: token });
  assert.equal(del.status, 200);
  assert.equal((await upload("POST", { mtime: "250" })).status, 409);
  assert.equal((await upload("POST", { mtime: "350" })).status, 412);
  assert.equal(await bucket.head("assets/" + path), null);
  assert.equal((await upload("PUT", { mtime: "350" }).then(r => r.json())).version, 4);

  await t.test("two devices creating the same image share one generation", async () => {
    const target = "race.png";
    await putNote("race.md", "![[race.png]]", [target]);
    const replies = await Promise.all([1, 2].map(() => upload("PUT", { note: "race.md", asset: target })));
    assert.deepEqual(replies.map(r => r.status), [200, 200]);
    const values = await Promise.all(replies.map(r => r.json()));
    assert.deepEqual(values.map(item => item.version), [1, 1]);
    assert.equal(values.filter(item => item.unchanged).length, 1);
  });

  await t.test("two devices changing one revision to different bytes cannot overwrite the winner", async () => {
    const target = "race.png";
    const replies = await Promise.all(["left", "right"].map(content =>
      upload("PUT", { note: "race.md", asset: target, version: "1", mtime: "200", data: Buffer.from(content) })));
    assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
    const winner = await replies.find(r => r.status === 200).json();
    const conflict = await replies.find(r => r.status === 409).json();
    assert.equal(winner.version, 2);
    assert.equal(conflict.current.version, 2);
    assert.equal((await bucket.head("assets/" + target)).customMetadata.hash, winner.hash);
  });
});
