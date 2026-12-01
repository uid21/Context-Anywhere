import { readKeys } from "./read-keys.js";

const datasetId = /^[a-z][a-z0-9_]{0,31}$/;
const bucketName = /^AI_MIRROR(?:_[A-Z][A-Z0-9_]*)?$/;
const sourceSecret = /^DATASET_[A-Z][A-Z0-9_]{0,31}_(?:READ_KEY|WRITE_TOKEN)$/;

function sourceSecrets(env) {
  return Object.keys(env).filter(name => sourceSecret.test(name));
}

export function isSourceCredential(env, value) {
  return value && sourceSecrets(env).some(name => env[name] === value);
}

export function datasetEnvironment(env, id, bucket) {
  // Keep platform bindings on their original environment. Never mutate the
  // shared environment to select the current request's dataset.
  return Object.create(env, {
    MIRROR_DATASET_ID: { value: id },
    AI_MIRROR: { value: bucket },
  });
}

function scopedBucket(bucket, id) {
  const root = `datasets/${id}/`;
  function logicalKey(key) {
    if (!key.startsWith(root)) throw new Error("R2 returned a key outside the dataset");
    return key.slice(root.length);
  }
  function logicalObject(object) {
    if (!object) return object;
    const key = logicalKey(object.key);
    // R2ObjectBody has native accessors and methods that need the R2 receiver.
    return new Proxy(object, {
      get(target, property) {
        if (property === "key") return key;
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  return {
    async head(key) { return logicalObject(await bucket.head(root + key)); },
    async get(key, options) { return logicalObject(await bucket.get(root + key, options)); },
    async put(key, body, options) { return logicalObject(await bucket.put(root + key, body, options)); },
    delete(keys) {
      return bucket.delete(Array.isArray(keys) ? keys.map(key => root + key) : root + keys);
    },
    async list(options = {}) {
      const page = await bucket.list({ ...options, prefix: root + (options.prefix || ""),
        ...(options.startAfter !== undefined ? { startAfter: root + options.startAfter } : {}) });
      return { ...page, objects: page.objects.map(logicalObject),
        delimitedPrefixes: page.delimitedPrefixes.map(logicalKey) };
    },
  };
}

export function configuredDataset(env, id) {
  if (!datasetId.test(id) || id === "default" || !env.MIRROR_DATASETS) return null;
  let config = env.MIRROR_DATASETS;
  if (typeof config === "string") {
    try { config = JSON.parse(config); } catch { return null; }
  }
  if (!config || typeof config !== "object" || Array.isArray(config) || !Object.hasOwn(config, id)) return null;
  const binding = config[id];
  if (typeof binding !== "string" || !bucketName.test(binding) || !Object.hasOwn(env, binding)) return null;
  const bucket = env[binding];
  if (!bucket || ["head", "get", "put", "list", "delete"].some(method => typeof bucket[method] !== "function")) return null;

  const prefix = `DATASET_${id.toUpperCase()}_`;
  const read = env[prefix + "READ_KEY"], write = env[prefix + "WRITE_TOKEN"];
  if (typeof read !== "string" || !read.trim() || typeof write !== "string" || !write.trim() || read === write) return null;
  const others = [
    env.MIRROR_TOKEN, ...readKeys(env).map(key => key.value),
    ...sourceSecrets(env).filter(name => name !== prefix + "READ_KEY" && name !== prefix + "WRITE_TOKEN").map(name => env[name]),
  ];
  if (others.includes(read) || others.includes(write)) return null;
  return { read, write, env: datasetEnvironment(env, id, scopedBucket(bucket, id)) };
}
