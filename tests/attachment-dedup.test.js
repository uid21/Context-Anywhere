import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";

const obsidian = "data:text/javascript," + encodeURIComponent(`
  export class Plugin {} export class PluginSettingTab {} export class Modal {}
  export class Notice {} export class Setting {} export class TFile {}
  export const activeWindow = globalThis, activeDocument = null, getLanguage = null, requestUrl = null;
`);
const hook = registerHooks({ resolve(specifier, context, next) {
  return specifier === "obsidian" ? { url: obsidian, shortCircuit: true } : next(specifier, context);
} });
const { default: Plugin } = await import("../src/main.js");
hook.deregister();

const bytes = text => new TextEncoder().encode(text).buffer;
const digest = value => createHash("sha256").update(new Uint8Array(value)).digest("hex");
const note = { path: "one.md", stat: { mtime: 100 } };
const asset = { path: "images/one.png", extension: "png", stat: { size: 4, mtime: 100 } };
function client() {
  const plugin = new Plugin();
  Object.assign(plugin, {
    settings: { workerUrl: "https://example.invalid", token: "fixture", syncAttachments: true },
    inFlightNotes: new Map(), inFlightAssets: new Map(), shouldMirror: () => true,
    getReferencedAttachments: () => [asset],
    app: { vault: { read: async () => "text", readBinary: async () => bytes("data") }, metadataCache: { getFileCache: () => ({}) } },
    t: (_, params) => String(params.status), saveData: async () => {},
  });
  return plugin;
}

test("first upload, shared references, retries after reload and other-device changes use live remote checks", async () => {
  const plugin = client();
  await plugin.persistSettings();
  let stored, notePath, failProbe;
  const calls = [];
  plugin.api = async (route, request) => {
    const { method, body, headers } = request;
    if (route === "/note") return { status: 200, json: {} };
    notePath = new URL(route, "https://example.invalid").searchParams.get("note");
    calls.push(method);
    if (method === "POST") {
      assert.equal(body, undefined);
      if (failProbe) return { status: failProbe, json: {} };
      return headers["X-Mirror-Check-Hash"] === stored
        ? { status: 200, json: { unchanged: true, hash: stored } }
        : { status: 412, json: { bodyRequired: true, version: 3 } };
    }
    assert.equal(method, "PUT");
    stored = digest(body);
    return { status: 200, json: { hash: stored } };
  };
  assert.equal((await plugin.pushFile(note)).uploaded, 1);
  plugin.settings = structuredClone(plugin.settings);
  const other = { ...note, path: "two.md" };
  assert.equal((await plugin.pushFile(other)).uploaded, 0);
  assert.equal(notePath, "two.md");
  stored = digest(bytes("remote"));
  failProbe = 409;
  assert.equal((await plugin.pushFile(note)).attachmentFailures, 1);
  assert.deepEqual(plugin.settings.retryAttachmentNotes, [note.path]);
  failProbe = 0;
  assert.equal((await plugin.pushFile(note)).uploaded, 1);
  assert.deepEqual(plugin.settings.retryAttachmentNotes, []);
  plugin.app.vault.readBinary = async () => bytes("edit"); // Same length and mtime.
  assert.equal((await plugin.pushFile(note)).uploaded, 1);
  assert.deepEqual(calls, ["PUT", "POST", "POST", "POST", "PUT", "PUT"]);
});

test("a lost acknowledgement probes all retries, resending only the missing body", async () => {
  const plugin = client();
  await plugin.persistSettings();
  const second = { ...asset, path: "images/two.png" };
  plugin.getReferencedAttachments = () => [asset, second];
  const remote = new Map(), transferred = [];
  let interrupt = true;
  plugin.api = async (route, request) => {
    if (route === "/note") return { status: 200, json: {} };
    const path = new URL(route, "https://example.invalid").searchParams.get("path");
    if (request.method === "POST") {
      if (!remote.has(path)) return { status: 412, json: { bodyRequired: true, version: 0 } };
      return { status: 200, json: { unchanged: true, hash: remote.get(path) } };
    }
    transferred.push(path);
    if (interrupt && path === second.path) throw new Error("offline");
    remote.set(path, digest(request.body));
    if (interrupt) throw new Error("acknowledgement lost");
    return { status: 200, json: { hash: remote.get(path) } };
  };
  assert.equal((await plugin.pushFile(note)).attachmentFailures, 2);
  interrupt = false;
  assert.equal((await plugin.pushFile(note)).uploaded, 1);
  assert.deepEqual(transferred, [asset.path, second.path, second.path]);
});

test("old Workers fall back from an unknown probe to PUT, permission failures do not", async () => {
  const plugin = client();
  await plugin.persistSettings();
  plugin.settings.retryAttachmentNotes = [note.path];
  const calls = [];
  let status = 404;
  plugin.api = async (route, request) => {
    calls.push(request.method);
    return { status: request.method === "POST" ? status : 200, json: {} };
  };
  await plugin.uploadAttachment(note, asset, 0, { oneWay: true });
  status = 403;
  await assert.rejects(plugin.uploadAttachment(note, asset, 0, { oneWay: true }), /403/);
  assert.deepEqual(calls, ["POST", "PUT", "POST"]);
});

test("edits during an upload get a fresh read and share one pending follow-up", async () => {
  const plugin = client();
  await plugin.persistSettings();
  plugin.settings.syncAttachments = false;
  let content = "first";
  plugin.app.vault.read = async () => content;
  const started = Promise.withResolvers(), finish = Promise.withResolvers(), sent = [];
  plugin.api = async (route, request) => {
    sent.push(JSON.parse(request.body).content);
    if (sent.length === 1) {
      started.resolve();
      await finish.promise;
    }
    return { status: 200, json: {} };
  };
  const first = plugin.pushFile(note);
  await started.promise;
  content = "second";
  const second = plugin.pushFile(note);
  content = "third";
  const third = plugin.pushFile(note);
  finish.resolve();
  await Promise.all([first, second, third]);
  assert.deepEqual(sent, ["first", "third"]);
  assert.equal(plugin.inFlightNotes.size, 0);
});

test("simultaneous uploads from two source notes send shared bytes once and check both references", async () => {
  const plugin = client();
  await plugin.persistSettings();
  const calls = [];
  plugin.api = async (route, request) => {
    const source = new URL(route, "https://example.invalid").searchParams.get("note");
    calls.push([source, request.method]);
    return request.method === "PUT"
      ? { status: 200, json: { hash: digest(request.body) } }
      : { status: 200, json: { unchanged: true, hash: request.headers["X-Mirror-Check-Hash"] } };
  };
  const results = await Promise.all([note, { ...note, path: "other.md" }].map(source =>
    plugin.uploadAttachment(source, asset, 0, { oneWay: true })));
  assert.deepEqual(calls, [["one.md", "PUT"], ["other.md", "POST"]]);
  assert.deepEqual(results.map(result => result.uploaded), [1, 0]);
});

test("a two-way upload sends the same local snapshot used for the conflict decision", async () => {
  const plugin = client();
  await plugin.persistSettings();
  const snapshot = { binary: bytes("original"), mtime: 12 };
  plugin.app.vault.readBinary = async () => assert.fail("snapshot must not be reread");
  plugin.api = async (_, request) => {
    assert.equal(request.method, "PUT");
    assert.equal(request.body, snapshot.binary);
    assert.equal(request.headers["X-Mirror-Mtime"], "12");
    assert.equal(request.headers["X-Mirror-Base-Version"], "5");
    return { status: 200, json: { hash: digest(request.body) } };
  };
  assert.equal((await plugin.uploadAttachment(note, asset, 5, { snapshot })).uploaded, 1);
  assert.deepEqual(plugin.settings.oneWayAssetHashes, {});
});

test("a lost check response or an unrelated HTTP 412 leaves the note retryable without sending bytes", async () => {
  const plugin = client();
  await plugin.persistSettings();
  plugin.settings.oneWayAssetHashes[asset.path] = digest(bytes("data"));
  const actions = ["disconnect", "invalid", "retry", "write"];
  plugin.api = async (route, request) => {
    if (route === "/note") return { status: 200, json: {} };
    const action = actions.shift();
    if (action === "write") {
      assert.equal(request.method, "PUT");
      assert.equal(request.headers["X-Mirror-Base-Version"], "7");
      return { status: 200, json: { hash: digest(request.body) } };
    }
    assert.equal(request.method, "POST");
    if (action === "disconnect") throw Error("connection lost");
    if (action === "invalid") return { status: 412, json: { error: "other precondition" } };
    return { status: 412, json: { bodyRequired: true, version: 7 } };
  };
  for (let i = 0; i < 2; i++) {
    assert.equal((await plugin.pushFile(note)).attachmentFailures, 1);
    assert.deepEqual(plugin.settings.retryAttachmentNotes, [note.path]);
  }
  assert.equal((await plugin.pushFile(note)).uploaded, 1);
  assert.deepEqual(actions, []);
  assert.deepEqual(plugin.settings.retryAttachmentNotes, []);
});

test("conditional manifests are scoped to the endpoint and token and return fresh objects", async () => {
  const plugin = client();
  const sent = [];
  let status, etag, revision = 1;
  plugin.api = async (_, options) => {
    sent.push(options.headers?.["If-None-Match"] || null);
    return { status, headers: etag ? { ETag: etag } : {},
      get json() {
        assert.equal(status, 200, "a 304 has no JSON body");
        return { schema: 1, notes: [{ path: "one.md", version: revision }] };
      } };
  };
  status = 200; etag = '"one"';
  const first = await plugin.fetchSyncManifest();
  first.notes[0].version = 999;
  status = 304;
  assert.equal((await plugin.fetchSyncManifest()).notes[0].version, 1);
  (await plugin.fetchSyncManifest()).notes.length = 0;
  status = 200; revision = 2; etag = '"two"';
  assert.equal((await plugin.fetchSyncManifest()).notes[0].version, 2);
  etag = null;
  await plugin.fetchSyncManifest();
  etag = '"new"';
  await plugin.fetchSyncManifest(); // Legacy 200 dropped the old cache.
  plugin.settings.token = "another token";
  await plugin.fetchSyncManifest();
  plugin.settings.workerUrl += "/source/other";
  await plugin.fetchSyncManifest();
  assert.deepEqual(sent, [null, '"one"', '"one"', '"one"', '"two"', null, null, null]);
  plugin.settings.token = "third token";
  status = 304;
  await assert.rejects(plugin.fetchSyncManifest(), /HTTP 304/);
});
