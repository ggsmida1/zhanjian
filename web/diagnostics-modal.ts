import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
import { esc, fileSize } from "./dom.ts";
import { cacheStats, clearAllCaches } from "./git-cache.mjs";
import { invoke, summarizePerf } from "./ipc.ts";

export interface DiagnosticsDeps {
  dialog: HTMLDialogElement;
  workspaces: Map<string, any>;
  getWorkspace: () => any;
  getRecent: () => any[];
  getBack: () => any[];
  setBack: (list: any[]) => void;
  getForward: () => any[];
  setForward: (list: any[]) => void;
  getSessions: () => any[];
  getTasks: () => any[];
  getSerial: () => any;
  getPendingTransfers: () => number;
  identity: (x: { host: string; root: string }) => string;
  stopGit: (x: any, g: any) => void;
  cancelExpansions: (x: any, path?: string) => void;
  disposeFullDiff: (f: any) => void;
  head: () => void;
  form: (title: string, body: string, ok?: string, fn?: ((d: any) => any) | null) => void;
  notify: (e: unknown, background?: boolean) => void;
}

export function createDiagnostics(deps: DiagnosticsDeps) {
  const {
    dialog,
    workspaces,
    getWorkspace,
    getRecent,
    getBack,
    setBack,
    getForward,
    setForward,
    getSessions,
    getTasks,
    getSerial,
    getPendingTransfers,
    identity,
    stopGit,
    cancelExpansions,
    disposeFullDiff,
    head,
    form,
    notify,
  } = deps;

  function hasOpenFiles(x: any): boolean {
    return x.tabs.some((f: any) => !f.preview || f.dirty || f.busy);
  }

  function reclaimIdleMemory(): {
    droppedWorkspaces: number;
    freedModels: number;
    freedCache: number;
  } {
    const w = getWorkspace();
    const modelsBefore = monaco.editor.getModels().length;
    const activeShellRoots = new Set(
      getSessions()
        .filter((s) => !s.closed)
        .map((s) => identity(s)),
    );
    let droppedWorkspaces = 0;
    for (const [key, x] of [...workspaces]) {
      if (
        x === w ||
        activeShellRoots.has(key) ||
        x.tabs.some((f: any) => f.dirty || f.busy) ||
        x.gitWrite ||
        x.unconfirmedGit?.size ||
        x.gitDrafts?.size
      )
        continue;
      if (x.git) stopGit(x, x.git);
      cancelExpansions(x);
      x.git = null;
      for (const f of x.tabs) {
        disposeFullDiff(f);
        f.m?.dispose();
      }
      x.tabs.length = 0;
      x.dirs?.clear();
      x.ages?.clear();
      x.repoHints?.clear();
      setBack(getBack().filter((entry) => entry.w !== x));
      setForward(getForward().filter((entry) => entry.w !== x));
      workspaces.delete(key);
      droppedWorkspaces++;
    }
    const freedCache = clearAllCaches();
    const freedModels = Math.max(0, modelsBefore - monaco.editor.getModels().length);
    head();
    return { droppedWorkspaces, freedModels, freedCache };
  }

  function openDiagnostics(): void {
    const stats = cacheStats();
    const models = monaco.editor.getModels().length;
    let dirtyTabs = 0;
    let totalTabs = 0;
    for (const x of workspaces.values()) {
      totalTabs += x.tabs.length;
      dirtyTabs += x.tabs.filter((f: any) => f.dirty).length;
    }
    const sessions = getSessions();
    const tasks = getTasks();
    const serial = getSerial();
    const liveShells = sessions.filter((s) => !s.closed).length;
    const runningBuilds = tasks.filter((t) => !t.stored && !t.finished && !t.error).length;
    const pendingTransfers = getPendingTransfers();
    const mem = (performance as any)?.memory;
    const heapText = mem
      ? fileSize(mem.usedJSHeapSize) + " / " + fileSize(mem.jsHeapSizeLimit)
      : "由 WebView2 管理";
    const body =
      '<div class="diagGrid">' +
      '<div class="diagCard"><small>已加载工程 / 标签</small><strong>' +
      workspaces.size +
      " 工程 · " +
      totalTabs +
      " 标签" +
      (dirtyTabs ? "（" + dirtyTabs + " 草稿）" : "") +
      "</strong></div>" +
      '<div class="diagCard"><small>Monaco 编辑器模型</small><strong>' +
      models +
      " 个</strong></div>" +
      '<div class="diagCard"><small>Git 共享缓存（上限 32 MiB）</small><strong>' +
      fileSize(stats.totalBytes) +
      " / 32 MiB</strong></div>" +
      '<div class="diagCard"><small>JS 堆内存</small><strong>' +
      esc(heapText) +
      "</strong></div>" +
      "</div>" +
      '<ul class="diagList">' +
      "<li>Git 缓存明细：提交 " +
      fileSize(stats.commits.bytes) +
      "（" +
      stats.commits.size +
      " 项） · 分支 " +
      fileSize(stats.branches.bytes) +
      "（" +
      stats.branches.size +
      " 项） · 工作区差异 " +
      fileSize(stats.work.bytes) +
      " · 暂存差异 " +
      fileSize(stats.staged.bytes) +
      "</li>" +
      "<li>终端会话：活动 " +
      liveShells +
      " / 总计 " +
      sessions.length +
      ' · 宿主连接：<span id="diagNative">查询中…</span></li>' +
      "<li>串口：" +
      (serial
        ? esc(
            serial.port +
              " (" +
              serial.baud +
              ") · 缓存 " +
              serial.lines.length +
              " 行" +
              (serial.closed ? " · 已断开" : "") +
              (serial.closeFailed ? " · 断开失败" : "") +
              (serial.locked ? " · 只读" : "") +
              (serial.recordPath ? " · 录制中" : ""),
          )
        : "未连接") +
      "</li>" +
      "<li>后台编译：运行中 " +
      runningBuilds +
      " / 记录 " +
      tasks.length +
      " · 文件传输待完成：" +
      pendingTransfers +
      " 项</li>" +
      "<li>操作耗时 · 目录：" +
      esc(summarizePerf("ls")) +
      "</li>" +
      "<li>操作耗时 · 读文件：" +
      esc(summarizePerf("read")) +
      "</li>" +
      "<li>操作耗时 · 搜索：" +
      esc(summarizePerf("search")) +
      "</li>" +
      "<li>操作耗时 · Git：" +
      esc(summarizePerf("git")) +
      "</li>" +
      "</ul>";
    form("工作台资源与会话诊断", body, "释放闲置工程与缓存", () => {
      const { droppedWorkspaces, freedModels, freedCache } = reclaimIdleMemory();
      dialog.close();
      notify(
        "已清理：释放 " +
          droppedWorkspaces +
          " 个闲置工程、" +
          freedModels +
          " 个模型、" +
          fileSize(freedCache) +
          " Git 缓存",
      );
    });
    invoke<number>("connected").then(
      (n) => {
        const el = dialog.querySelector("#diagNative");
        if (el) el.textContent = String(n) + " 路";
      },
      () => {
        const el = dialog.querySelector("#diagNative");
        if (el) el.textContent = "无法读取";
      },
    );
  }

  function releaseIdleProjects(): void {
    const w = getWorkspace();
    const keep = new Set([...getBack(), ...getForward()].map((entry) => entry.w));
    for (const target of getRecent()) keep.add(workspaces.get(identity(target)));
    for (const [key, x] of workspaces) {
      if (
        x === w ||
        keep.has(x) ||
        hasOpenFiles(x) ||
        x.gitWrite ||
        x.unconfirmedGit?.size ||
        x.gitDrafts?.size
      )
        continue;
      // A preview-only project has no remaining route back to its models.
      if (x.git) stopGit(x, x.git);
      cancelExpansions(x);
      x.git = null;
      for (const f of x.tabs) {
        disposeFullDiff(f);
        f.m?.dispose();
      }
      workspaces.delete(key);
    }
  }

  return {
    hasOpenFiles,
    reclaimIdleMemory,
    openDiagnostics,
    releaseIdleProjects,
  };
}
