import {
  McpServer, createMcpHandler, hostHeaderValidationResponse, originValidationResponse,
  localhostAllowedHostnames, localhostAllowedOrigins,
} from "@modelcontextprotocol/server";
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { boundRegistrationBody, REGISTRATION_PATH } from "./oauth-registration.js";
import { z } from "zod";
import { referencedAssetPaths } from "./references.js";
import {
  backfillIndex, beginNoteMutation, finishNoteMutation, indexedRecent, indexedSearch, indexReady, repairPendingNote, searchObject,
} from "./mirror-index.js";
import { readKeys, refreshReadKeys, syncReadKeys } from "./read-keys.js";
import { configuredDataset, datasetEnvironment, isSourceCredential } from "./datasets.js";
import { beginManifestWrite, finishManifestWrite, readManifest, rebuildManifestVersion } from "./manifest-version.js";
import { authorizationRedirect, escapeHtml, html, OAUTH_REFRESH_TOKEN_TTL } from "./oauth-response.js";

const JSON_HEADERS = {
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
};

const NOTE_PREFIX = "notes/";
const ASSET_PREFIX = "assets/";
const NOTE_TOMBSTONE_PREFIX = "sync/tombstones/notes/";
const ASSET_TOMBSTONE_PREFIX = "sync/tombstones/assets/";
const SYNC_SCHEMA_VERSION = 1;
const OAUTH_SCOPE = "mcp:read";
const CSRF_COOKIE = "__Host-obsidian_mirror_csrf";
const MEBIBYTE = 1024 * 1024;
// Tools take only a few short scalar arguments. Bound both parsing and validation,
// including the older MCP protocol supported by existing clients.
const MAX_MCP_REQUEST_BYTES = 64 * 1024;
const MAX_MCP_TOOL_ELEMENTS = 128;
const ATTACHMENT_TYPES = new Map([
  [".gif", { mime: "image/gif", maxBytes: 8 * MEBIBYTE, mode: "image" }],
  [".jpeg", { mime: "image/jpeg", maxBytes: 8 * MEBIBYTE, mode: "image" }],
  [".jpg", { mime: "image/jpeg", maxBytes: 8 * MEBIBYTE, mode: "image" }],
  [".pdf", { mime: "application/pdf", maxBytes: 8 * MEBIBYTE, mode: "pdf" }],
  [".png", { mime: "image/png", maxBytes: 8 * MEBIBYTE, mode: "image" }],
  [".webp", { mime: "image/webp", maxBytes: 8 * MEBIBYTE, mode: "image" }],
]);

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

function cookieValue(request, name) {
  const cookie = request.headers.get("cookie") || "";
  for (const part of cookie.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return null;
}

async function secureSecretEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const encoder = new TextEncoder();
  const [leftHash, rightHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  const a = new Uint8Array(leftHash);
  const b = new Uint8Array(rightHash);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a[index] ^ b[index];
  return difference === 0;
}

function authorizationErrorRedirect(oauthRequest, error, description) {
  const redirect = new URL(oauthRequest.redirectUri);
  redirect.searchParams.set("error", error);
  redirect.searchParams.set("error_description", description);
  redirect.searchParams.set("state", oauthRequest.state);
  if (oauthRequest.issuer) redirect.searchParams.set("iss", oauthRequest.issuer);
  return authorizationRedirect(redirect.toString(), {
    "set-cookie": `${CSRF_COOKIE}=; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=0`,
  });
}

function renderAuthorizationPage(request, client, csrf, error = "", status = 200) {
  const url = new URL(request.url);
  const action = escapeHtml(`${url.pathname}${url.search}`);
  const clientName = escapeHtml(client.clientName || "MCP client");
  const errorBlock = error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : "";
  const body = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>授权 Obsidian AI Mirror</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #111827; color: #f9fafb; }
    main { width: min(92vw, 430px); box-sizing: border-box; padding: 28px; border: 1px solid #374151; border-radius: 18px; background: #1f2937; box-shadow: 0 18px 60px #0008; }
    h1 { margin: 0 0 12px; font-size: 1.45rem; }
    p { line-height: 1.55; color: #d1d5db; }
    code { color: #bfdbfe; }
    label { display: block; margin: 22px 0 8px; font-weight: 650; }
    input { width: 100%; box-sizing: border-box; padding: 12px; border: 1px solid #4b5563; border-radius: 10px; background: #111827; color: #fff; font: inherit; }
    .actions { display: flex; gap: 10px; margin-top: 22px; }
    button { flex: 1; padding: 11px; border: 0; border-radius: 10px; font: inherit; font-weight: 700; cursor: pointer; }
    button[value="allow"] { background: #3b82f6; color: #fff; }
    button[value="deny"] { background: #374151; color: #e5e7eb; }
    .error { color: #fecaca; background: #7f1d1d; padding: 10px; border-radius: 8px; }
    .scope { font-size: .92rem; color: #9ca3af; }
  </style>
</head>
<body>
  <main>
    <h1>授权读取 AI 镜像</h1>
    <p><strong>${clientName}</strong> 请求只读访问独立的 Obsidian AI Mirror。</p>
    <p class="scope">权限：搜索和读取已筛选上传的笔记与允许的附件。不能写入镜像，也不能访问加密主库。</p>
    ${errorBlock}
    <form method="post" action="${action}">
      <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
      <label for="password">镜像读取密码</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
      <div class="actions">
        <button type="submit" name="decision" value="deny" formnovalidate>拒绝</button>
        <button type="submit" name="decision" value="allow">授权</button>
      </div>
    </form>
  </main>
</body>
</html>`;
  return html(body, status, {
    "set-cookie": `${CSRF_COOKIE}=${csrf}; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=600`,
  });
}

function bearer(request) {
  const header = request.headers.get("authorization") || "";
  return header.startsWith("Bearer ") ? header.slice(7) : null;
}

function authorizationMode(request, env) {
  const token = bearer(request);
  if (!token) return null;
  const read = readKeys(env).find(key => key.value === token);
  if ((read || token === env.MIRROR_TOKEN) && isSourceCredential(env, token)) return null;
  if (token === env.MIRROR_TOKEN) return read ? null : "write";
  if (read) return read.slot;
  return null;
}

function cleanRelativePath(path) {
  if (typeof path !== "string") return null;
  const value = path.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!value || value.includes("\0")) return null;
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) return null;
  return parts.join("/");
}

function cleanNotePath(path) {
  const value = cleanRelativePath(path);
  if (!value || !value.toLowerCase().endsWith(".md")) return null;
  return value;
}

function attachmentPolicy(path) {
  const value = cleanRelativePath(path);
  if (!value) return null;
  const dot = value.lastIndexOf(".");
  if (dot < 0) return null;
  const policy = ATTACHMENT_TYPES.get(value.slice(dot).toLowerCase());
  return policy ? { ...policy, path: value } : null;
}

function noteKey(path) {
  return `${NOTE_PREFIX}${path}`;
}

function assetKey(path) {
  return `${ASSET_PREFIX}${path}`;
}

function noteTombstoneKey(path) {
  return `${NOTE_TOMBSTONE_PREFIX}${path}`;
}

function assetTombstoneKey(path) {
  return `${ASSET_TOMBSTONE_PREFIX}${path}`;
}

function metadataNumber(object, key, fallback = 0) {
  return Number(object?.customMetadata?.[key] || fallback || 0);
}

function syncMetadata(object, prefix) {
  return {
    path: object.key.slice(prefix.length),
    mtime: metadataNumber(object, "mtime", object.uploaded?.getTime?.()),
    version: metadataNumber(object, "version", 1),
    hash: object.customMetadata?.hash || null,
    deviceId: object.customMetadata?.deviceId || "legacy",
  };
}

async function sha256Hex(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function textResult(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function toolError(message) {
  return { isError: true, content: [{ type: "text", text: message }] };
}

async function listAll(env, prefix) {
  let cursor;
  const objects = [];
  do {
    const page = await env.AI_MIRROR.list({
      prefix,
      cursor,
      limit: 1000,
      include: ["customMetadata"],
    });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}

async function getNote(env, path, withRelations = false) {
  const obj = await env.AI_MIRROR.get(noteKey(path));
  if (!obj) return null;
  const content = await obj.text();
  return {
    path,
    content,
    ...(withRelations ? { relation: obj.customMetadata?.relation, pathsHash: obj.customMetadata?.pathsHash } : {}),
    mtime: Number(obj.customMetadata?.mtime || 0),
    version: Number(obj.customMetadata?.version || 1),
    hash: obj.customMetadata?.hash || await sha256Hex(content),
    deviceId: obj.customMetadata?.deviceId || "legacy",
    uploaded: obj.uploaded?.toISOString?.() || null,
  };
}

async function syncManifest(env) {
  const [notes, assets, deletedNotes, deletedAssets] = await Promise.all([
    listAll(env, NOTE_PREFIX),
    listAll(env, ASSET_PREFIX),
    listAll(env, NOTE_TOMBSTONE_PREFIX),
    listAll(env, ASSET_TOMBSTONE_PREFIX),
  ]);
  return {
    schema: SYNC_SCHEMA_VERSION,
    notes: notes.map((object) => syncMetadata(object, NOTE_PREFIX)),
    assets: assets.map((object) => ({
      ...syncMetadata(object, ASSET_PREFIX),
      sourceNote: object.customMetadata?.sourceNote || null,
      contentType: object.customMetadata?.contentType || "application/octet-stream",
      size: Number(object.customMetadata?.size || object.size || 0),
    })),
    deletedNotes: deletedNotes.map((object) => syncMetadata(object, NOTE_TOMBSTONE_PREFIX)),
    deletedAssets: deletedAssets.map((object) => syncMetadata(object, ASSET_TOMBSTONE_PREFIX)),
  };
}

function incomingSyncFields(source = {}) {
  return {
    deviceId: String(source.deviceId || "legacy").slice(0, 120),
    baseVersion: Math.max(0, Number(source.baseVersion || 0)),
    mtime: Math.max(0, Number(source.mtime || Date.now())),
  };
}

function conflictResponse(current, reason = "remote version changed") {
  return json({ error: "sync conflict", reason, current }, 409);
}

async function recentNotes(env, days, limit) {
  const since = Date.now() - days * 86400000;
  if (await indexReady(env)) return indexedRecent(env, since, limit);
  const objects = await listAll(env, NOTE_PREFIX);
  return objects
    .map((object) => ({
      path: object.key.slice(NOTE_PREFIX.length),
      mtime: Number(object.customMetadata?.mtime || object.uploaded?.getTime?.() || 0),
    }))
    .filter((row) => row.mtime >= since)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit);
}

async function searchNotes(env, query, limit) {
  const q = query.trim().toLowerCase();
  if (await indexReady(env)) return indexedSearch(env, q, limit);
  const objects = await listAll(env, NOTE_PREFIX);
  const matches = [];
  for (const object of objects) {
    if (matches.length >= limit) break;
    const path = object.key.slice(NOTE_PREFIX.length);
    const note = await env.AI_MIRROR.get(object.key);
    if (!note) continue;
    const match = await searchObject(path, note, q);
    if (match) matches.push(match);
  }
  return matches;
}

function pdfOptedIn(content) {
  const frontmatter = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] || "";
  return /^ai-attachments:\s*(true|yes|on)\s*$/im.test(frontmatter);
}

function validAttachmentPaths(paths) {
  return Array.isArray(paths) && paths.every(path => typeof path === "string" && attachmentPolicy(path)?.path === path);
}

function relationKey(path, id) {
  return `references-v2/${id}/${path}`;
}

function publishedRelationKey(path, relation) {
  return relation && relation !== "legacy" ? relationKey(path, relation) : null;
}

async function exactAttachmentPaths(env, note) {
  if (note.relation === "legacy") return null;
  const published = publishedRelationKey(note.path, note.relation);
  const index = await env.AI_MIRROR.get(published || `references/${note.path}`);
  if (!index || index.customMetadata?.noteHash !== note.hash) {
    if (index) await index.body.cancel();
    if (published) throw new Error("Published attachment index unavailable. Retry the request.");
    return null;
  }
  const data = await index.text();
  const digest = await sha256Hex(data);
  if (digest !== index.customMetadata?.pathsHash || (published && digest !== note.pathsHash)) {
    throw new Error("Attachment index checksum mismatch. Retry the request.");
  }
  const paths = JSON.parse(data);
  if (!validAttachmentPaths(paths)) throw new Error("Invalid stored attachment paths. Retry the request.");
  return paths;
}

// Legacy uploads include the proposed destination so a first upload can resolve.
// Include existing candidates as well: the list and write routes must agree on
// ambiguous basenames even when another folder already contains a matching file.
async function attachmentRelation(env, note, proposedPath) {
  const exact = await exactAttachmentPaths(env, note);
  if (exact !== null) return { paths: new Set(exact) };
  if (!note.content.includes("[[") && !note.content.includes("](")) return { paths: new Set() };
  const objects = await listAll(env, ASSET_PREFIX);
  const candidates = new Set(objects.map(obj => obj.key.slice(ASSET_PREFIX.length)));
  if (proposedPath) candidates.add(proposedPath);
  return { paths: referencedAssetPaths(note.content, note.path, candidates), objects };
}

async function listNoteAttachments(env, notePath) {
  const note = await getNote(env, notePath, true);
  if (!note) return [];
  const relation = await attachmentRelation(env, note);
  const allowPdf = pdfOptedIn(note.content);
  const allowed = path => {
    const policy = attachmentPolicy(path);
    return policy?.path === path && (policy.mode !== "pdf" || allowPdf);
  };
  const objects = [];
  if (relation.objects) {
    for (const object of relation.objects) {
      const path = object.key.slice(ASSET_PREFIX.length);
      if (relation.paths.has(path) && allowed(path)) objects.push(object);
    }
  } else {
    const paths = [...relation.paths].filter(allowed);
    for (let offset = 0; offset < paths.length; offset += 16) {
      const page = await Promise.all(paths.slice(offset, offset + 16).map(path => env.AI_MIRROR.head(assetKey(path))));
      objects.push(...page.filter(Boolean));
    }
  }
  return objects
    .map((object) => ({
      path: object.key.slice(ASSET_PREFIX.length),
      contentType: object.customMetadata?.contentType || "application/octet-stream",
      size: Number(object.customMetadata?.size || object.size || 0),
      mtime: Number(object.customMetadata?.mtime || 0),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  }
  return btoa(binary);
}

async function readAttachmentForMcp(env, path) {
  const policy = attachmentPolicy(path);
  if (!policy) return toolError("Attachment path or type is not allowed.");
  const object = await env.AI_MIRROR.get(assetKey(policy.path));
  if (!object) return toolError("Attachment not found in the AI mirror.");
  if (object.size > policy.maxBytes) return toolError("Attachment exceeds the mirror retrieval limit.");
  const mimeType = object.customMetadata?.contentType || object.httpMetadata?.contentType || policy.mime;
  const data = arrayBufferToBase64(await object.arrayBuffer());
  if (policy.mode === "image") return { content: [{ type: "image", data, mimeType }] };
  return {
    content: [{
      type: "resource",
      resource: { uri: `mirror://attachment/${encodeURIComponent(policy.path)}`, blob: data, mimeType },
    }],
  };
}

function createMirrorServer(env) {
  const server = new McpServer({ name: "Context Anywhere", version: "4.0.0" }, {
    maxToolInputElements: MAX_MCP_TOOL_ELEMENTS,
  });
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool(
    "search_notes",
    {
      title: "Search mirrored Obsidian notes",
      description: "Search only the selected Markdown notes in the separate AI mirror. It cannot access the encrypted main vault.",
      inputSchema: {
        query: z.string().min(1).max(100),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: readOnly,
    },
    async ({ query, limit }) => textResult({ query, matches: await searchNotes(env, query, limit ?? 20) }),
  );

  server.registerTool(
    "get_note",
    {
      title: "Read a mirrored Obsidian note",
      description: "Read one Markdown note by its vault-relative path from the separate AI mirror.",
      inputSchema: { path: z.string().min(1).max(500) },
      annotations: readOnly,
    },
    async ({ path }) => {
      const clean = cleanNotePath(path);
      if (!clean) return toolError("Invalid Markdown note path.");
      const note = await getNote(env, clean);
      return note ? textResult(note) : toolError("Note not found in the AI mirror.");
    },
  );

  server.registerTool(
    "recent_notes",
    {
      title: "List recent mirrored Obsidian notes",
      description: "List recently modified Markdown notes in the separate AI mirror.",
      inputSchema: {
        days: z.number().int().min(1).max(365).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: readOnly,
    },
    async ({ days, limit }) => textResult({
      days: days ?? 1,
      notes: await recentNotes(env, days ?? 1, limit ?? 50),
    }),
  );

  server.registerTool(
    "list_note_attachments",
    {
      title: "List mirrored attachments for a note",
      description: "List only referenced, allow-listed attachments already copied to the separate AI mirror.",
      inputSchema: { notePath: z.string().min(1).max(500) },
      annotations: readOnly,
    },
    async ({ notePath }) => {
      const clean = cleanNotePath(notePath);
      if (!clean) return toolError("Invalid Markdown note path.");
      return textResult({ notePath: clean, attachments: await listNoteAttachments(env, clean) });
    },
  );

  server.registerTool(
    "read_attachment",
    {
      title: "Read a mirrored note attachment",
      description: "Read one allow-listed image or opted-in PDF already copied to the separate AI mirror.",
      inputSchema: { path: z.string().min(1).max(500) },
      annotations: readOnly,
    },
    async ({ path }) => readAttachmentForMcp(env, path),
  );

  return server;
}

async function handleRest(request, env, url, auth) {
  if (request.method === "POST" && url.pathname === "/admin/manifest/rebuild") {
    if (auth !== "write") return json({ error: "write token required" }, 403);
    if (!env.MIRROR_INDEX) return json({ error: "MIRROR_INDEX is unbound" }, 409);
    if (request.headers.get("X-Mirror-Writers-Drained") !== "1") return json({ error: "drain writers before rebuilding" }, 409);
    return json(await rebuildManifestVersion(env));
  }
  if (request.method === "POST" && url.pathname === "/admin/index/backfill") {
    if (auth !== "write") return json({ error: "write token required" }, 403);
    if (!env.MIRROR_INDEX) return json({ error: "MIRROR_INDEX is unbound" }, 409);
    return json(await backfillIndex(env, url.searchParams.get("restart") === "1", url.searchParams.get("limit")));
  }
  if (request.method === "GET" && url.pathname === "/health") {
    if (env.MIRROR_DATASET_ID !== "default") {
      return json({ ok: true, service: "obsidian-ai-mirror", dataset: env.MIRROR_DATASET_ID });
    }
    return json({ ok: true, service: "obsidian-ai-mirror", mcp: "/mcp", readKeySlots: 2, readKeySyncVersion: 1,
      ...(typeof auth === "number" ? { readKeySlot: auth } : {}) });
  }

  if (request.method === "GET" && url.pathname === "/sync/manifest") {
    return readManifest(request, env, syncManifest, json);
  }

  if (request.method === "GET" && url.pathname === "/recent") {
    const days = Math.min(365, Math.max(1, Number(url.searchParams.get("days") || 1)));
    return json({ days, notes: await recentNotes(env, days, 100) });
  }

  if (request.method === "GET" && url.pathname === "/search") {
    const query = (url.searchParams.get("q") || "").trim();
    if (!query || query.length > 100) return json({ error: "invalid q" }, 400);
    return json({ q: query, matches: await searchNotes(env, query, 50) });
  }

  if (request.method === "GET" && url.pathname === "/note") {
    const path = cleanNotePath(url.searchParams.get("path"));
    if (!path) return json({ error: "invalid path" }, 400);
    const note = await getNote(env, path);
    return note ? json(note) : json({ error: "not found" }, 404);
  }

  if (request.method === "PUT" && url.pathname === "/note") {
    if (auth !== "write") return json({ error: "write token required" }, 403);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "invalid json" }, 400);
    }
    const path = cleanNotePath(body.path);
    if (!path || typeof body.content !== "string") return json({ error: "invalid note" }, 400);
    const sync = incomingSyncFields(body);
    const key = noteKey(path);
    const tombstoneKey = noteTombstoneKey(path);
    const [existing, tombstone] = await Promise.all([env.AI_MIRROR.head(key), env.AI_MIRROR.head(tombstoneKey)]);
    const currentVersion = Math.max(metadataNumber(existing, "version"), metadataNumber(tombstone, "version"));
    const currentMtime = Math.max(metadataNumber(existing, "mtime"), metadataNumber(tombstone, "mtime"));
    if (sync.baseVersion && sync.baseVersion !== currentVersion) {
      return conflictResponse({ path, version: currentVersion, mtime: currentMtime });
    }
    if (currentMtime > sync.mtime) {
      return conflictResponse({ path, version: currentVersion, mtime: currentMtime }, "remote is newer");
    }
    const hash = await sha256Hex(body.content);
    const sameBody = existing?.customMetadata?.hash === hash;
    const previousRelation = existing?.customMetadata?.relation;
    let relation = sameBody ? previousRelation : "legacy";
    let pathsHash = sameBody ? existing.customMetadata.pathsHash : undefined;
    if (body.attachmentPaths !== undefined) {
      if (!validAttachmentPaths(body.attachmentPaths)) return json({ error: "invalid attachment paths" }, 400);
      const paths = JSON.stringify([...new Set(body.attachmentPaths)].sort());
      const digest = await sha256Hex(paths);
      if (!sameBody || !publishedRelationKey(path, relation) || digest !== pathsHash) {
        // Each publication owns a fresh object. An overlapping writer can retire
        // only the old object it observed, never a later A -> B -> A publication.
        relation = crypto.randomUUID();
        pathsHash = digest;
        await env.AI_MIRROR.put(relationKey(path, relation), paths, { customMetadata: { noteHash: hash, pathsHash } });
      } else {
        // Repair a missing/damaged publication on an explicit client retry.
        const key = relationKey(path, relation);
        const stored = await env.AI_MIRROR.get(key);
        if (!stored || stored.customMetadata?.noteHash !== hash || stored.customMetadata?.pathsHash !== digest ||
            await stored.text() !== paths) {
          await env.AI_MIRROR.put(key, paths, { customMetadata: { noteHash: hash, pathsHash } });
        }
      }
    }
    const retired = publishedRelationKey(path, previousRelation);
    if (sameBody) {
      if (relation !== previousRelation) {
        const written = await env.AI_MIRROR.put(key, body.content, {
          onlyIf: { etagMatches: existing.etag }, httpMetadata: existing.httpMetadata,
          customMetadata: { ...existing.customMetadata, relation, pathsHash },
        });
        if (!written) {
          await env.AI_MIRROR.delete(relationKey(path, relation));
          return conflictResponse({ path, version: currentVersion, mtime: currentMtime });
        }
        if (retired) await env.AI_MIRROR.delete(retired);
      }
      await repairPendingNote(env, path);
      return json({ ok: true, unchanged: true, path, mtime: metadataNumber(existing, "mtime"), version: metadataNumber(existing, "version", 1), hash });
    }
    const version = currentVersion + 1;
    const indexTicket = await beginNoteMutation(env, path, existing, tombstone);
    const manifestTicket = await beginManifestWrite(env);
    const written = await env.AI_MIRROR.put(key, body.content, {
      onlyIf: existing ? { etagMatches: existing.etag } : new Headers({ "If-None-Match": "*" }),
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
      customMetadata: {
        mtime: String(sync.mtime),
        version: String(version),
        hash,
        deviceId: sync.deviceId,
        relation,
        ...(pathsHash ? { pathsHash } : {}),
        ...(indexTicket ? { indexTicket } : {}),
      },
    });
    if (!written) {
      if (relation !== "legacy") await env.AI_MIRROR.delete(relationKey(path, relation));
      await finishManifestWrite(env, manifestTicket, false);
      await finishNoteMutation(env, path, indexTicket);
      return conflictResponse({ path, version: currentVersion, mtime: currentMtime });
    }
    if (retired) await env.AI_MIRROR.delete(retired);
    await env.AI_MIRROR.delete(tombstoneKey);
    await finishManifestWrite(env, manifestTicket);
    await finishNoteMutation(env, path, indexTicket);
    return json({ ok: true, path, mtime: sync.mtime, version, hash, deviceId: sync.deviceId });
  }

  if (request.method === "DELETE" && url.pathname === "/note") {
    if (auth !== "write") return json({ error: "write token required" }, 403);
    const path = cleanNotePath(url.searchParams.get("path"));
    if (!path) return json({ error: "invalid path" }, 400);
    const sync = incomingSyncFields(Object.fromEntries(url.searchParams.entries()));
    const key = noteKey(path);
    const tombstoneKey = noteTombstoneKey(path);
    const [existing, tombstone] = await Promise.all([env.AI_MIRROR.head(key), env.AI_MIRROR.head(tombstoneKey)]);
    const currentVersion = Math.max(metadataNumber(existing, "version"), metadataNumber(tombstone, "version"));
    const currentMtime = Math.max(metadataNumber(existing, "mtime"), metadataNumber(tombstone, "mtime"));
    if (sync.baseVersion && sync.baseVersion !== currentVersion) {
      return conflictResponse({ path, version: currentVersion, mtime: currentMtime });
    }
    if (currentMtime > sync.mtime) {
      return conflictResponse({ path, version: currentVersion, mtime: currentMtime }, "remote is newer");
    }
    const version = currentVersion + 1;
    const indexTicket = await beginNoteMutation(env, path, existing, tombstone);
    const manifestTicket = await beginManifestWrite(env);
    await env.AI_MIRROR.put(tombstoneKey, "", {
      customMetadata: {
        mtime: String(sync.mtime),
        version: String(version),
        hash: "",
        deviceId: sync.deviceId,
        ...(indexTicket ? { indexTicket } : {}),
      },
    });
    const retired = publishedRelationKey(path, existing?.customMetadata?.relation);
    await env.AI_MIRROR.delete([`references/${path}`, key, ...(retired ? [retired] : [])]);
    await finishManifestWrite(env, manifestTicket);
    await finishNoteMutation(env, path, indexTicket);
    return json({ ok: true, path, deleted: true, mtime: sync.mtime, version, deviceId: sync.deviceId });
  }

  if (request.method === "GET" && url.pathname === "/assets") {
    const notePath = cleanNotePath(url.searchParams.get("note"));
    if (!notePath) return json({ error: "invalid note" }, 400);
    try {
      return json({ notePath, attachments: await listNoteAttachments(env, notePath) });
    } catch {
      return json({ error: "attachment index unavailable; retry" }, 503);
    }
  }

  if (request.method === "GET" && url.pathname === "/asset") {
    const policy = attachmentPolicy(url.searchParams.get("path"));
    if (!policy) return json({ error: "invalid attachment path or type" }, 400);
    const object = await env.AI_MIRROR.get(assetKey(policy.path));
    if (!object) return json({ error: "not found" }, 404);
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("cache-control", "private, no-store");
    headers.set("content-type", object.customMetadata?.contentType || headers.get("content-type") || policy.mime);
    headers.set("x-mirror-mtime", object.customMetadata?.mtime || "0");
    headers.set("x-mirror-version", object.customMetadata?.version || "1");
    headers.set("x-mirror-hash", object.customMetadata?.hash || "");
    headers.set("x-mirror-device", object.customMetadata?.deviceId || "legacy");
    headers.set("x-content-type-options", "nosniff");
    return new Response(object.body, { headers });
  }

  if ((request.method === "PUT" || request.method === "POST") && url.pathname === "/asset") {
    if (auth !== "write") return json({ error: "write token required" }, 403);
    const policy = attachmentPolicy(url.searchParams.get("path"));
    const sourceNote = cleanNotePath(url.searchParams.get("note"));
    if (!policy || !sourceNote) return json({ error: "invalid attachment or source note" }, 400);
    const contentType = (request.headers.get("content-type") || "").split(";")[0].toLowerCase();
    if (contentType !== policy.mime) return json({ error: "content type does not match attachment extension" }, 415);
    const length = Number(request.headers.get("content-length") || 0);
    if (length > policy.maxBytes) return json({ error: "attachment too large" }, 413);

    const note = await getNote(env, sourceNote, true);
    if (!note) return json({ error: "source note must be mirrored first" }, 409);
    let relation;
    try {
      relation = await attachmentRelation(env, note, policy.path);
    } catch {
      return json({ error: "attachment index unavailable; retry" }, 503);
    }
    if (!relation.paths.has(policy.path)) {
      return json({ error: "source note does not reference this attachment" }, 409);
    }
    if (policy.mode === "pdf" && !pdfOptedIn(note.content)) {
      return json({ error: "PDF requires ai-attachments: true in note frontmatter" }, 403);
    }

    const checking = request.method === "POST";
    let bytes;
    let hash;
    if (checking) {
      hash = request.headers.get("x-mirror-check-hash") || "";
      if (!/^[0-9a-f]{64}$/.test(hash) || length > 0) return json({ error: "invalid attachment check" }, 400);
    } else {
      bytes = await request.arrayBuffer();
      if (!bytes.byteLength || bytes.byteLength > policy.maxBytes) return json({ error: "invalid attachment size" }, 413);
      hash = await sha256Hex(bytes);
    }
    const sync = incomingSyncFields({
      deviceId: request.headers.get("x-mirror-device"),
      baseVersion: request.headers.get("x-mirror-base-version"),
      mtime: request.headers.get("x-mirror-mtime"),
    });
    const key = assetKey(policy.path);
    const tombstoneKey = assetTombstoneKey(policy.path);
    async function readCurrent() {
      const [existing, tombstone] = await Promise.all([env.AI_MIRROR.head(key), env.AI_MIRROR.head(tombstoneKey)]);
      const version = Math.max(metadataNumber(existing, "version"), metadataNumber(tombstone, "version"));
      const mtime = Math.max(metadataNumber(existing, "mtime"), metadataNumber(tombstone, "mtime"));
      const current = { path: policy.path, version, mtime };
      let response;
      if (sync.baseVersion && sync.baseVersion !== version) {
        response = conflictResponse(current);
      } else if (mtime > sync.mtime) {
        response = conflictResponse(current, "remote is newer");
      } else if (!tombstone && existing?.customMetadata?.hash === hash && existing.customMetadata.contentType === contentType) {
        response = json({ ok: true, unchanged: true, ...syncMetadata(existing, ASSET_PREFIX),
          sourceNote: existing.customMetadata.sourceNote, size: existing.size });
      }
      return { existing, current, response };
    }
    const { existing, current, response } = await readCurrent();
    if (response) return response;
    if (checking) return json({ bodyRequired: true, version: current.version }, 412);
    const version = current.version + 1;
    const ticket = await beginManifestWrite(env);
    const written = await env.AI_MIRROR.put(key, bytes, {
      onlyIf: existing ? { etagMatches: existing.etag } : new Headers({ "If-None-Match": "*" }),
      httpMetadata: { contentType },
      customMetadata: {
        contentType,
        mtime: String(sync.mtime),
        version: String(version),
        hash,
        deviceId: sync.deviceId,
        size: String(bytes.byteLength),
        sourceNote,
      },
    });
    if (!written) {
      await finishManifestWrite(env, ticket, false);
      const latest = await readCurrent();
      return latest.response || conflictResponse(latest.current);
    }
    await env.AI_MIRROR.delete(tombstoneKey);
    await finishManifestWrite(env, ticket);
    return json({ ok: true, path: policy.path, sourceNote, size: bytes.byteLength, mtime: sync.mtime, version, hash, deviceId: sync.deviceId });
  }

  if (request.method === "DELETE" && url.pathname === "/asset") {
    if (auth !== "write") return json({ error: "write token required" }, 403);
    const policy = attachmentPolicy(url.searchParams.get("path"));
    if (!policy) return json({ error: "invalid attachment path or type" }, 400);
    const sync = incomingSyncFields(Object.fromEntries(url.searchParams.entries()));
    const key = assetKey(policy.path);
    const tombstoneKey = assetTombstoneKey(policy.path);
    const [existing, tombstone] = await Promise.all([env.AI_MIRROR.head(key), env.AI_MIRROR.head(tombstoneKey)]);
    const currentVersion = Math.max(metadataNumber(existing, "version"), metadataNumber(tombstone, "version"));
    const currentMtime = Math.max(metadataNumber(existing, "mtime"), metadataNumber(tombstone, "mtime"));
    if (sync.baseVersion && sync.baseVersion !== currentVersion) {
      return conflictResponse({ path: policy.path, version: currentVersion, mtime: currentMtime });
    }
    if (currentMtime > sync.mtime) {
      return conflictResponse({ path: policy.path, version: currentVersion, mtime: currentMtime }, "remote is newer");
    }
    const version = currentVersion + 1;
    const manifestTicket = await beginManifestWrite(env);
    await env.AI_MIRROR.put(tombstoneKey, "", {
      customMetadata: {
        mtime: String(sync.mtime),
        version: String(version),
        hash: "",
        deviceId: sync.deviceId,
      },
    });
    await env.AI_MIRROR.delete(key);
    await finishManifestWrite(env, manifestTicket);
    return json({ ok: true, path: policy.path, deleted: true, mtime: sync.mtime, version, deviceId: sync.deviceId });
  }

  return json({ error: "not found" }, 404);
}

async function handleAuthorization(request, env) {
  let oauthRequest;
  try {
    oauthRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request.clone());
  } catch {
    return html("<h1>无效的 OAuth 授权请求</h1>", 400);
  }

  const client = await env.OAUTH_PROVIDER.lookupClient(oauthRequest.clientId);
  if (!client) return html("<h1>未知的 OAuth 客户端</h1>", 400);

  if (request.method === "GET") {
    return renderAuthorizationPage(request, client, crypto.randomUUID());
  }

  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const form = await request.formData();
  const csrf = String(form.get("csrf") || "");
  const csrfCookie = cookieValue(request, CSRF_COOKIE);
  if (!csrf || !csrfCookie || !(await secureSecretEqual(csrf, csrfCookie))) {
    return html("<h1>授权页面已失效，请返回 MCP 客户端重试</h1>", 403);
  }

  if (form.get("decision") === "deny") {
    return authorizationErrorRedirect(oauthRequest, "access_denied", "The vault owner denied access.");
  }

  const password = String(form.get("password") || "");
  const matches = await Promise.all(readKeys(env).filter(key => key.value !== env.MIRROR_TOKEN && !isSourceCredential(env, key.value))
    .map(key => secureSecretEqual(password, key.value)));
  if (!matches.includes(true)) {
    return renderAuthorizationPage(request, client, crypto.randomUUID(), "读取密码不正确。", 401);
  }

  const grantedScopes = oauthRequest.scope.filter((scope) => scope === OAUTH_SCOPE);
  try {
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: oauthRequest,
      userId: "obsidian-vault-owner",
      metadata: { clientName: client.clientName || "MCP client" },
      scope: grantedScopes,
      props: { access: "read" },
    });
    return authorizationRedirect(redirectTo, {
      "set-cookie": `${CSRF_COOKIE}=; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=0`,
    });
  } catch {
    console.error("OAuth authorization completion failed");
    return html("<h1>授权暂时失败</h1><p>请返回客户端重新连接。如果仍然失败，请查看 Worker 日志。</p>", 503);
  }
}

const mcpApiHandler = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") return new Response("Not Found", { status: 404 });
    // Retain the previous adapter's browser-origin and local-host protections.
    const localHosts = localhostAllowedHostnames();
    const workersDev = url.hostname.endsWith(".workers.dev");
    const hosts = localHosts.includes(url.hostname) ? localHosts : workersDev ? [url.hostname] : undefined;
    const hostRejection = hosts && hostHeaderValidationResponse(request, hosts);
    const originRejection = originValidationResponse(request, [
      ...localhostAllowedOrigins(), ...(workersDev ? [url.hostname] : []),
    ]);
    if (hostRejection || originRejection) return hostRejection || originRejection;
    const response = await createMcpHandler(() => createMirrorServer(datasetEnvironment(env, "default", env.AI_MIRROR)), {
      maxRequestBodySize: MAX_MCP_REQUEST_BYTES,
      legacy: "stateless",
    }).fetch(request);
    if (response.ok) refreshReadKeys(env, ctx);
    return response;
  },
};

const defaultHandler = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/authorize") return handleAuthorization(request, env);

    if (url.pathname.startsWith("/datasets/")) {
      const match = /^\/datasets\/([^/]+)(\/.*)$/.exec(url.pathname);
      const token = bearer(request);
      const dataset = match && token && configuredDataset(env, match[1]);
      if (!dataset) return json({ error: "unauthorized" }, 401);
      const [read, write] = await Promise.all([secureSecretEqual(token, dataset.read), secureSecretEqual(token, dataset.write)]);
      if (!read && !write) return json({ error: "unauthorized" }, 401);
      url.pathname = match[2];
      return handleRest(request, dataset.env, url, write ? "write" : "read");
    }

    const auth = authorizationMode(request, env);
    if (url.pathname === "/admin/read-keys/sync") {
      const status = await syncReadKeys(request, env, auth === "write");
      return json({ ok: status === 200 }, status, status === 405 ? { allow: "POST" } : {});
    }
    if (!auth) return json({ error: "unauthorized" }, 401);
    const response = await handleRest(request, datasetEnvironment(env, "default", env.AI_MIRROR), url, auth);
    if (response.ok) refreshReadKeys(env, ctx);
    return response;
  },
};

const oauthProvider = new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: mcpApiHandler,
  defaultHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: REGISTRATION_PATH,
  scopesSupported: [OAUTH_SCOPE],
  allowPlainPKCE: false,
  allowImplicitFlow: false,
  clientIdMetadataDocumentEnabled: true,
  accessTokenTTL: 60 * 60,
  refreshTokenTTL: OAUTH_REFRESH_TOKEN_TTL,
  // DCR clients must not disappear after the provider's default 90 days.
  clientRegistrationTTL: OAUTH_REFRESH_TOKEN_TTL,
  // When resourceMetadata is omitted, the provider derives the public origin
  // and canonical /mcp resource from each request instead of hard-coding a deployment URL.
});

export default {
  async fetch(request, env, ctx) {
    if (request.method === "POST" && new URL(request.url).pathname === REGISTRATION_PATH) {
      const bounded = await boundRegistrationBody(request, ctx);
      if (bounded instanceof Response) return bounded;
      request = bounded;
    }
    return oauthProvider.fetch(request, env, ctx);
  },
};
