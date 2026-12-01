function cleanRelativePath(path) {
  if (typeof path !== "string") return null;
  const value = path.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!value || value.includes("\0")) return null;
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) return null;
  return parts.join("/");
}

function decodeLink(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function resolveReference(reference, notePath) {
  let value = decodeLink(reference.trim())
    .replace(/^<|>$/g, "")
    .split("|")[0]
    .split("#")[0]
    .trim();
  if (!value || /^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  value = value.replace(/\\/g, "/");

  const noteParts = notePath.split("/");
  noteParts.pop();
  const sourceParts = value.startsWith("/") ? [] : noteParts;
  const parts = [...sourceParts];
  for (const part of value.replace(/^\/+/, "").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return cleanRelativePath(parts.join("/"));
}

function extractReferences(content) {
  const references = [];
  for (const match of content.matchAll(/!?\[\[([^\]]+)\]\]/g)) references.push(match[1]);
  for (const match of content.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    const raw = match[1].trim();
    references.push(raw.startsWith("<") ? raw.slice(1, raw.indexOf(">")) : raw.split(/\s+["']/)[0]);
  }

  return references;
}

// Resolve each link once against the available mirror paths. A bare name is
// safe to infer only when it identifies one file or resolves beside the note.
export function referencedAssetPaths(content, notePath, paths) {
  const exact = new Map();
  const basename = new Map();
  for (const path of paths) {
    const key = path.toLowerCase();
    const name = key.slice(key.lastIndexOf("/") + 1);
    exact.set(key, exact.has(key) ? null : path);
    basename.set(name, basename.has(name) ? null : path);
  }
  const found = new Set();
  for (const reference of extractReferences(content)) {
    const resolved = resolveReference(reference, notePath);
    if (!resolved) continue;
    const raw = decodeLink(reference).replace(/^<|>$/g, "").split("|")[0].split("#")[0].trim().replaceAll("\\", "/").toLowerCase();
    const path = exact.get(resolved.toLowerCase()) || (raw.includes("/") ? exact.get(raw) : basename.get(raw));
    if (path) found.add(path);
  }
  return found;
}

export function noteReferencesAsset(content, notePath, assetPath) {
  return referencedAssetPaths(content, notePath, [assetPath]).has(assetPath);
}
