import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { boundRegistrationBody } from "../src/oauth-registration.js";

const limit = 1024 * 1024;
const origin = "https://client.example";
const payload = process.env.CA_TEST_PAYLOAD || fileURLToPath(new URL("../.wrangler-dry-run/index.js", import.meta.url));

test("registration accepts exactly 1 MiB and returns the OAuth 413 above it", async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", port: 0, cf: false,
    workers: [{ name: "registration-size", modules: true, scriptPath: payload, compatibilityDate: "2026-08-29",
      compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"], kvNamespaces: ["OAUTH_KV"] }],
  }));
  t.after(() => mf.dispose());
  const url = new URL("/oauth/register?test=boundary", await mf.ready);
  const metadata = JSON.stringify({ client_name: "边界", redirect_uris: ["http://localhost/callback"], token_endpoint_auth_method: "none" });
  const bytes = Buffer.from(metadata + " ".repeat(limit - Buffer.byteLength(metadata)));
  const register = (parts) => fetch(url, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, duplex: "half",
    body: new ReadableStream({ start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    } }),
  });
  const accepted = await register([bytes]);
  assert.equal(accepted.status, 201, await accepted.clone().text());
  assert.equal((await accepted.json()).client_name, "边界");
  const refused = await register([bytes, Buffer.from(" ")]);
  assert.equal(refused.status, 413);
  assert.equal((await refused.json()).error, "invalid_request");
  assert.equal(refused.headers.get("access-control-allow-origin"), origin);
  for (const name of ["access-control-allow-methods", "access-control-allow-headers", "access-control-expose-headers",
    "access-control-max-age", "content-type", "cache-control", "pragma"]) {
    assert.equal(refused.headers.get(name), accepted.headers.get(name), name);
  }
  const clients = await (await mf.getKVNamespace("OAUTH_KV")).list({ prefix: "client:" });
  assert.equal(clients.keys.length, 1);
});

test("registration stops reading on declared or measured overflow", async () => {
  for (const declared of [String(limit + 1), null, "16"]) {
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream({
      pull(controller) {
        pulls++;
        assert.ok(pulls <= 2);
        controller.enqueue(new Uint8Array(pulls === 1 ? limit : 1));
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const headers = declared === null ? {} : { "Content-Length": declared };
    const request = new Request("https://mirror.example/oauth/register", { method: "POST", duplex: "half", headers, body });
    const pending = [];
    const response = await boundRegistrationBody(request, { waitUntil: promise => pending.push(promise) });
    await Promise.all(pending);
    assert.equal(response.status, 413);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    assert.equal(pulls, declared === String(limit + 1) ? 0 : 2);
    assert.equal(cancelled, true);
  }
});
