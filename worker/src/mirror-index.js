const NOTE_PREFIX = "notes/";
const FILL_PAGE = 8;
const CANDIDATE_PAGE = 64;
const CHUNK_LENGTH = 48 * 1024;
// A single D1 transaction remains bounded even for unusually large Markdown.
// These notes always reach exact R2 verification for every search.
const MAX_INDEXED_LENGTH = 1024 * 1024;
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS mirror_progress (dataset TEXT PRIMARY KEY, epoch TEXT NOT NULL, cursor TEXT NOT NULL, phase TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS mirror_notes (id INTEGER PRIMARY KEY, dataset TEXT NOT NULL, path TEXT NOT NULL, folded_path TEXT NOT NULL, generation TEXT NOT NULL, seen TEXT NOT NULL DEFAULT '', mtime INTEGER NOT NULL DEFAULT 0, oversized INTEGER NOT NULL DEFAULT 0, UNIQUE(dataset, path))",
  "CREATE INDEX IF NOT EXISTS mirror_recent ON mirror_notes(dataset, mtime DESC, path)",
  "CREATE TABLE IF NOT EXISTS mirror_dirty (ticket TEXT PRIMARY KEY, dataset TEXT NOT NULL, path TEXT NOT NULL, retire TEXT NOT NULL DEFAULT '')",
  "CREATE INDEX IF NOT EXISTS mirror_dirty_paths ON mirror_dirty(dataset, path)",
  "CREATE TABLE IF NOT EXISTS mirror_chunks (id INTEGER PRIMARY KEY, note_id INTEGER NOT NULL REFERENCES mirror_notes(id) ON DELETE CASCADE, body TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS mirror_note_chunks ON mirror_chunks(note_id)",
  "CREATE VIRTUAL TABLE IF NOT EXISTS mirror_fts USING fts5(body, content='mirror_chunks', content_rowid='id', tokenize='trigram case_sensitive 1')",
  "CREATE TRIGGER IF NOT EXISTS mirror_chunk_add AFTER INSERT ON mirror_chunks BEGIN INSERT INTO mirror_fts(rowid, body) VALUES (new.id, new.body); END",
  "CREATE TRIGGER IF NOT EXISTS mirror_chunk_remove AFTER DELETE ON mirror_chunks BEGIN INSERT INTO mirror_fts(mirror_fts, rowid, body) VALUES ('delete', old.id, old.body); END",
];

function dataset(env) {
  return env.MIRROR_DATASET_ID ?? "default";
}

async function withSchema(db, operation) {
  try {
    return await operation();
  } catch (error) {
    if (!/no such table: (?:main\.)?mirror_/i.test(String(error))) throw error;
    await db.batch(SCHEMA.map(sql => db.prepare(sql)));
    return operation();
  }
}

export async function beginNoteMutation(env, path, previousNote, previousTombstone) {
  if (!env.MIRROR_INDEX) return null;
  const db = env.MIRROR_INDEX;
  const ticket = crypto.randomUUID();
  // The previous R2 PUT has already happened. Remember that proof *before*
  // replacing its token, even if this request also dies after writing R2.
  const applied = (previousNote ?? previousTombstone)?.customMetadata?.indexTicket;
  const writes = [db.prepare("INSERT INTO mirror_dirty(ticket,dataset,path) VALUES (?,?,?)")
    .bind(ticket, dataset(env), path)];
  if (applied) writes.push(db.prepare("UPDATE mirror_dirty SET retire='observed' WHERE ticket=? AND dataset=? AND path=?")
    .bind(applied, dataset(env), path));
  await withSchema(db, () => db.batch(writes));
  return ticket;
}

// Claim before reading R2. A later claim supersedes every older snapshot.
// Dirty tickets also cover writes interrupted between their R2 and D1 changes.
async function refreshNote(env, path, ticket, epoch = "") {
  const db = env.MIRROR_INDEX;
  const generation = crypto.randomUUID();
  const claim = db.prepare(`INSERT INTO mirror_notes(dataset,path,folded_path,generation) VALUES (?,?,?,?)
    ON CONFLICT(dataset,path) DO UPDATE SET generation=excluded.generation RETURNING id`)
    .bind(dataset(env), path, path.toLowerCase(), generation);
  const scope = dataset(env);
  const claims = [];
  if (!ticket) {
    // Repair has no outstanding R2 mutation, so anyone taking a newer
    // snapshot may safely finish this repair after a crash.
    ticket = crypto.randomUUID();
    claims.push(db.prepare("INSERT INTO mirror_dirty(ticket,dataset,path,retire) VALUES (?,?,?,?)")
      .bind(ticket, scope, path, generation));
  }
  claims.push(db.prepare("UPDATE mirror_dirty SET retire=? WHERE dataset=? AND path=? AND (retire<>'' OR ticket=?)")
    .bind(generation, scope, path, ticket), claim);
  const claimed = await withSchema(db, () => db.batch(claims));
  const { id } = claimed.at(-1).results[0];
  const object = await env.AI_MIRROR.get(NOTE_PREFIX + path);
  const writes = [];
  if (object) {
    const oversized = object.size > 4 * MAX_INDEXED_LENGTH;
    const folded = oversized ? "" : (await object.text()).toLowerCase();
    if (oversized) await object.body.cancel();
    const useLiveBody = oversized || folded.length > MAX_INDEXED_LENGTH;
    writes.push(db.prepare("DELETE FROM mirror_chunks WHERE note_id IN (SELECT id FROM mirror_notes WHERE id=? AND generation=?)")
      .bind(id, generation));
    if (!useLiveBody) {
      // JS limits queries to 100 UTF-16 units before folding. Overlap keeps
      // even expanded lowercase text and surrogate pairs across chunk edges.
      for (let i = 0; i < folded.length; i += CHUNK_LENGTH) {
        const chunk = folded.slice(Math.max(0, i - 300), i + CHUNK_LENGTH).replaceAll("\0", " ");
        writes.push(db.prepare("INSERT INTO mirror_chunks(note_id,body) SELECT id,? FROM mirror_notes WHERE id=? AND generation=?")
          .bind(chunk, id, generation));
      }
    }
    const mtime = Number(object.customMetadata?.mtime || object.uploaded?.getTime() || 0);
    writes.push(db.prepare("UPDATE mirror_notes SET mtime=?, oversized=?, seen=COALESCE(NULLIF(?,''),seen) WHERE id=? AND generation=?")
      .bind(Number.isFinite(mtime) ? mtime : 0, Number(useLiveBody), epoch, id, generation));
  } else {
    writes.push(db.prepare("DELETE FROM mirror_notes WHERE id=? AND generation=?").bind(id, generation));
  }
  const applied = object ?? await env.AI_MIRROR.head("sync/tombstones/notes/" + path);
  writes.unshift(db.prepare(`DELETE FROM mirror_dirty WHERE dataset=? AND path=?
    AND (retire=? OR (ticket=? AND EXISTS (SELECT 1 FROM mirror_notes WHERE id=? AND generation=?)))`)
    .bind(scope, path, generation, applied?.customMetadata?.indexTicket ?? "", id, generation));
  await db.batch(writes);
}

export async function finishNoteMutation(env, path, ticket) {
  if (ticket) await refreshNote(env, path, ticket);
}

export async function repairPendingNote(env, path) {
  const db = env.MIRROR_INDEX;
  if (!db) return;
  const pending = await withSchema(db, () => db.prepare("SELECT 1 FROM mirror_dirty WHERE dataset=? AND path=? LIMIT 1")
    .bind(dataset(env), path).first());
  if (pending) await refreshNote(env, path);
}

export async function backfillIndex(env, restart, requestedLimit) {
  const db = env.MIRROR_INDEX;
  const scope = dataset(env);
  const pageSize = Math.min(FILL_PAGE, Math.max(1, Math.trunc(Number(requestedLimit)) || FILL_PAGE));
  const start = restart ? "INSERT OR REPLACE" : "INSERT OR IGNORE";
  await withSchema(db, () => db.prepare(`${start} INTO mirror_progress VALUES (?,?,'','scan')`)
    .bind(scope, crypto.randomUUID()).run());
  const progress = () => db.prepare("SELECT epoch,cursor,phase FROM mirror_progress WHERE dataset=?").bind(scope).first();
  const state = await progress();
  if (state.phase === "ready") return { done: true, processed: 0 };
  let paths;
  let phase;
  let cursor = "";
  if (state.phase === "scan") {
    const page = await env.AI_MIRROR.list({ prefix: NOTE_PREFIX, cursor: state.cursor || undefined, limit: pageSize });
    paths = page.objects.map(object => object.key.slice(NOTE_PREFIX.length));
    cursor = page.truncated ? page.cursor : "";
    phase = page.truncated ? "scan" : "sweep";
  } else {
    const { results } = await db.prepare(`SELECT path FROM mirror_notes WHERE dataset=? AND seen<>? AND path>?
      UNION SELECT path FROM mirror_dirty WHERE dataset=? AND path>? ORDER BY path LIMIT ?`)
      .bind(scope, state.epoch, state.cursor, scope, state.cursor, pageSize).all();
    paths = results.map(row => row.path);
    phase = paths.length < pageSize ? "ready" : "sweep";
    cursor = paths.at(-1) ?? "";
  }
  for (const path of paths) await refreshNote(env, path, null, state.epoch);
  if (phase === "sweep" && paths.length < pageSize) {
    const unseen = await db.prepare(`SELECT 1 FROM mirror_notes WHERE dataset=? AND seen<>?
      UNION ALL SELECT 1 FROM mirror_dirty WHERE dataset=? LIMIT 1`).bind(scope, state.epoch, scope).first();
    if (!unseen) phase = "ready";
  }
  await db.prepare("UPDATE mirror_progress SET cursor=?, phase=? WHERE dataset=? AND epoch=? AND cursor=? AND phase=?")
    .bind(cursor, phase, scope, state.epoch, state.cursor, state.phase).run();
  return { done: (await progress()).phase === "ready", processed: paths.length };
}

export async function indexReady(env) {
  const db = env.MIRROR_INDEX;
  if (!db) return false;
  return (await withSchema(db, () => db.prepare("SELECT phase FROM mirror_progress WHERE dataset=?")
    .bind(dataset(env)).first("phase"))) === "ready";
}

export function searchMatch(path, text, mtime, query) {
  const index = text.toLowerCase().indexOf(query);
  if (index < 0 && !path.toLowerCase().includes(query)) return null;
  const start = Math.max(0, index - 160);
  return { path, mtime, snippet: text.slice(start, start + 700) };
}

// Lowercase expansion (İ → i + combining dot) changes snippet offsets.
// Keep separate positions in the folded and original streams, just as the
// existing JS search does. Only candidate snippets survive a chunk boundary.
export async function searchObject(path, object, query) {
  const mtime = Number(object.customMetadata?.mtime || 0);
  // Final sigma depends on surrounding cased letters across arbitrarily many
  // combining marks. These particular queries need whole-string JS folding.
  if (object.size <= MAX_INDEXED_LENGTH || /[σς]/u.test(query)) {
    return searchMatch(path, await object.text(), mtime, query);
  }
  let foldedTail = "", rawTail = "", first = "", snippet = "";
  let rawOffset = 0, foldedOffset = 0, start = null;
  for await (const chunk of object.body.pipeThrough(new TextDecoderStream())) {
    const folded = chunk.toLowerCase();
    const raw = rawTail + chunk;
    if (first.length < 700) first += chunk.slice(0, 700 - first.length);
    if (start === null) {
      const window = foldedTail + folded;
      const hit = window.indexOf(query);
      if (hit >= 0) start = Math.max(0, foldedOffset - foldedTail.length + hit - 160);
      foldedTail = query.length > 1 ? window.slice(1 - query.length) : "";
    }
    if (start !== null) {
      const from = start + snippet.length - (rawOffset - rawTail.length);
      snippet += raw.slice(from, from + 700 - snippet.length);
      if (snippet.length === 700) return { path, mtime, snippet };
    }
    foldedOffset += folded.length;
    rawOffset += chunk.length;
    rawTail = raw.slice(-1024);
  }
  if (start !== null) return { path, mtime, snippet };
  return path.toLowerCase().includes(query) ? { path, mtime, snippet: first } : null;
}

export async function indexedSearch(env, query, limit) {
  const scope = dataset(env);
  const normalized = query.replaceAll("\0", " ");
  const useTrigrams = Array.from(normalized).length >= 3;
  const bodyQuery = useTrigrams
    ? "SELECT c.note_id FROM mirror_fts(?) f JOIN mirror_chunks c ON c.id=f.rowid"
    : "SELECT c.note_id FROM mirror_chunks c JOIN mirror_notes n ON n.id=c.note_id WHERE n.dataset=? AND instr(c.body,?)>0";
  const bodyParams = useTrigrams ? ['"' + normalized.replaceAll('"', '""') + '"'] : [scope, normalized];
  const sql = `SELECT path FROM mirror_notes WHERE dataset=? AND path>? AND
    (oversized=1 OR instr(folded_path,?)>0 OR id IN (${bodyQuery}))
    UNION SELECT path FROM mirror_dirty WHERE dataset=? AND path>? ORDER BY path LIMIT ?`;
  const matches = [];
  let after = "";
  do {
    const { results } = await env.MIRROR_INDEX.prepare(sql)
      .bind(scope, after, normalized, ...bodyParams, scope, after, CANDIDATE_PAGE).all();
    for (const { path } of results) {
      // Never serve index copies. A direct R2 deletion or an old Worker can
      // invalidate any candidate between indexing and this read.
      const object = await env.AI_MIRROR.get(NOTE_PREFIX + path);
      if (object) {
        const match = await searchObject(path, object, query);
        if (match) matches.push(match);
        if (matches.length === limit) return matches;
      }
    }
    if (results.length < CANDIDATE_PAGE) return matches;
    after = results.at(-1).path;
  } while (true);
}

export async function indexedRecent(env, since, limit) {
  const scope = dataset(env);
  const db = env.MIRROR_INDEX;
  const rows = [];
  const verified = new Set();
  async function verify(paths) {
    for (let i = 0; i < paths.length; i += 8) {
      await Promise.all(paths.slice(i, i + 8).map(async ({ path }) => {
        if (verified.has(path)) return;
        verified.add(path);
        const obj = await env.AI_MIRROR.head(NOTE_PREFIX + path);
        if (!obj) return;
        const mtime = Number(obj.customMetadata?.mtime || obj.uploaded?.getTime() || 0);
        if (mtime >= since) rows.push({ path, mtime });
      }));
    }
    rows.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
  // A write interrupted before committing D1 may have *any* current mtime.
  const dirty = await db.prepare("SELECT DISTINCT path FROM mirror_dirty WHERE dataset=?").bind(scope).all();
  await verify(dirty.results);
  let lastTime = Number.MAX_VALUE;
  let lastPath = "";
  do {
    const { results } = await db.prepare(`SELECT path,mtime FROM mirror_notes WHERE dataset=? AND mtime>=?
      AND (mtime<? OR (mtime=? AND path>?)) ORDER BY mtime DESC,path LIMIT ?`)
      .bind(scope, since, lastTime, lastTime, lastPath, Math.min(limit, CANDIDATE_PAGE)).all();
    await verify(results);
    if (!results.length) break;
    ({ path: lastPath, mtime: lastTime } = results.at(-1));
    if (rows.length >= limit && rows[limit - 1].mtime >= lastTime) break;
  } while (true);
  return rows.slice(0, limit);
}
