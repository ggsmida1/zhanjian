import { taskLabel } from "./build-panel.mjs";
import { diagnostic as diag } from "./diagnostic.mjs";
import { btn, bytes, esc, put, read } from "./dom.ts";
import { api } from "./ipc.ts";

const BUILD_HISTORY_KEY = "buildCustomHistory.v1";

export interface BuildControllerDeps {
  dialog: HTMLDialogElement;
  workspaces: Map<string, any>;
  tasks: any[];
  getWorkspace: () => any;
  getActive: () => any;
  setActive: (t: any) => void;
  getTabSeq: () => number;
  nextTabRequest: () => number;
  identity: (x: { host: string; root: string }) => string;
  project: (x: any) => string;
  address: (x: any) => string;
  getDock: () => any;
  getBuildLog: () => any;
  getBuildPanel: () => any;
  appendLog: (t: any, text: string, flush?: boolean) => void;
  updateTaskBadge: () => void;
  form: (title: string, body: string, ok?: string, fn?: ((d: any) => any) | null) => void;
  notify: (e: unknown, background?: boolean) => void;
  projects: () => any;
  tool: (next: string) => void;
  switchTo: (x: any, save?: boolean) => void;
  enter: (target: any) => Promise<boolean>;
  rememberFile: () => void;
  openFile: (path: string, opts?: Record<string, any>) => Promise<any>;
  head: () => void;
}

export function createBuildController(deps: BuildControllerDeps) {
  const {
    dialog,
    workspaces,
    tasks,
    getWorkspace,
    getActive,
    setActive,
    getTabSeq,
    nextTabRequest,
    identity,
    project,
    address,
    getDock,
    getBuildLog,
    getBuildPanel,
    appendLog,
    updateTaskBadge,
    form,
    notify,
    projects,
    tool,
    switchTo,
    enter,
    rememberFile,
    openFile,
    head,
  } = deps;

  const starting = new Set<string>();

  function persist(): void {
    put(
      "tasks",
      tasks.map(
        ({
          host,
          root,
          id,
          name,
          state,
          code,
          stopped,
          time,
          seen,
          spec,
          label,
          started,
          ended,
          outputs,
        }) => ({
          host,
          root,
          id,
          name,
          state,
          code,
          stopped,
          time,
          seen,
          spec,
          label,
          started,
          ended,
          outputs,
        }),
      ),
    );
  }

  function projectTasks(): any[] {
    const w = getWorkspace();
    return w ? tasks.filter((t) => identity(t) === identity(w)) : [];
  }

  function buildBusy(x: any, spec: any): any {
    if (starting.has(JSON.stringify([x.host, spec.folder]))) return true;
    return (
      tasks.find(
        (t) =>
          t.host === x.host &&
          t.spec?.folder === spec.folder &&
          !t.stored &&
          !t.finished &&
          !t.error &&
          t.state !== "状态未知",
      ) || false
    );
  }

  function getBuildHistory(x: any): string[] {
    const all = read<Record<string, unknown>>(BUILD_HISTORY_KEY, {});
    const list = all[identity(x)];
    return Array.isArray(list) ? list.filter((s): s is string => typeof s === "string" && !!s.trim()) : [];
  }

  function recordBuildHistory(x: any, cmd: string): void {
    const clean = String(cmd || "").trim();
    if (!clean) return;
    const all = read<Record<string, unknown>>(BUILD_HISTORY_KEY, {});
    const k = identity(x);
    const prev = Array.isArray(all[k]) ? (all[k] as string[]) : [];
    all[k] = [clean, ...prev.filter((s) => s !== clean)].slice(0, 8);
    put(BUILD_HISTORY_KEY, all);
  }

  async function startBuild(x: any, spec: any = null, command = ""): Promise<void> {
    if (x !== getWorkspace()) throw Error("工程已切换，请重新选择");
    if (x.tabs.some((f: any) => f.busy || f.dirty)) throw Error("请先保存当前工程的修改");
    if (spec) {
      for (const other of workspaces.values()) {
        if (
          other.host === x.host &&
          other.tabs.some(
            (f: any) => (f.busy || f.dirty) && (other.root + "/" + f.path).startsWith(spec.folder + "/"),
          )
        ) {
          throw Error("请先保存 " + project(other) + " 中的修改");
        }
      }
    }
    const key = spec && JSON.stringify([x.host, spec.folder]);
    if (spec && buildBusy(x, spec)) throw Error("该配置正在编译");
    const origin = dialog.open ? dialog.querySelector("form") : null;
    const previous = getActive();
    const started = Date.now();
    if (key) starting.add(key);
    try {
      getBuildPanel().update();
      const id = await api(x, "start", "", spec ? { spec } : { command });
      const t = {
        host: x.host,
        root: x.root,
        name: x.name,
        id,
        spec,
        started,
        label: spec ? taskLabel(spec) : "",
        time: new Date(started).toLocaleString(),
        lines: [],
        decoder: new TextDecoder(),
        offset: 0,
        carry: "",
        state: "启动中",
      };
      tasks.unshift(t);
      persist();
      if (
        getWorkspace() === x &&
        getActive() === previous &&
        (!origin || (origin.isConnected && dialog.open))
      ) {
        setActive(t);
        if (origin && !spec) tool("build");
      }
      if (getDock().visible("build")) getBuildLog().bind(getActive(), true, projectTasks());
      updateTaskBadge();
      poll(t);
    } finally {
      if (key) starting.delete(key);
      getBuildPanel().update();
    }
  }

  function build(): any {
    const x = getWorkspace();
    if (!x) return projects();
    const hist = getBuildHistory(x);
    form(
      "启动编译",
      "<p>" +
        esc(address(x)) +
        "<br>" +
        (x.host ? "独立 bash -lc" : "本地 PowerShell") +
        ' · 先保存改动。关闭输出不会终止任务。</p><textarea name=command aria-label="构建命令" rows=5 required placeholder="输入完整构建命令，包括所需的环境初始化（Ctrl+Enter 运行）"></textarea>' +
        (hist.length
          ? '<div class="buildHistory"><small class="dim">本工程近期自定义命令（点击填入）</small>' +
            hist.map((c, i) => btn("pickBuildCmd", c, "History", "row", c, String(i))).join("") +
            "</div>"
          : ""),
      "在 " + project(x) + " 运行",
      async (d) => {
        if (!d.command.trim()) return false;
        recordBuildHistory(x, d.command);
        return startBuild(x, null, d.command);
      },
    );
    const cmdArea = dialog.querySelector<HTMLTextAreaElement>("textarea[name=command]");
    if (cmdArea) {
      cmdArea.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          dialog.querySelector<HTMLFormElement>("form")?.requestSubmit();
        }
      });
    }
    for (const el of dialog.querySelectorAll<HTMLElement>('[data-action="pickBuildCmd"]')) {
      el.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (cmdArea) {
          cmdArea.value = hist[+(el.dataset.value || 0)] || "";
          cmdArea.focus();
        }
      };
    }
  }

  function cleanProjectBuilds(): void {
    if (!getWorkspace()) return;
    const finished = projectTasks().filter(
      (t) => (t.finished || (t.stored && t.code != null)) && !t.busy,
    );
    if (!finished.length) {
      notify("当前工程没有可清理的已结束构建日志");
      return;
    }
    form(
      "清理已结束构建日志",
      "<p>将删除本工程 " +
        finished.length +
        " 条已结束构建记录及其主机日志目录（运行中的任务不受影响）。</p>",
      "清理 " + finished.length + " 条日志",
      async () => {
        let removed = 0;
        let failed = 0;
        for (const t of finished) {
          if (t.busy || (!t.finished && !(t.stored && t.code != null))) continue;
          clearTimeout(t.timer);
          t.timer = 0;
          try {
            await api(t, "cleanBuild", "", { id: t.id });
            const idx = tasks.indexOf(t);
            if (idx >= 0) tasks.splice(idx, 1);
            if (getActive() === t) setActive(projectTasks()[0] || null);
            removed++;
          } catch {
            failed++;
          }
        }
        persist();
        updateTaskBadge();
        if (getDock().visible("build")) getBuildLog().bind(getActive(), true, projectTasks());
        getBuildPanel().update();
        dialog.close();
        notify(
          failed
            ? "已清理 " + removed + " 条已结束构建日志，" + failed + " 条未能删除"
            : "已清理 " + removed + " 条已结束构建日志",
          failed > 0,
        );
      },
    );
  }

  function confirmStopBuild(t: any): void {
    if (!t || t.finished || t.stopping || t.stored || t.code != null) return;
    const title = t.label || project(t);
    form(
      "停止编译任务",
      "<p>将终止该构建及其子进程，已输出的日志会保留。</p><code class=buildPath>" +
        esc(title) +
        "<br>" +
        esc(address(t)) +
        "</code>",
      "停止编译",
      () => stopBuild(t),
    );
  }

  async function stopBuild(t: any): Promise<void> {
    if (!t || t.finished || t.stopping || t.code != null) return;
    const prevState = t.state;
    t.stopping = true;
    t.state = "正在停止";
    t.error = "";
    clearTimeout(t.timer);
    getBuildLog().status(t);
    getBuildPanel().update();
    updateTaskBadge();
    try {
      const res = await api(t, "stop", "", { id: t.id });
      if (res?.stopped) t.stopped = true;
      t.stopping = false;
      if (t.busy) {
        t.repoll = true;
      } else if (!t.finished) {
        poll(t);
      }
      getBuildLog().status(t);
      getBuildPanel().update();
      updateTaskBadge();
    } catch (e) {
      t.stopping = false;
      if (!t.finished) {
        t.state = prevState;
        t.error = String(e);
        if (!t.busy) t.timer = setTimeout(() => poll(t), 1500);
      }
      getBuildLog().status(t);
      getBuildPanel().update();
      updateTaskBadge();
      throw e;
    }
  }

  async function poll(t: any): Promise<void> {
    if (t.busy || t.finished) return;
    const restored = t.stored;
    t.busy = true;
    t.repoll = false;
    t.stored = false;
    getBuildLog().status(t);
    clearTimeout(t.timer);
    let delay = 2000;
    try {
      const d = await api(t, "poll", "", { id: t.id, offset: t.offset });
      t.offset = d.offset;
      t.finished = !d.more && d.code != null;
      if (d.stopped) t.stopped = true;
      appendLog(
        t,
        t.decoder.decode(bytes(d.chunk), { stream: !t.finished }),
        t.finished,
      );
      t.code = d.code;
      if (t.finished) t.stopping = false;
      t.state = d.more
        ? "补读中"
        : d.code == null
          ? t.stopping
            ? "正在停止"
            : d.active
              ? "运行中"
              : "状态未知"
          : t.stopped
            ? "已停止"
            : d.code === 0
              ? "成功"
              : "失败";
      t.error = "";
      if (t.finished && !t.ended && !restored) {
        t.ended = Date.now();
        if (!dialog.open && (t.spec || t.stopped)) {
          notify((t.label || project(t)) + " · " + (t.stopped ? "编译已停止" : "编译" + t.state));
        }
      }
      delay =
        d.more || t.repoll
          ? 50
          : d.active || t.stopping || Date.now() - t.started < 15000
            ? 2000
            : 0;
    } catch (e) {
      t.state = t.stopping ? "正在停止" : "状态未知";
      t.error = String(e);
      delay = t.repoll ? 50 : 0;
    }
    t.busy = false;
    persist();
    updateTaskBadge();
    getBuildLog().status(t);
    getBuildPanel().update();
    if (!t.finished && delay) t.timer = setTimeout(() => poll(t), delay);
  }

  async function jump(line: string, t: any = getActive(), silent = false): Promise<boolean> {
    const m = diag(line);
    if (!m || !t) return false;
    let path = m.path.replaceAll("\\", "/");
    const root = t.root.replaceAll("\\", "/").replace(/\/$/, "");
    const prefix = root + "/";
    if (!t.host ? path.toLowerCase().startsWith(prefix.toLowerCase()) : path.startsWith(prefix)) {
      path = path.slice(prefix.length);
    }
    if (t.spec) {
      const seq = nextTabRequest();
      path = await api(t, "buildSource", m.path, { spec: t.spec });
      if (seq !== getTabSeq()) return false;
    }
    const x = workspaces.get(identity(t));
    if (!x || x !== getWorkspace()) {
      if (x) switchTo(x);
      else if (!(await enter(t))) return false;
    } else {
      rememberFile();
    }
    const dock = getDock();
    if (!dock.visible("source")) dock.select("source");
    if (!(await openFile(path, { line: m.line, column: m.column }))) return false;
    head();
    if (!silent) notify("显示当前工作树 · " + path + " 第 " + m.line + " 行");
    return true;
  }

  async function stepBuildIssue(delta: number): Promise<void> {
    const listTasks = projectTasks();
    const active = getActive();
    const t = (active?.issues?.length ? active : listTasks.find((x) => x.issues?.length)) || null;
    if (!t?.issues?.length) {
      notify("当前工程编译输出暂无可跳转的报错或警告");
      return;
    }
    const errOnly = getBuildLog().issuesFilter();
    const errs = t.issues.filter((x: any) => x.error);
    const pool = errOnly && errs.length ? errs : t.issues;
    const next =
      t.issueCursor == null
        ? delta > 0
          ? 0
          : pool.length - 1
        : (t.issueCursor + delta + pool.length) % pool.length;
    t.issueCursor = next;
    const issue = pool[next];
    if (await jump(issue.line, t, true)) {
      notify("编译诊断 " + (next + 1) + " / " + pool.length + " · " + issue.path + ":" + issue.row);
    }
  }

  return {
    persist,
    projectTasks,
    buildBusy,
    startBuild,
    getBuildHistory,
    recordBuildHistory,
    build,
    cleanProjectBuilds,
    confirmStopBuild,
    stopBuild,
    poll,
    jump,
    stepBuildIssue,
  };
}
