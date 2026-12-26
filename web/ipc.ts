import type { ApiOp, PerfCategory } from "./protocol.ts";

export const { invoke, Channel } = window.__TAURI__.core;

export const perfBuckets: Record<PerfCategory, number[]> = {
  ls: [],
  read: [],
  search: [],
  git: [],
};

const perfOps: Partial<Record<ApiOp, PerfCategory>> = {
  ls: "ls",
  read: "read",
  search: "search",
  repos: "git",
  status: "git",
  diff: "git",
  history: "git",
  show: "git",
  branches: "git",
  blame: "git",
  switch: "git",
  stageFiles: "git",
  unstageFiles: "git",
  commitStaged: "git",
};

export function recordPerf(op: ApiOp | string, ms: number): void {
  const key = perfOps[op as ApiOp];
  if (!key) return;
  const list = perfBuckets[key];
  list.push(Math.max(0, Math.round(ms)));
  if (list.length > 20) list.shift();
}

export function summarizePerf(key: PerfCategory): string {
  const list = perfBuckets[key];
  if (!list.length) return "暂无样本";
  const last = list[list.length - 1];
  const sorted = [...list].sort((a, b) => a - b);
  const p50 = sorted[Math.floor((sorted.length - 1) / 2)];
  const max = sorted[sorted.length - 1];
  return (
    "最近 " + last + " ms · 中位 " + p50 + " ms · 峰值 " + max + " ms（" + list.length + " 次）"
  );
}

export interface HostTarget {
  host: string;
  root: string;
}

export function api<T = any>(
  target: HostTarget,
  op: ApiOp | string,
  path = "",
  more: Record<string, unknown> = {},
): Promise<T> {
  const t0 = performance.now();
  const p = invoke<T>("api", {
    q: {
      host: target.host,
      root: target.root,
      op,
      path,
      ...(op === "read" ? { view: "editor" } : {}),
      ...more,
    },
  });
  if (perfOps[op as ApiOp]) {
    const done = () => recordPerf(op, performance.now() - t0);
    p.then(done, done);
  }
  return p;
}

export function io<T = any>(
  id: string,
  op: string,
  opts: Record<string, unknown> = {},
): Promise<T> {
  return invoke<T>("io", { q: { id, op, ...opts } });
}
