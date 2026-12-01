const schema = [
  "CREATE TABLE IF NOT EXISTS mirror_manifest_version (dataset TEXT PRIMARY KEY, revision TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS mirror_manifest_write (ticket TEXT PRIMARY KEY, dataset TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS mirror_manifest_write_dataset ON mirror_manifest_write(dataset)",
];

async function initialized(db, op) {
  try { return await op(); }
  catch (error) {
    if (!/no such table: (?:main\.)?mirror_manifest_/.test(String(error))) throw error;
    await db.batch(schema.map(sql => db.prepare(sql)));
    return op();
  }
}

function setRevision(db, dataset, revision) {
  return db.prepare(`INSERT INTO mirror_manifest_version(dataset,revision) VALUES (?,?)
    ON CONFLICT(dataset) DO UPDATE SET revision=excluded.revision`).bind(dataset, revision);
}

export async function beginManifestWrite(env) {
  const db = env.MIRROR_INDEX;
  if (!db) return null;
  const ticket = crypto.randomUUID();
  await initialized(db, () => db.prepare("INSERT INTO mirror_manifest_write(ticket,dataset) VALUES (?,?)")
    .bind(ticket, env.MIRROR_DATASET_ID).run());
  return ticket;
}

export async function finishManifestWrite(env, ticket, changed = true) {
  if (!ticket) return;
  const db = env.MIRROR_INDEX, dataset = env.MIRROR_DATASET_ID;
  const remove = db.prepare("DELETE FROM mirror_manifest_write WHERE dataset=? AND ticket=?").bind(dataset, ticket);
  if (changed) await db.batch([setRevision(db, dataset, ticket), remove]);
  else await remove.run(); // A failed R2 precondition committed no mutation.
}

async function stableTag(env, origin) {
  const db = env.MIRROR_INDEX;
  if (!db) return null;
  const dataset = env.MIRROR_DATASET_ID;
  // Read revision and pending work in one snapshot on the D1 primary. Each
  // call starts a new session, including the check after listing R2.
  const read = () => db.withSession("first-primary").prepare(`SELECT
    (SELECT revision FROM mirror_manifest_version WHERE dataset=?) AS revision,
    EXISTS (SELECT 1 FROM mirror_manifest_write WHERE dataset=?) AS pending`).bind(dataset, dataset).first();
  let state = await initialized(db, read);
  if (state.pending) return null;
  if (!state.revision) {
    await db.prepare("INSERT OR IGNORE INTO mirror_manifest_version(dataset,revision) VALUES (?,?)")
      .bind(dataset, crypto.randomUUID()).run();
    state = await read();
  }
  if (state.pending) return null;
  const seed = JSON.stringify([1, origin, dataset, env.CF_VERSION_METADATA?.id || "", state.revision]);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed));
  return '"' + Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("") + '"';
}

async function readTag(env, origin) {
  try { return await stableTag(env, origin); }
  catch { return null; } // R2 can still serve a complete manifest during a D1 outage.
}

export async function readManifest(request, env, list, json) {
  const origin = new URL(request.url).origin;
  const before = await readTag(env, origin);
  const validators = request.headers.get("If-None-Match") || "";
  if (before && validators.split(",").some(item => item.trim().replace(/^W\//, "") === before || item.trim() === "*")) {
    return new Response(null, { status: 304, headers: { etag: before, "cache-control": "private, no-store", vary: "Authorization" } });
  }
  const manifest = await list(env);
  const headers = before && before === await readTag(env, origin) ? { etag: before, vary: "Authorization" } : {};
  return json(manifest, 200, headers);
}

// Maintenance after draining writers (including previous Worker versions).
// An interrupted R2 call has an unknown outcome; wall-clock age cannot prove
// it has ended. Read traffic keeps listing until an operator confirms the drain.
export async function rebuildManifestVersion(env) {
  const db = env.MIRROR_INDEX, dataset = env.MIRROR_DATASET_ID;
  const result = await initialized(db, () => db.batch([
    setRevision(db, dataset, crypto.randomUUID()),
    db.prepare(`DELETE FROM mirror_manifest_write WHERE ticket IN
      (SELECT ticket FROM mirror_manifest_write WHERE dataset=? LIMIT 64)`).bind(dataset),
    db.prepare("SELECT EXISTS(SELECT 1 FROM mirror_manifest_write WHERE dataset=?) AS remaining").bind(dataset),
  ]));
  return { done: !result[2].results[0].remaining, retired: result[1].meta.changes };
}
