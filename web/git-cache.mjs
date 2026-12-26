const MiB = 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

// Only byte arrays and small keys survive a read. A second limit bounds Map
// overhead even when a repository has thousands of tiny commits.
export function textCache(budget, maxEntries, lifetime = Infinity, maxBytes = MiB) {
  const entries = new Map();
  let used = 0;
  function remove(key) {
    const entry = entries.get(key);
    if (!entry) return;
    used -= entry.cost;
    entries.delete(key);
  }
  return {
    get bytes() { return used; },
    get size() { return entries.size; },
    get(key, prefetch = false) {
      const entry = entries.get(key);
      if (!entry) return;
      if (Date.now() >= entry.expires) return remove(key);
      entries.delete(key);
      entries.set(key, entry);
      return prefetch ? true : decoder.decode(entry.bytes);
    },
    put(key, value, owner) {
      remove(key);
      if (typeof value !== "string" || value.length > maxBytes) return;
      const bytes = encoder.encode(value);
      const cost = bytes.byteLength + key.length * 2 + 256;
      if (bytes.byteLength > maxBytes || cost > budget || maxEntries <= 0) return;
      while (used + cost > budget || entries.size >= maxEntries)
        remove(entries.keys().next().value);
      entries.set(key, { bytes, cost, owner, expires: Date.now() + lifetime });
      used += cost;
    },
    release(owner, matches = () => true) {
      for (const [key, entry] of entries)
        if (entry.owner === owner && matches(key)) remove(key);
    },
    clear() {
      entries.clear();
      used = 0;
    },
  };
}

// Shared across all projects. A scan ID isolates hosts, roots and refreshes
// without keeping a reference to an old workspace or its editor models.
// The host previews 4 MiB plus a short truncation notice. Only immutable
// commits use this larger entry limit, within the same shared byte budget.
const commits = textCache(16 * MiB, 256, Infinity, 4 * MiB + 4096);
const branches = textCache(2 * MiB, 64, 5000);
// Mutable patches are placeholders only. Callers always revalidate them.
const work = textCache(10 * MiB, 128, 60000);
const staged = textCache(4 * MiB, 64, 60000);
export function cacheStats() {
  const totalBytes = commits.bytes + branches.bytes + work.bytes + staged.bytes;
  return {
    totalBytes,
    budgetBytes: 32 * MiB,
    commits: { bytes: commits.bytes, size: commits.size, budget: 16 * MiB },
    branches: { bytes: branches.bytes, size: branches.size, budget: 2 * MiB },
    work: { bytes: work.bytes, size: work.size, budget: 10 * MiB },
    staged: { bytes: staged.bytes, size: staged.size, budget: 4 * MiB },
  };
}
export function clearAllCaches() {
  const before = commits.bytes + branches.bytes + work.bytes + staged.bytes;
  commits.clear();
  branches.clear();
  work.clear();
  staged.clear();
  return before;
}
let nextId = 0;
export function scanReads() {
  const id = ++nextId;
  const pending = new Map();
  const pendingDiffs = new Map();
  let closed = false;
  function read(cache, repo, revision, fetch, json, prefetch = false) {
    const key = JSON.stringify([id, repo, revision]);
    const hit = cache.get(key, prefetch);
    if (hit !== undefined) return Promise.resolve(json ? JSON.parse(hit) : hit);
    if (pending.has(key)) return pending.get(key);
    const request = fetch().then(value => {
      if (!closed && pending.get(key) === request) cache.put(key, json ? JSON.stringify(value) : value, id);
      return value;
    }).finally(() => {
      if (pending.get(key) === request) pending.delete(key);
    });
    pending.set(key, request);
    return request;
  }
  return {
    commit: (repo, hash, fetch, prefetch = false) => read(commits, repo, hash, fetch, false, prefetch),
    branches: (repo, branch, fetch) => read(branches, repo, ["branches", branch], fetch, true),
    diff(repo, options, fetch, prefetch = false) {
      const { name, stage, old, state } = options;
      const cache = stage ? staged : work;
      const key = JSON.stringify([id, repo, name, old, stage, state]);
      const cached = cache.get(key);
      if (prefetch && cached !== undefined) return { cached, fresh: null };
      if (!pendingDiffs.has(key)) {
        const request = fetch().then(value => {
          if (!closed && pendingDiffs.get(key) === request)
            cache.put(key, value, id);
          return value;
        }).finally(() => {
          if (pendingDiffs.get(key) === request) pendingDiffs.delete(key);
        });
        pendingDiffs.set(key, request);
      }
      return { cached, fresh: pendingDiffs.get(key) };
    },
    invalidate(repo, path) {
      const matches = key => {
        const [, folder, name, old] = JSON.parse(key);
        return folder === repo && (!path || name === path || old === path);
      };
      work.release(id, matches);
      staged.release(id, matches);
      for (const key of pendingDiffs.keys()) if (matches(key)) pendingDiffs.delete(key);
      if (!path) {
        branches.release(id, key => JSON.parse(key)[1] === repo);
        for (const key of pending.keys()) {
          const parsed = JSON.parse(key);
          if (parsed[1] === repo && Array.isArray(parsed[2]) && parsed[2][0] === "branches") {
            pending.delete(key);
          }
        }
      }
    },
    close() {
      closed = true;
      commits.release(id);
      branches.release(id);
      work.release(id);
      staged.release(id);
      pendingDiffs.clear();
      pending.clear();
    },
  };
}
