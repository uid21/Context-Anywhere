import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const obsidian = "data:text/javascript," + encodeURIComponent(`
  export class Plugin {} export class PluginSettingTab {} export class Modal {}
  export class Notice {} export class Setting {} export class TFile {}
  export const requestUrl = null, activeDocument = null, activeWindow = null, getLanguage = null;
`);
const hook = registerHooks({ resolve(specifier, context, next) {
  return specifier === "obsidian" ? { url: obsidian, shortCircuit: true } : next(specifier, context);
} });
const { default: Plugin } = await import("../src/main.js");
hook.deregister();

test("a failed attachment leaves its note successful and eligible for a later incremental sync", async () => {
  const plugin = new Plugin();
  const note = { path: "one.md", stat: { mtime: 1 } };
  const files = ["first.png", "second.png"].map(path => ({ path, stat: { mtime: 1 } }));
  let attempts = [], fail = true;
  let saved;
  Object.assign(plugin, {
    settings: { workerUrl: "https://example.invalid", token: "test", syncAttachments: true, retryAttachmentNotes: [] },
    app: { vault: { getMarkdownFiles: () => [note], read: async () => "test" }, metadataCache: { getFileCache: () => ({}) } },
    inFlightNotes: new Map(), shouldMirror: () => true, getReferencedAttachments: () => files,
    api: async () => ({ status: 200, json: { version: 1 } }),
    saveData: async settings => { saved = structuredClone(settings); },
    uploadAttachment: async (source, file) => {
      attempts.push(file.path);
      if (fail && file === files[0]) throw new Error("temporary upload failure");
      return { uploaded: 1, skipped: 0 };
    },
  });
  assert.deepEqual(await plugin.syncAll(), { ok: 1, failed: 0, attachments: 1, skipped: 0, attachmentFailures: 1 });
  assert.deepEqual(attempts, ["first.png", "second.png"]);
  assert.deepEqual(saved.retryAttachmentNotes, [note.path]);
  assert.ok(saved.lastPeriodicSyncAt > note.stat.mtime);
  fail = false;
  attempts = [];
  plugin.settings = saved;
  assert.equal((await plugin.syncAll(false, { changedOnly: true })).attachments, 2);
  assert.deepEqual(saved.retryAttachmentNotes, []);
  assert.equal((await plugin.syncAll(false, { changedOnly: true })).ok, 0);
});

test("two-way sync observes a receiving vault first, then publishes changed native link destinations", async () => {
  const plugin = new Plugin();
  const note = { path: "one.md", stat: { mtime: 1 } };
  let cache = null, targets = [], attempts = 0, offline = true;
  const settings = { syncAttachments: true, attachmentRelations: {}, syncState: { notes: {} }, pendingDeletes: { notes: {} } };
  Object.assign(plugin, {
    settings, shouldMirror: () => true, shouldMirrorPath: () => true,
    app: { vault: { getMarkdownFiles: () => [note] }, metadataCache: { getFileCache: () => cache } },
    localNoteSnapshot: async () => ({ file: note, hash: "same", mtime: 1 }),
    getReferencedAttachments: () => targets.map(path => ({ path })),
    pushFile: async (_file, version, includeAttachments) => {
      assert.equal(version, 4);
      assert.equal(includeAttachments, false);
      attempts++;
      if (offline) throw Error("offline");
      settings.attachmentRelations[note.path] = JSON.stringify(targets);
    },
  });
  const run = () => plugin.syncNotes({ notes: [{ path: note.path, hash: "same", version: 4 }], deletedNotes: [] }, {});
  await run();
  assert.deepEqual(settings.attachmentRelations, {});
  cache = {};
  targets = ["one/pic.png"];
  await run();
  assert.equal(attempts, 0);
  targets = ["two/pic.png"];
  await assert.rejects(run(), /offline/);
  assert.equal(settings.attachmentRelations[note.path], '["one/pic.png"]');
  offline = false;
  await run();
  await run();
  assert.equal(attempts, 2);
  targets = [];
  await run();
  assert.equal(settings.attachmentRelations[note.path], "[]");
});
