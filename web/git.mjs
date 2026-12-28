import { scanReads } from "./git-cache.mjs";

// Each request belongs to one scan on one workspace. Never use the active
// workspace to resolve the path of a reply that might have arrived late.
const pageSize = 100;
const batchThreshold = 8;
const batchSize = 4;
const historyLimit = 40;
const overviewSize = 32;
const clock = () => new Date().toLocaleTimeString("zh-CN", { hour12: false });
const errorText = e => String(e?.message || e).slice(0, 500);
// Porcelain v1 uses both columns for the two sides of an unmerged path.
// Neither side represents an ordinary staged change.
const conflicts = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
const isWork = a => !conflicts.has(a.state) && a.state[1] !== " ";
const isStaged = a => !conflicts.has(a.state) && a.state[0] !== " " && a.state[0] !== "?";

const LOW_PRIORITY = /^(?:abi|art|bionic|bootable|build|dalvik|developers|development|docs|libcore|libnativehelper|pdk|sdk|tools)(?:\/|$)/;
const TAIL_PRIORITY = /^(?:cts|external|platform_testing|prebuilts|test|toolchain)(?:\/|$)/;

export const commitRows = rows => rows.map(line => {
  const split = line.lastIndexOf("\x1f");
  const core = split < 0 ? line : line.slice(0, split);
  const refs = split < 0 ? "" : line.slice(split + 1);
  const cols = core.split("\t");
  const row = [cols[0] || "", cols[1] || "", cols[2] || "", cols.slice(3).join(" ")];
  if (refs) row.refs = refs;
  return row;
});

// The diffstat can abbreviate a path or combine both names of a rename.
// Only the patch header has the full paths used by Git and the working tree.
function patchSideName(raw, prefix) {
  let path = raw.replace(/\t$/, "");
  if (path.startsWith('"')) {
    // Git uses C quoting. Skip octal escapes and other ambiguous encodings.
    try { path = JSON.parse(path); } catch { return null; }
  }
  if (!path.startsWith(prefix) || /[:\\\x00-\x1f\ufffd]/.test(path)) return null;
  const name = path.slice(prefix.length);
  if (name.split("/").some(part => !part || part === "." || part === ".." || /^\.(git|repo)$/i.test(part))) return null;
  return name;
}

function parseCommitBlocks(text, repo) {
  const blocks = [], stats = [];
  let block, previous = "", number = 0, header = false, special = false;
  for (const line of text.split(/\r\n?|\n/)) {
    number++;
    if (/^diff --(?:git|cc|combined) /.test(line)) {
      if (block) block.end = number - 1;
      block = { start: number };
      blocks.push(block);
      header = line.startsWith("diff --git ");
      special = false;
    } else if (!block) {
      if (line === "---") stats.length = 0;
      else if (/^ .+ \| +(?:\d+|Bin )/.test(line)) stats.push(number);
    } else if (header) {
      if (/^(?:index \S+|new (?:file )?mode) (?:160000|120000)$/.test(line)) special = true;
      if (line.startsWith("+++ ") && /^--- (?:"?a\/|\/dev\/null$)/.test(previous)) {
        const oldRel = previous === "--- /dev/null" ? null : patchSideName(previous.slice(4), "a/");
        const relPath = line === "+++ /dev/null" ? null : patchSideName(line.slice(4), "b/");
        if (!special) {
          if (oldRel) block.oldRel = oldRel;
          if (relPath) {
            block.relPath = relPath;
            block.path = repo === "." ? relPath : repo + "/" + relPath;
          } else if (oldRel && line === "+++ /dev/null") {
            block.deleted = true;
            block.displayPath = repo === "." ? oldRel : repo + "/" + oldRel;
          }
        }
      }
      if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line)) {
        block.hunk = number;
        header = false;
      }
    }
    previous = line;
  }
  if (block) block.end = number;
  for (const [i, entry] of blocks.entries()) {
    if (!entry.hunk) {
      delete entry.path;
      delete entry.relPath;
      delete entry.oldRel;
      delete entry.deleted;
      delete entry.displayPath;
    }
    // A truncated preview or custom stat format must not shift file associations.
    if (stats.length === blocks.length) entry.stat = stats[i];
  }
  return blocks;
}

export function commitSources(text, repo) {
  const blocks = parseCommitBlocks(text, repo);
  const files = blocks.filter(b => b.path);
  return files.length ? {blocks, files} : null;
}

export function commitDiffFiles(text, repo) {
  const blocks = parseCommitBlocks(text, repo);
  return blocks.filter(b => b.path || b.deleted);
}

export function matchAncestor(dirs, rawPath, isFolder = false) {
  const parts = rawPath.split("/");
  if (!isFolder) parts.pop();
  do {
    const dir = parts.join("/") || ".";
    if (dirs.has(dir)) return dir;
  } while (parts.pop() !== undefined);
  return null;
}

function repoTier(path) {
  if (TAIL_PRIORITY.test(path)) return 2;
  if (LOW_PRIORITY.test(path)) return 1;
  return 0;
}

function orderRepos(data, hints, contextDirs = []) {
  const rank = new Map();
  const dirs = new Set(data.dirs);
  // Only an actual ancestor counts. kernel/driver is not kernel/drivers.
  for (const file of hints) {
    const hit = matchAncestor(dirs, file, false);
    if (hit && !rank.has(hit)) rank.set(hit, rank.size);
  }
  const primaryCount = rank.size;
  for (const folder of contextDirs) {
    const hit = matchAncestor(dirs, folder, true);
    if (hit && !rank.has(hit)) rank.set(hit, rank.size);
  }
  const baseRank = rank.size;
  return [...dirs]
    .sort((a, b) => {
      const ra = rank.has(a) ? rank.get(a) : baseRank + repoTier(a);
      const rb = rank.has(b) ? rank.get(b) : baseRank + repoTier(b);
      return ra - rb;
    })
    .map((path, index) => {
      const priority = rank.has(path) && rank.get(path) < primaryCount;
      return {
        path,
        index,
        priority,
        source: data.sources?.[path] || "",
        limit: pageSize,
        staged: 0,
        partialStaged: 0,
        conflicts: 0,
        folded: new Set(),
        trackedFirst: (dirs.size === 1 && path === "." && data.sources?.[path] === "工程根") ||
          (!!data.batch && dirs.size >= batchThreshold && index === 0 && priority),
      };
    });
}

function orderedEntries(r) {
  if (!r.items) return [];
  if (!r.ordered) {
    r.ordered = r.items
      .map((a, j) => ({ a, j, tier: conflicts.has(a.state) ? 0 : isStaged(a) ? 1 : a.state === "??" ? 3 : 2 }))
      .sort((x, y) => x.tier - y.tier || x.j - y.j);
  }
  return r.ordered;
}

function status(g) {
  let label;
  if (g.error) label = "发现失败";
  else if (!g.discovered) return "发现仓库…";
  else if (g.repos.length === 1 && g.selected.checkingFile) return g.selected.checkingFile.label;
  else if (!g.repos.length) label = "未识别 Git 仓库";
  else {
    const countText = g.count || g.done
      ? g.count + " 项" + (g.staged ? "（已暂存 " + g.staged + "）" : "") + " · "
      : "";
    label = countText + "已查 " + g.done + "/" + g.repos.length;
    if (g.conflicts) label += " · 冲突 " + g.conflicts;
    if (g.failed) label += " · 失败 " + g.failed;
    if (g.repos.some(r => r.partial)) label += " · 仅已跟踪";
  }
  if (g.partial || g.warned) label += " · 范围不完整";
  return label;
}

export function createGitPanel({
  api, btn, item, cap, esc, project, isCurrent, visible, switching, panel, updateFooter, notify, icon, el,
}) {
  // A status update can move the filter or
  // replace the row under a pressed button. Let the native click run first.
  let press;
  function clearPress() {
    if (!press) return;
    const current = press;
    press = null;
    clearTimeout(current.timer);
    current.finish();
  }
  el("list").addEventListener("pointerdown", event => {
    const info = el("gitInfo");
    if (!event.isPrimary || event.button || !info || !event.target?.closest?.("button, summary")) return;
    clearPress();
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const timer = setTimeout(clearPress, 2000);
    press = { id: event.pointerId, info, done, finish, timer };
  });
  el("list").addEventListener("click", clearPress, true);
  function release(event) {
    if (!press || (event?.pointerId != null && press.id !== event.pointerId)) return;
    const current = press;
    setTimeout(() => {
      if (press === current) press = null;
      clearTimeout(current.timer);
      current.finish();
    }, 0);
  }
  function listen(win) {
    const controller = new AbortController();
    const { signal } = controller;
    for (const type of ["pointerup", "pointercancel"])
      win.addEventListener(type, release, {capture:true, signal});
    for (const type of ["blur", "contextmenu", "wheel", "keydown"])
      win.addEventListener(type, clearPress, {passive:true, capture:type!=="blur", signal});
    win.document.documentElement.addEventListener("pointerleave", release, {signal});
    win.addEventListener("focus", () => checkActive(), {signal});
    win.document.addEventListener("visibilitychange", () => {
      if (!win.document.hidden) checkActive();
    }, {signal});
    return () => controller.abort();
  }
  listen(window);

  el("list").addEventListener("input", event => {
    if (event.target.id === "gitMessage" && activeHost && activeHost.x.git === activeHost.g) {
      const { x, g } = activeHost;
      const r = g.selected;
      if (!r || g.overview) return;
      if (event.target.value) x.gitDrafts.set(draftKey(r), event.target.value);
      else x.gitDrafts.delete(draftKey(r));
      updateSubmit(x, r);
    }
    if (event.target === el("gitRepoFilter") && activeHost && activeHost.x.git === activeHost.g) {
      applySearch(activeHost.x, activeHost.g, event.target.value);
    }
  });
  el("list").addEventListener("keydown", event => {
    if (event.key === "Escape" && event.target === el("gitRepoFilter") && event.target.value &&
        !event.isComposing && event.keyCode !== 229 && activeHost && activeHost.x.git === activeHost.g) {
      event.preventDefault();
      event.target.value = "";
      applySearch(activeHost.x, activeHost.g, "");
    }
  });
  el("list").addEventListener("scroll", event => {
    const log = event.target;
    if (log.id !== "gitLogRows" || !activeHost || !log.clientHeight) return;
    const {x, g} = activeHost;
    if (x.git !== g || g.overview || g.history || !visible(x)) return;
    const down = log.scrollTop > (log.lastTop || 0);
    log.lastTop = log.scrollTop;
    if (down && log.scrollHeight - log.scrollTop - log.clientHeight < 90)
      appendLog(x, g, g.selected).catch(e => {
        if (x.git === g && log.isConnected) notify(e);
      });
  }, true);
  el("list").addEventListener("toggle", event => {
    if (event.target?.id === "gitRecentDetails" && activeHost && activeHost.x.git === activeHost.g) {
      activeHost.x.historyCollapsed = !event.target.open;
    }
  }, true);

  let activeHost = null;
  // An external editor or shell doesn't go through refreshFile. Only check
  // the visible checkout, without putting the panel into its loading state.
  setInterval(() => checkActive(true), 3000);
  async function checkActive(periodic = false) {
    if (!activeHost || switching()) return;
    const { x, g } = activeHost, r = g.selected;
    if (x.git !== g || !visible(x) || g.stopped || g.overview || g.history || !r?.done ||
        r.loading || r.checkingFile || r.rechecking || x.gitWrite || uncertain(x, r)) return;
    const doc = el("gitLogRows")?.ownerDocument;
    if (!doc || doc.hidden || (periodic && (g.busy || !doc.hasFocus() || !el("list").clientHeight))) return;
    const start = Date.now();
    if (start - r.checkedAt < (periodic ? Math.max(15000, (r.checkMs || 0) * 10) : 1000)) return;
    // A save, staging, or a newer scan replaces this array. Never apply an
    // older reply on top of it, even if the filenames didn't change.
    const items = r.items;
    const current = () => x.git === g && !g.stopped && visible(x) && g.selected === r &&
      !g.overview && !g.history && !switching() && !x.gitWrite && r.items === items && r.done && !r.loading;
    r.rechecking = true;
    try {
      const result = await request(x, g, "status", r.path, {
        trackedOnly: false, reportWarnings: true, branch: true, writeSnapshot: true, interactive: false,
      });
      if (!current()) return;
      r.checkedAt = Date.now();
      r.checkMs = r.checkedAt - start;
      const branchChanged = result.branch !== r.branch;
      if (!branchChanged && !result.warning && result.items.length === items.length &&
          items.every((a, i) => a.name === result.items[i].name && a.state === result.items[i].state &&
            a.old === result.items[i].old) && result.snapshot?.index === r.snapshot?.index &&
          result.snapshot?.tip === r.snapshot?.tip) return;
      replaceSnapshot(g, r, result);
      g.reads.invalidate(r.path);
      if (r.warning) {
        r.done = false;
        g.done--;
      } else if (branchChanged || (r.snapshot && r.historyCache && (r.historyCache.rows[0]?.[0] || "") !== r.snapshot.tip)) {
        loadHistory(x, g, r, {refresh:true}).catch(() => {});
      }
    } catch (e) {
      if (!current()) return;
      r.error = "自动核对工作区失败 · " + errorText(e);
      r.done = false;
      g.done--;
      g.failed++;
    } finally {
      r.rechecking = false;
    }
    update(x, g, r, true);
  }

  // Start at most one speculative read after a deliberate hover. A click
  // can reuse that exact request, but only a click may display the reply.
  let hoverTimer, warming = false;
  const cancelHover = () => clearTimeout(hoverTimer);
  el("list").addEventListener("pointerdown", cancelHover, true);
  el("list").addEventListener("pointerout", event => {
    if (!event.target?.closest?.("button")?.contains(event.relatedTarget)) cancelHover();
  });
  el("list").addEventListener("pointerover", event => {
    const row = event.target?.closest?.("button[data-action]");
    if (!row || row.contains(event.relatedTarget) || event.buttons || event.pointerType !== "mouse") return;
    cancelHover();
    const {x, g} = activeHost || {};
    if (!g || !visible(x) || warming || !["recentCommit","commit","stage","work"].includes(row.dataset.action)) return;
    hoverTimer = setTimeout(async () => {
      if (warming || !row.isConnected || !row.matches(":hover") || !visible(x) ||
          x.git !== g || x.gitWrite || g.stopped || press) return;
      const {action, value} = row.dataset;
      warming = true;
      try {
        if (action === "recentCommit" || action === "commit") {
          const repo = action === "commit" ? g.history?.repo : g.selected?.path;
          const history = action === "commit" ? g.history : g.selected?.historyCache;
          const commit = history?.rows[+value]?.[0];
          if (repo && commit) await g.reads.commit(repo, commit,
            () => api(x, "show", repo, {commit, prefetch:true}), true);
        } else {
          const [i, j] = value.split(",");
          const r = g.repos[i], file = r?.items?.[j];
          if (!file || !r.done || r.loading || r.checkingFile || file.state === "??") return;
          const options = {stage: action === "stage", name:file.name, state:file.state, old:file.old};
          await g.reads.diff(r.path, options, () => api(x, "diff", r.path, {...options, prefetch:true}), true).fresh;
        }
      } catch {
        // A failed speculative read is retried on demand.
      } finally {
        warming = false;
      }
    }, 160);
  });

  async function request(x, g, op, path, options) {
    try {
      return await api(x, op, path, options);
    } finally {
      // Only hold replies for the panel that actually received pointerdown.
      while (press && x.git === g && visible(x) && press.info === el("gitInfo")) await press.done;
    }
  }
  const repoTitle = (x, r) => r.path === "." ? project(x) : r.path;
  function formatCommitMeta(row) {
    const base = row[0].slice(0, 8) + " · " + row[1] + " " + row[2];
    return row.refs ? "[" + row.refs + "] · " + base : base;
  }
  const recentItem = (row, i, action) => item(
    action, row[3] || row[0].slice(0, 8), formatCommitMeta(row), "History", i,
  );

  function summary(g) {
    if (g.selected && !g.overview) {
      if (g.repos.length > 1) return '<small class="gitProgress">' + esc(g.status) + '</small>';
      const elapsed = Math.floor((Date.now() - g.start) / 1000);
      return g.busy && elapsed >= 3 ? '<small class="gitProgress">检查工作区 · 已等 ' + elapsed + ' 秒</small>' : "";
    }
    const elapsed = Math.floor((Date.now() - g.start) / 1000);
    const active = g.busy || g.repos.some(r => r.loading);
    const time = active ? (elapsed ? "已等 " + elapsed + " 秒" : "") : g.updated || "";
    return '<div class="gitSummary"><strong>' + esc(g.status) + '</strong><small>' + esc(time) +
      '</small></div>' + (g.scope ? cap(g.scope) : "");
  }

  function searchBox(g) {
    if (g.repos.length < batchThreshold) return "";
    return '<div id="gitSearchBox"><input id="gitRepoFilter" type="search" autocomplete="off" spellcheck="false" ' +
      'placeholder="筛选仓库路径或分支" title="优先查询匹配路径的仓库" aria-label="筛选仓库" value="' + esc(g.searchTerm || "") + '"></div>';
  }

  function actions(g) {
    if (g.error) return '<div class="gitAlert">' + esc(g.error) + '</div>' +
      btn("refresh", "重试发现仓库", "RefreshCw", "row");
    const hasFilter = g.filtered || g.stagedOnly || g.searchTerm;
    const anyVisible = hasFilter && g.repos.some(r => included(g, r));
    return (g.warnings || []).map(w => '<div class="gitAlert">' + esc(w) + '</div>').join("") +
      (g.parentRoot ? btn("parentGit", "打开上级仓库", "FolderOpen", "row", g.parentRoot) : "") +
      (!g.repos.length && g.discovered && !g.parentRoot
        ? cap("请打开包含 .git 或 .repo 的目录，或先打开目标源码，再刷新 Git。") : "") +
      (g.repos.length > 1 ? btn("gitFilter", g.filtered ? "显示全部仓库" : "只看改动和失败", "ListFilter", "row" + (g.filtered ? " on" : "")).replace("<button ", '<button aria-pressed="' + Boolean(g.filtered) + '" ') : "") +
      (g.repos.length > 1 && (g.staged > 0 || g.stagedOnly)
        ? btn("gitStaged", g.stagedOnly ? "退出已暂存筛选" : "只看已暂存的仓库（" + g.stagedRepos + "）", "Check", "row" + (g.stagedOnly ? " on" : "")).replace("<button ", '<button aria-pressed="' + Boolean(g.stagedOnly) + '" ') : "") +
      (hasFilter && !anyVisible
        ? cap(g.done < g.repos.length ? "目前没有匹配项，仍有仓库未查完。" : "已查仓库中没有匹配项。") : "");
  }

  function label(r, g) {
    if (r.loading) return r.partial ? "补查未跟踪…" : r.trackedFirst && !r.items ? "查已跟踪…" : "查询中…";
    if (r.error) return "查询失败";
    if (r.warning) return "结果不完整";
    if (r.partial || !r.items) return "等待中";
    if (!r.items.length) return "无改动";
    if (r.conflicts) return "冲突 " + r.conflicts + " · 共 " + r.items.length + " 项";
    if (r.staged) {
      return r.staged === r.items.length
        ? "已暂存 " + r.staged + " 项"
        : "已暂存 " + r.staged + " · 共 " + r.items.length + " 项";
    }
    return r.items.length + " 项";
  }

  function overviewRow(r, a, j) {
    const key = r.index + "," + j, state = a.state;
    const staged = isStaged(a), work = !conflicts.has(state) && state[1] !== " " && state[1] !== "?";
    const display = a.name.replace(/\/$/, "");
    const slash = display.lastIndexOf("/");
    const title = a.old ? a.old + " → " + a.name : a.name;
    const name = display.slice(slash + 1) + (a.name.endsWith("/") ? "/" : "");
    const parentBase = a.old ? "原路径 " + a.old : slash >= 0 ? display.slice(0, slash) : "";
    const dualNote = staged && work ? (state[1] === "D" ? "暂存后已在工作区删除" : "暂存后工作区另有修改") : "";
    const parent = parentBase && dualNote ? parentBase + " · " + dualNote : parentBase || dualNote;
    const stateClass = letter => ({
      A: "gitCodeAdd", M: "gitCodeModify", D: "gitCodeDelete", R: "gitCodeRename",
      C: "gitCodeRename", U: "gitCodeConflict", "?": "gitCodeUnknown",
    }[letter] || "gitCodeOther");
    const stateCode = state === "??"
      ? '<span class="gitCodeCell gitCodeUnknown">??</span>'
      : [state[0], state[1]].map((letter, i) => {
        if (!letter || letter === " ") return '<span class="gitCodeCell gitCodeEmpty">&nbsp;</span>';
        const stagedModify = i === 0 && letter === "M";
        return '<span class="gitCodeCell ' + stateClass(letter) + (stagedModify ? " gitCodeStagedModify" : "") + '">' +
          esc(letter) + '</span>';
      }).join("");
    return '<div class="gitFile' + (staged ? " hasStaged" : "") + '"><div class="line">' +
      '<button type="button" class="grow" data-action="changed" title="' + esc(title) +
      '" aria-label="' + esc(title) + '" data-value="' + key + '">' +
      '<code class="gitCode" aria-label="Git 状态 ' + esc(state) + '" title="Git 状态 ' + esc(state) + '">' + stateCode + '</code><span class="ellipsis"> ' +
      esc(name) + '</span></button>' +
      (staged ? btn("stage", "暂存区", "", "gitLayer isStaged", "查看已暂存差异 · " + a.name, key) : "") +
      (work ? btn("work", "工作区", "", "gitLayer", "查看未暂存差异 · " + a.name, key) : "") +
      "</div>" + (parent ? '<small class="ellipsis' + (dualNote ? " gitPartNote" : "") + '" title="' + esc(title) + '">' + esc(parent) + '</small>' : "") + "</div>";
  }

  function renderEntries(r, entries, prevTier = -1) {
    let out = "", lastTier = prevTier;
    const unstagedTotal = r.items.length - r.staged - r.conflicts;
    for (const entry of entries) {
      if (r.staged || r.conflicts) {
        if (entry.tier === 0 && lastTier !== 0) {
          out += '<div class="gitGroup conflictGroup"><span>未解决冲突 · ' + r.conflicts + ' 项</span></div>';
        } else if (entry.tier === 1 && lastTier !== 1) {
          const partialHint = r.partialStaged ? " · " + r.partialStaged + " 项另有未暂存" : "";
          out += '<div class="gitGroup stagedGroup"><span>准备提交 · 已暂存 ' + r.staged + ' 项' + partialHint + '</span>' +
            btn("repoStage", "已暂存差异", "", "gitLayer isStaged", "查看本仓全部已暂存差异 · " + r.path, r.index) +
            '</div>';
        } else if (entry.tier > 1 && lastTier <= 1 && unstagedTotal > 0) {
          out += '<div class="gitGroup"><span>工作区未暂存 / 未跟踪 ' + unstagedTotal + ' 项</span></div>';
        }
      }
      lastTier = entry.tier;
      out += overviewRow(r, entry.a, entry.j);
    }
    return out;
  }

  function details(r, g) {
    const entries = orderedEntries(r);
    const canQueryNow = g && !r.loading && !r.items && !r.error && g.repos.length > 1 && g.searchTerm;
    return (r.partial ? cap("仅显示已跟踪改动，未跟踪项尚未查完。") : "") +
      (r.warning ? '<div class="gitAlert">' + esc(r.warning) + '</div>' : "") +
      (r.error ? '<div class="gitAlert">' + esc(r.error) + '</div>' : "") +
      (!r.loading && (r.error || r.warning)
        ? btn("retry", "重试", "RefreshCw", "row", "重新检查 " + r.path, r.index) : "") +
      (canQueryNow
        ? btn("queryNow", "立即查询此仓库", "RefreshCw", "row", "优先查询 " + r.path, r.index) : "") +
      (entries.length ? renderEntries(r, entries.slice(0, r.limit), -1) : "") +
      (entries.length > r.limit ? btn("gitMore", "继续显示改动", "ChevronDown", "row", "继续显示改动", r.index) : "");
  }

  function matchesSearch(g, r) {
    if (!g.searchTerm) return true;
    const q = g.searchTerm;
    return r.path.toLowerCase().includes(q) || (r.branch && r.branch.toLowerCase().includes(q));
  }

  const included = (g, r) => {
    if (!matchesSearch(g, r)) return false;
    if (g.stagedOnly) return !!(r.retrying || r.staged);
    if (g.filtered) return !!(r.retrying || r.error || r.warning || r.items?.length);
    return true;
  };

  // Filter the complete scan, but mount only one page of variable-height
  // cards. Keep indices in the original scan for all action handlers.
  function overviewPage(g) {
    const rows = g.filtered || g.stagedOnly || g.searchTerm
      ? g.repos.filter(r => included(g, r)) : g.repos;
    const last = Math.max(0, Math.ceil(rows.length / overviewSize) - 1);
    const page = g.page = Math.max(0, Math.min(g.page || 0, last));
    const start = page * overviewSize;
    const nav = !last ? "" :
      (page ? btn("gitPage", "上一页", "ArrowLeft", "", "上一页仓库", "-1") : "") +
      '<small>' + (page + 1) + " / " + (last + 1) + " · " + rows.length + " 仓</small>" +
      (page < last ? btn("gitPage", "下一页", "ArrowRight", "", "下一页仓库", "1") : "");
    return { nav, rows: rows.slice(start, start + overviewSize) };
  }

  function syncPage(x, g, reset = false) {
    if (reset) g.page = 0;
    const list = el("gitRepos"), bar = el("gitPages");
    if (!list || !bar) return;
    const { nav, rows } = overviewPage(g);
    if (bar.dataset.nav !== nav) {
      bar.innerHTML = nav;
      bar.dataset.nav = nav;
    }
    const keep = new Set(rows.map(r => "repo-" + r.index));
    for (const card of [...list.children]) if (!keep.has(card.id)) card.remove();
    // The scan order is stable. Insert missing cards without detaching a
    // focused button or rebuilding a loaded diff in a neighbouring card.
    for (const [i, r] of rows.entries()) {
      const current = list.children[i];
      if (current?.id !== "repo-" + r.index)
        (current || list).insertAdjacentHTML(current ? "beforebegin" : "beforeend", section(x, g, r));
      else if (reset && !r.loading && !r.items && !r.error)
        current.querySelector(".gitChanges").innerHTML = details(r, g);
    }
  }

  function turnPage(x, g, delta) {
    if (!g.overview || g.history || !visible(x)) return;
    g.page += delta;
    syncPage(x, g);
    el("list").scrollTop = 0;
    el("gitRepos").querySelector("button")?.focus({ preventScroll: true });
  }

  function branch(r) {
    const current = r.branch || "查看分支";
    return btn("branchPicker", current, "GitBranch", "gitBranch", "切换分支 · " + current, r.index);
  }
  function repoRecentView(r) {
    if (!r.recentOpen) return "";
    if (r.recentError) return cap("近期提交读取失败 · " + r.recentError);
    if (!r.historyCache) return cap("正在读取近期提交…");
    if (!r.historyCache.rows.length) return cap("尚无提交");
    return r.historyCache.rows.slice(0, 3).map((a, i) => {
      const subject = a[3] || a[0].slice(0, 8);
      const refBadge = a.refs ? '<span class="gitRef">' + esc(a.refs.split(", ")[0]) + '</span>' : "";
      return '<button type="button" class="row" data-action="repoRecentCommit" title="' +
        esc(subject + " · " + formatCommitMeta(a)) + '" data-value="' + r.index + ',' + i + '">' +
        '<span class="ellipsis">' + esc(subject) + '</span>' + refBadge + '</button>';
    }).join("");
  }

  function section(x, g, r) {
    const name = repoTitle(x, r);
    return '<section class="gitRepo" id="repo-' + r.index + '">' +
      '<div class="line">' + btn("history", name, "GitBranch", "grow", "提交历史 · " + name, r.index) +
      '<small class="gitState' + (r.staged ? " isStaged" : "") + '">' + label(r, g) + '</small></div>' +
      '<div class="gitMeta">' + esc(r.source) + (r.source ? " · " : "") +
      btn("repoHistory", "提交历史", "History", "", "查看近期提交 · " + name, r.index) +
      btn("toggleRepoRecent", r.recentOpen ? "收起近期" : "近期 3 条", "", "gitPill" + (r.recentOpen ? " on" : ""), "在卡片内展开或收起最近 3 条提交 · " + name, r.index).replace("<button ", '<button aria-expanded="' + Boolean(r.recentOpen) + '" ') +
      btn("chooseRepo", "进入仓库", "", "gitPill", "查看改动与提交 · " + name, r.index) +
      '</div>' +
      '<div class="gitHead">' + branch(r) + '</div>' +
      '<div class="repoRecent"' + (r.recentOpen ? "" : " hidden") + '>' + repoRecentView(r) + '</div>' +
      '<div class="gitChanges">' + details(r, g) + '</div></section>';
  }

  const draftKey = r => JSON.stringify([r.path, r.branch || ""]);
  const draft = (x, r) => x.gitDrafts.get(draftKey(r)) || "";
  const disabled = (html, reason) => reason ? html.replace("<button ", "<button disabled ") : html;
  const uncertain = (x, r) => x.unconfirmedGit?.get(r.path);

  function blockWrite(x, r) {
    if (x.gitWrite) return "正在更新 Git";
    if (uncertain(x, r)) return "请核对上次操作的结果";
    if (!r.done || r.loading || r.checkingFile || r.warning || r.error) return "请等待工作区检查完成";
    if (!r.snapshot || !r.branch) return "请刷新 Git 核对当前分支和暂存区";
    return "";
  }

  function blockCommit(x, r) {
    if (r.conflicts) return "请先解决合并冲突";
    if (!r.staged) return "请先点击文件右侧的 + 暂存";
    if (r.branch?.startsWith("HEAD (")) return "请先切换到本地分支";
    return blockWrite(x, r) || (draft(x, r).trim() ? "" : "请填写提交说明");
  }

  function submitButton(x, r) {
    const reason = blockCommit(x, r);
    const label = x.gitWrite?.op === "commitStaged" ? "正在提交…" :
      r.staged ? "提交已暂存的 " + r.staged + " 项" : "提交已暂存的更改";
    const title = reason || "仅提交当前仓库的暂存内容 · Ctrl+Enter";
    return disabled(btn("commitStaged", label, "Check", "gitSubmit", title, r.index), reason)
      .replace("</button>", "<kbd>Ctrl ↵</kbd></button>");
  }

  function updateSubmit(x, r) {
    const submit = el("gitSubmit");
    if (submit) submit.innerHTML = submitButton(x, r);
  }

  // Drafts live in Monaco. Never include them in Git counts or write snapshots.
  function editHint(x) {
    const files = x.tabs.filter(f => f.path && (f.dirty || f.busy));
    if (!files.length) return "";
    const first = files.find(f => f.busy) || files.find(f => f === x.file) || files[0];
    return (first.busy ? "正在保存" : "未保存") + " · " + first.path +
      (files.length > 1 ? " 等 " + files.length + " 个文件" : "");
  }

  function editState(x) {
    if (!x.git || !visible(x)) return;
    const hint = el("gitDraftHint");
    if (hint) hint.textContent = editHint(x);
  }

  function layerRow(x, r, a, j, layer) {
    const key = r.index + "," + j;
    const staged = layer === "stage", conflict = layer === "conflict", dir = a.name.endsWith("/");
    const path = a.name.replace(/\/$/, "");
    const slash = path.lastIndexOf("/");
    const parent = a.old ? "原路径 " + a.old : path.slice(0, Math.max(0, slash));
    const both = isStaged(a) && isWork(a);
    const code = conflict ? a.state : a.state === "??" ? "??" : a.state[staged ? 0 : 1];
    const color = conflict ? "Conflict" : ({
      A: "Add", M: staged ? "StagedModify" : "Modify", D: "Delete", R: "Rename", C: "Rename", "??": "Unknown",
    }[code] || "Other");
    const untracked = a.state === "??";
    const title = (dir ? "在文件树中定位" : conflict ? "打开冲突文件" : untracked ? "打开文件" :
      staged ? "查看已暂存差异" : "查看工作区差异") + " · " + a.name;
    const action = dir || conflict || untracked ? "changed" : layer;
    const reason = blockWrite(x, r);
    const hint = staged ? "取消暂存" : both ? "暂存此文件的全部修改" : "暂存";
    const control = dir ? btn("expandUntracked", "", "ChevronDown", "fileOp", "展开目录，逐个暂存新文件", key)
      : conflict ? "" : disabled(btn(staged ? "unstageFiles" : "stageFiles", "", staged ? "Minus" : "Plus",
        "fileOp", reason || hint + " · " + a.name, key), reason);
    return '<div class="gitFile changeRow"><button type="button" class="gitPath" data-action="' + action +
      '" data-value="' + key + '" title="' + esc(title) + '" aria-label="' + esc(title) + '">' +
      '<code class="gitCodeCell gitCode' + color + '">' + esc(code) + '</code>' +
      '<span class="fileLabel"><span class="ellipsis">' + esc(a.name.slice(slash + 1)) + '</span>' +
      (parent ? '<small class="ellipsis">' + esc(parent) + '</small>' : "") + '</span>' +
      (both ? '<small class="gitPartNote">' + (staged ? "另有修改" : "部分暂存") + "</small>" : "") +
      '</button>' + control + '</div>';
  }

  function layerGroup(x, r, layer, title, rows) {
    const staged = layer === "stage", folded = r.folded.has(layer);
    const batch = rows.length > 1 && layer !== "conflict" && rows.every(({a}) => !a.name.endsWith("/"));
    const state = blockWrite(x, r);
    const name = staged ? "全部取消" : "全部暂存";
    return '<section class="gitLayerGroup" data-layer="' + layer + '"><div class="groupHeading">' +
      btn("toggleGroup", title, folded ? "ChevronRight" : "ChevronDown", "groupName", title, r.index + "," + layer).replace("<button ", '<button aria-expanded="' + (!folded) + '" ') +
      '<span class="gitCount">' + rows.length + '</span><span class="grow"></span>' +
      (staged && rows.length ? btn("repoStage", "", "FileDiff", "", "查看本仓全部已暂存差异", r.index) : "") +
      (batch ? disabled(btn(staged ? "unstageFiles" : "stageFiles", name, staged ? "Minus" : "Plus", "batchOp",
        state || name + " · 本仓共 " + rows.length + " 项", r.index + ",all"), state) : "") +
      '</div>' + (folded ? "" : rows.length ? rows.slice(0, r.limit).map(({a, j}) => layerRow(x, r, a, j, layer)).join("") +
        (rows.length > r.limit ? btn("gitMore", "继续显示改动", "ChevronDown", "row", "继续显示改动", r.index + "," + layer) : "")
        : cap("点文件右侧的 + 暂存")) + "</section>";
  }

  function changeList(x, r) {
    const pending = r.loading || r.checkingFile || (!r.items && !r.error && !r.queued);
    const work = [], staged = [], unmerged = [];
    for (const row of orderedEntries(r)) {
      if (row.tier === 0) unmerged.push(row);
      if (isStaged(row.a)) staged.push(row);
      if (isWork(row.a)) work.push(row);
    }
    const warning = [r.warning, r.error].filter(Boolean).map(msg =>
      '<div class="gitAlert">' + esc(msg) + '</div>').join("");
    const waiting = x.gitWrite?.path === r.path ? cap(x.gitWrite.label) :
      r.checkingFile ? cap(r.checkingFile.label) :
      r.partial ? cap("仅显示已跟踪改动，未跟踪项尚未查完。") : pending ? cap(label(r)) : "";
    const retry = (warning || !r.items) && !pending ? btn("retry", warning ? "重试" : "立即查询此仓库",
      "RefreshCw", "row", "重新检查 " + r.path, r.index) : "";
    const uncertainWrite = uncertain(x, r);
    const alert = uncertainWrite ? '<div class="gitAlert">' + esc(uncertainWrite.message) +
      btn("checkWrite", uncertainWrite.checked ? "已核对，解除写入限制" : "核对仓库状态", "RefreshCw", "row",
        "检查最新提交和暂存区，不重复写入", r.index) + '</div>' : "";
    const failure = r.writeError ? '<div class="gitAlert">' + esc(r.writeError) + '</div>' : "";
    return alert + failure + waiting + warning + retry +
      (r.partialStaged ? '<div class="partialNote">同一文件有两份改动，只提交已暂存的部分。</div>' : "") +
      (unmerged.length ? layerGroup(x, r, "conflict", "未解决冲突", unmerged) : "") +
      (staged.length || work.length ? layerGroup(x, r, "stage", "已暂存", staged) : "") +
      (work.length ? layerGroup(x, r, "work", "工作区", work) : "") +
      (r.done && !r.items.length && !pending ? '<div class="gitClean">' + icon.CircleCheck + '工作区干净</div>' : "");
  }

  function logRows(r, offset = 0) {
    if (r.recentError) return cap("近期提交读取失败 · " + r.recentError) +
      btn("reloadLog", "重试历史", "RefreshCw", "row", "重试历史", r.index);
    const data = r.historyCache;
    if (!data) return cap("正在读取提交历史…");
    if (!data.rows.length) return cap("尚无提交");
    return data.rows.slice(offset).map((row, index) => {
      const subject = row[3] || row[0].slice(0, 8);
      return '<button type="button" class="gitLogRow" data-action="recentCommit" data-value="' + (offset + index) +
        '" title="' + esc(subject + "\n" + formatCommitMeta(row)) + '">' +
        '<span class="gitLane"></span><span class="fileLabel"><span class="logSubject"><span class="ellipsis">' + esc(subject) + '</span>' +
        (row.refs ? '<span class="gitRef">' + esc(row.refs.startsWith("HEAD") ? "HEAD" : row.refs.split(", ")[0]) + '</span>' : "") +
        '</span><small><span>' + esc(row[2] + " · ") + '</span><span class="ellipsis">' + esc(row[1]) + '</span><span>' + esc(" · " + row[0].slice(0, 8)) +
        '</span></small></span></button>';
    }).join("") + (data.hasMore ? btn("moreLog", "继续加载提交", "ChevronDown", "row", "继续加载提交", r.index) : "");
  }

  function selectedView(x, g) {
    const r = g.selected;
    const multi = g.repos.length > 1;
    const name = repoTitle(x, r);
    const choice = multi ? '<div class="line gitChoose">' + btn("repoPicker", name, "FolderGit2", "grow", "切换仓库 · " + name) +
      btn("gitOverview", "", "ListFilter", "", "全部仓库 · " + g.repos.length) + '</div>' :
      r.path !== "." ? cap(name + (r.source ? " · " + r.source : "")) : "";
    return '<div class="gitSplit"><div class="gitUpper" id="repo-' + r.index + '">' + choice +
      '<div id="gitInfo">' + summary(g) + '</div>' + (g.warnings || []).map(msg =>
        '<div class="gitAlert">' + esc(msg) + '</div>').join("") +
      (g.parentRoot ? btn("parentGit", "打开上级仓库", "FolderOpen", "row", g.parentRoot) : "") +
      '<div class="gitHead">' + branch(r) + '</div>' +
      '<div id="gitDraftHint" role="status">' + esc(editHint(x)) + '</div>' +
      '<div class="gitComposer"><textarea rows="2" id="gitMessage" aria-label="提交说明" spellcheck="false" placeholder="填写提交说明"' +
      (!r.branch || x.gitWrite || uncertain(x, r) ? " disabled" : "") + '>' + esc(draft(x, r)) +
      '</textarea><div id="gitSubmit">' + submitButton(x, r) + '</div></div>' +
      '<div class="gitChanges">' + changeList(x, r) + '</div></div>' +
      '<div id="gitRecent"><div id="gitDivider" role="separator" aria-orientation="horizontal" aria-label="调整提交历史高度" tabindex="0"></div>' +
      btn("repoHistory", "", "Maximize2", "expandHistory", "展开完整提交历史", r.index) +
      '<details id="gitRecentDetails"' + (x.historyCollapsed ? "" : " open") + '><summary>' +
      icon.ChevronDown + '提交历史</summary><div id="gitLogRows" tabindex="0" role="region" aria-label="提交历史列表">' + logRows(r) + '</div></details></div></div>';
  }

  function updateBranch(row, r) {
    const button = row.querySelector(".gitBranch");
    const name = r.branch || "查看分支";
    if (button && button.textContent !== name) {
      button.querySelector("span").textContent = name;
      button.title = "切换分支 · " + name;
      button.setAttribute("aria-label", button.title);
    }
  }

  function updateSelected(x, g, r) {
    const row = el("repo-" + r.index);
    const input = el("gitMessage");
    if (!row || !input) return;
    updateBranch(row, r);
    input.disabled = !!(x.gitWrite || uncertain(x, r) || !r.branch);
    if (input.value !== draft(x, r)) input.value = draft(x, r);
    updateSubmit(x, r);
    const changes = row.querySelector(".gitChanges");
    const focus = changes.contains(el("list").ownerDocument.activeElement) ? el("list").ownerDocument.activeElement : null;
    changes.innerHTML = changeList(x, r);
    syncPreview(x);
    if (focus) {
      const target = [...changes.querySelectorAll("button")].find(b =>
        b.dataset.action === focus.dataset.action && b.title === focus.title);
      (target || row.querySelector(".gitBranch"))?.focus({ preventScroll: true });
    }
  }

  function toggleGroup(x, g, r, layer) {
    if (!r || r !== g.selected) return;
    if (r.folded.has(layer)) r.folded.delete(layer);
    else r.folded.add(layer);
    updateSelected(x, g, r);
  }

  // Resolve the selection again after a refresh. The order can change after a save.
  function syncPreview(x) {
    if (!visible(x) || !el("gitLogRows")) return;
    for (const node of el("list").querySelectorAll(".chosen")) node.classList.remove("chosen");
    const r = x.git?.selected, f = x.file;
    if (!r || !f) return;
    const prefix = r.path === "." ? "" : r.path + "/";
    const mark = f.path?.startsWith(prefix) ? { layer: "changed", name: f.path.slice(prefix.length) }
      : f.repo === r.path ? f.gitMark : null;
    if (!mark) return;
    const { layer, name, commit } = mark;
    if (commit) {
      const i = r.historyCache?.rows.findIndex(row => row[0] === commit);
      if (i != null && i >= 0) {
        el("gitLogRows").querySelector('[data-value="' + i + '"]')?.classList.add("chosen");
      }
    } else {
      const j = r.items?.findIndex(item => item.name === name);
      if (j != null && j >= 0) {
        el("repo-" + r.index)?.querySelector('.gitPath[data-action="' + layer + '"][data-value="' +
          r.index + ',' + j + '"]')?.closest(".changeRow")?.classList.add("chosen");
      }
    }
  }

  function renderLog(x, r) {
    if (!visible(x) || x.git?.selected !== r || !el("gitLogRows")) return;
    el("gitLogRows").innerHTML = logRows(r);
    syncPreview(x);
  }

  async function appendLog(x, g, r) {
    const h = r?.historyCache;
    if (!h?.hasMore || r.paging) return;
    r.paging = true;
    const more = el("gitLogRows")?.querySelector('[data-action="moreLog"] span');
    if (more) more.textContent = "正在加载更早的提交…";
    try {
      const page = await loadHistory(x, g, r, {skip: h.rows.length, tip: h.rows[0]?.[0]});
      if (x.git !== g || r.historyCache !== h) return;
      const first = h.rows.length;
      h.rows.push(...page.rows);
      h.hasMore = page.hasMore;
      if (!visible(x) || r !== g.selected) return;
      // Replace just the paging control. Keep existing rows, focus and scroll position.
      const log = el("gitLogRows");
      const button = log?.querySelector('[data-action="moreLog"]');
      if (!button) return;
      const focus = button === el("list").ownerDocument.activeElement;
      button.outerHTML = logRows(r, first);
      if (focus) log.querySelector('[data-action="recentCommit"][data-value="' + first + '"]')?.focus();
    } finally {
      r.paging = false;
      if (more?.isConnected) more.textContent = "继续加载提交";
    }
  }

  function followFile(x) {
    const g = x.git, path = x.file?.path;
    if (!path || !g || g.repos.length < 2 || g.pinned || g.overview || g.history || x.gitWrite) return;
    const hit = matchAncestor(new Set(g.repos.map(r => r.path)), path);
    if (!hit || g.selected.path === hit) return;
    const target = g.selected = g.repos.find(r => r.path === hit);
    loadHistory(x, g, target).catch(() => {});
    if (target.queued) query(x, g, target);
  }

  function select(x, g, r) {
    if (x.git !== g || x.gitWrite) return;
    g.overview = !r;
    if (r) {
      g.pinned = true;
      g.selected = r;
    }
    panel();
    if (!r) return;
    loadHistory(x, g, r).catch(() => {});
    if (!r.loading && !r.done && !r.error && !r.warning) query(x, g, r);
  }

  async function expandFolder(x, g, r, item) {
    if (!item?.name.endsWith("/") || r.loading || !r.done || x.gitWrite) return;
    const folder = item.name.slice(0, -1);
    const original = r.items;
    const result = await request(x, g, "status", r.path, {file: folder, branch: true, reportWarnings: true, interactive: true});
    if (x.git !== g || r.items !== original) return;
    if (result.warning || result.branch !== r.branch) throw Error(result.warning || "分支已变化，请刷新");
    const files = result.items.filter(a => a.state === "??" && a.name.startsWith(item.name));
    if (!files.length) throw Error("没有可展开的新文件，请刷新或打开对应子仓库");
    const items = original.flatMap(a => a === item ? files : [a]);
    replaceSnapshot(g, r, { ...result, snapshot: r.snapshot, items });
    update(x, g, r);
  }

  async function write(x, g, r, op, index) {
    if (!r || x.git !== g || g.selected !== r || g.overview || x.gitWrite) return;
    const commit = op === "commitStaged", adding = op === "stageFiles";
    const reason = commit ? blockCommit(x, r) : blockWrite(x, r);
    if (reason) return notify(reason);
    const key = draftKey(r);
    const options = { expected: r.snapshot, interactive: true };
    if (commit) {
      options.message = draft(x, r).trim();
    } else {
      const all = index === "all";
      const files = (all ? r.items : [r.items[+index]]).filter(a => a && (adding ? isWork(a) : isStaged(a)));
      if (!files.length || files.some(a => a.name.endsWith("/"))) return;
      if (adding) {
        const dirty = new Set(x.tabs.filter(f => f.dirty || f.busy).map(f => f.path));
        if (files.some(a => dirty.has((r.path === "." ? "" : r.path + "/") + a.name)))
          return notify("请先保存文件，再暂存改动");
      }
      options.names = files.map(a => a.name);
    }
    const name = repoTitle(x, r);
    r.writeError = "";
    const one = options.names?.length === 1 ? options.names[0] : null;
    const target = one || (options.names || []).length + " 项";
    const label = commit ? "正在提交…" : (adding ? "正在暂存 · " : "正在取消暂存 · ") + target;
    x.gitWrite = { op, path: r.path, label };
    g.reads.invalidate(r.path);
    let check;
    update(x, g, r);
    try {
      const result = await request(x, g, op, r.path, options);
      if (commit) {
        if (!result?.tip) throw Error("提交结果未确认，请核对最新提交");
        check = { label: "已提交 " + result.tip.slice(0, 8) + " · 正在核对工作区" };
        x.gitDrafts.delete(key);
        if (visible(x)) notify(name + " · 已提交 " + result.tip.slice(0, 8), true);
        x.historyCollapsed = false;
        if (visible(x) && r === g.selected && el("gitRecentDetails")) {
          el("gitRecentDetails").open = true;
          const logEl = el("gitLogRows");
          if (logEl) logEl.scrollTop = 0;
        }
        if (x.git === g && !g.stopped) loadHistory(x, g, r, {refresh: true}).catch(() => {});
      } else {
        r.folded.delete(adding ? "stage" : "work");
        check = {
          label: (adding ? "已暂存 · " : "已取消暂存 · ") + target + " · 正在核对",
          name: one && !r.items.some(a => a.old) ? one : null,
        };
      }
    } catch (e) {
      const message = errorText(e);
      if (/未确认|超时|连接中断|未能核实|没有返回有效结果/.test(message)) {
        x.unconfirmedGit ??= new Map();
        x.unconfirmedGit.set(r.path, { message: "写入结果未确认，请核对最新提交与暂存区。不会自动重试。" });
      } else r.writeError = message;
      if (visible(x)) notify(name + " · " + message, true);
    } finally {
      x.gitWrite = null;
      g.reads.invalidate(r.path);
      if (x.git === g && g.stopped) {
        x.git = null;
        if (visible(x) || (x.host && isCurrent(x))) scan(x);
      } else if (x.git === g) {
        if (g.refreshAfterWrite) return scan(x);
        await query(x, g, r, true, check);
        if (adding && visible(x) && x.git === g && g.selected === r && r.staged && !draft(x, r) &&
            (el("list").ownerDocument.activeElement === el("list").ownerDocument.body || el("list").ownerDocument.activeElement?.classList.contains("gitBranch")))
          el("gitMessage")?.focus();
      }
    }
  }

  async function checkWrite(x, g, r) {
    const issue = uncertain(x, r);
    if (!issue || r.loading || x.gitWrite) return;
    if (issue.checked) {
      x.unconfirmedGit.delete(r.path);
    } else {
      await Promise.all([query(x, g, r), loadHistory(x, g, r, {refresh: true})]);
      if (x.git !== g || !r.done) return;
      issue.checked = true;
      const head = r.historyCache?.rows[0];
      issue.message = (head ? "最新提交 " + head[0].slice(0, 8) + " · " + head[3] : "尚无提交") +
        "。请对照历史和暂存区，确认上次操作的结果。";
    }
    update(x, g, r);
  }

  function view(x) {
    const g = x.git;
    activeHost = g ? { x, g } : null;
    if (!g) return cap("点击刷新以扫描仓库");
    if (g.history) {
      const h = g.history;
      const title = h.repo === "." ? project(x) : h.repo;
      return '<div class="line">' +
        btn("changes", "返回改动", "ArrowLeft", "grow") +
        btn("refreshHistory", "刷新", "RefreshCw", "", "重新读取提交历史 · " + title) +
        '</div>' +
        cap(title + " · 最近提交（已加载 " + h.rows.length + " 条）") +
        (!h.rows.length ? cap("尚无提交") : "") +
        h.rows.map((a, i) => recentItem(a, i, "commit")).join("") +
        (h.hasMore ? btn("moreHistory", "继续加载提交", "ChevronDown", "row") : "");
    }
    if (g.selected && !g.overview) return selectedView(x, g);
    const { nav, rows } = overviewPage(g);
    return (g.overview ? btn("chooseRepo", "返回当前仓库", "ArrowLeft", "row", "返回当前仓库", g.selected.index) : "") +
      '<div id="gitInfo">' + summary(g) + '</div>' + searchBox(g) +
      '<div id="gitActions">' + actions(g) + '</div><div id="gitPages">' + nav + '</div><div id="gitRepos">' +
      rows.map(r => section(x, g, r)).join("") + '</div>';
  }

  function updateActions(x, g) {
    if (x.git !== g || !visible(x) || g.history) return;
    const controls = el("gitActions");
    if (!controls) return;
    const next = actions(g);
    if (controls.dataset.content === next) return;
    const focus = controls.contains(el("list").ownerDocument.activeElement) && el("list").ownerDocument.activeElement.dataset.action;
    controls.innerHTML = next;
    controls.dataset.content = next;
    if (focus) controls.querySelector('[data-action="' + focus + '"]')?.focus({ preventScroll: true });
  }

  function updateSummary(g) {
    const info = el("gitInfo"), next = summary(g);
    if (info && info.dataset.summary !== next) {
      info.innerHTML = next;
      info.dataset.summary = next;
    }
  }

  // Only touch the repository whose result arrived. An unrelated update
  // must not replace a button while it has focus or the pointer is down.
  function update(x, g, r = null, controls = false) {
    if (x.git !== g) return;
    g.status = status(g);
    if (!g.busy && !r?.loading && !g.repos.some(item => item.loading)) g.updated = clock();
    updateFooter(x, g.status, r);
    if (!visible(x) || g.history || !el("gitInfo")) return;
    activeHost = { x, g };
    updateSummary(g);
    if (g.selected && !g.overview) {
      if (g.selected === r) updateSelected(x, g, r);
      return;
    }
    if (controls || g.filtered || g.stagedOnly || g.searchTerm) updateActions(x, g);
    if (!r) return;
    const focused = el("list").ownerDocument.activeElement;
    const wasInGit = !!(focused && el("list").contains(focused));
    if (g.filtered || g.stagedOnly || g.searchTerm) syncPage(x, g);
    if (wasInGit && !focused?.isConnected) {
      (el("gitActions")?.querySelector('[data-action="gitStaged"], [data-action="gitFilter"]') || el("gitRepoFilter"))?.focus();
    }
    const row = el("repo-" + r.index);
    if (!row) return;
    const stateEl = row.querySelector(".gitState");
    stateEl.textContent = label(r, g);
    stateEl.classList.toggle("isStaged", !!r.staged);
    updateBranch(row, r);
    const changes = row.querySelector(".gitChanges");
    const action = focused?.dataset?.action;
    const name = focused?.title;
    const restore = changes.contains(focused);
    changes.innerHTML = details(r, g);
    if (restore && !row.hidden) {
      const target = [...changes.querySelectorAll("button")].find(
        b => b.dataset.action === action && b.title === name,
      );
      (target || row.querySelector("button"))?.focus({ preventScroll: true });
    }
  }

  function replaceSnapshot(g, r, result) {
    const items = Array.isArray(result) ? result : result?.items;
    if (!Array.isArray(items)) throw Error("仓库状态格式错误");
    let nextStaged = 0, nextPartialStaged = 0, nextConflicts = 0;
    for (const item of items) {
      if (typeof item?.state !== "string" || item.state.length !== 2 || typeof item.name !== "string")
        throw Error("仓库状态条目无效");
      if (conflicts.has(item.state)) nextConflicts++;
      else if (isStaged(item)) {
        nextStaged++;
        if (item.state[1] !== " " && item.state[1] !== "?") nextPartialStaged++;
      }
    }
    r.branch = result.branch || (result.warning ? "" : r.branch);
    r.snapshot = result.snapshot;
    // Keep the warning attached to its snapshot until a new one arrives.
    g.warned += Number(!!result.warning) - Number(!!r.warning);
    r.warning = result.warning;
    g.count += items.length - (r.items?.length || 0);
    g.staged += nextStaged - (r.staged || 0);
    g.stagedRepos += Number(nextStaged > 0) - Number((r.staged || 0) > 0);
    g.conflicts += nextConflicts - r.conflicts;
    r.conflicts = nextConflicts;
    r.staged = nextStaged;
    r.partialStaged = nextPartialStaged;
    r.items = items;
    r.statusVersion = Symbol();
    r.checkedAt = Date.now();
    r.ordered = null;
  }

  async function query(x, g, r, manual = true, check = null) {
    if (!r || r.loading || x.git !== g || (r.done && !manual)) return;
    r.checkingFile = check;
    r.loading = true;
    r.rescan = false;
    r.queued = false;
    r.retrying = !!(r.error || r.warning);
    if (r.error) g.failed--;
    if (r.done) {
      r.done = false;
      g.done--;
    }
    r.error = "";
    update(x, g, r);
    try {
      if (check?.name) {
        const quick = previewPath(x, g, r, check);
        // A nested path can be a new checkout. Verify ownership before
        // accepting a parent repository's complete status in that case.
        if (check.name.includes("/") && !g.hints.has(check.projectPath)) await quick;
        if (x.git !== g || g.stopped || r.rescan) return;
      }
      if (r.trackedFirst && !r.items) {
        const tracked = await request(x, g, "status", r.path, {
          trackedOnly: true, reportWarnings: true, branch: true, interactive: manual,
        });
        if (x.git !== g) return;
        replaceSnapshot(g, r, tracked);
        r.partial = true;
        update(x, g, r, true);
        if (!manual && g.stopped) return;
      }
      // A complete status is a fresh snapshot. A tracked file can disappear
      // between the two calls; a failed second call keeps the partial list.
      const result = await request(x, g, "status", r.path, {
        trackedOnly: false, reportWarnings: true, branch: true, writeSnapshot: true, interactive: manual,
      });
      if (x.git !== g || r.rescan) return;
      replaceSnapshot(g, r, result);
      r.partial = false;
      if (r.snapshot && r.historyCache && (r.historyCache.rows[0]?.[0] || "") !== r.snapshot.tip)
        loadHistory(x, g, r, { refresh: true }).catch(() => {});
      if (!r.warning) {
        r.done = true;
        g.done++;
      }
    } catch (e) {
      if (x.git !== g) return;
      const phase = r.partial ? "检查未跟踪文件" : r.trackedFirst && !r.items ? "检查已跟踪文件" : "检查工作区";
      const msg = errorText(e);
      r.error = msg.startsWith("检查") ? msg : phase + "失败 · " + msg;
      g.failed++;
    } finally {
      r.loading = r.retrying = false;
      r.checkingFile = null;
      if (r.rescan && x.git === g && !g.stopped)
        return query(x, g, r, true, r.rescan);
      update(x, g, r, true);
    }
  }

  async function queryBatch(x, g, batch) {
    const active = batch.filter(r => r.queued && !r.loading && !r.done && x.git === g);
    if (!active.length) return;
    for (const r of active) {
      r.loading = true;
      r.queued = false;
      if (r.error) g.failed--;
      r.error = "";
      update(x, g, r);
    }
    let byPath, failure;
    try {
      const results = await request(x, g, "status", "", {
        paths: active.map(r => r.path), trackedOnly: false, reportWarnings: true, branch: true, writeSnapshot: true,
      });
      if (!Array.isArray(results)) throw Error("批量仓库状态格式错误");
      byPath = new Map(results.filter(entry => entry?.path).map(entry => [entry.path, entry]));
    } catch (e) {
      failure = errorText(e);
    }
    if (x.git !== g) return;
    // Each member owns exactly one outcome. Invalid rows must not roll
    // already successful repositories into the failure count as well.
    for (const r of active) {
      r.loading = false;
      try {
        const entry = byPath?.get(r.path);
        if (!entry || entry.error) throw Error(failure || entry?.error || "批量状态未返回结果");
        replaceSnapshot(g, r, entry.data);
        if (!r.warning) {
          r.done = true;
          g.done++;
        }
      } catch (e) {
        r.error = errorText(e);
        g.failed++;
      }
      update(x, g, r);
    }
    updateActions(x, g);
  }

  function renderRepoRecent(x, g, r) {
    if (x.git !== g || !visible(x) || g.history) return;
    const row = el("repo-" + r.index);
    if (!row) return;
    const box = row.querySelector(".repoRecent");
    if (box) {
      box.hidden = !r.recentOpen;
      box.innerHTML = repoRecentView(r);
    }
    const toggle = row.querySelector('[data-action="toggleRepoRecent"]');
    if (toggle) {
      toggle.classList.toggle("on", !!r.recentOpen);
      toggle.setAttribute("aria-expanded", String(!!r.recentOpen));
      const span = toggle.querySelector("span");
      if (span) span.textContent = r.recentOpen ? "收起近期" : "近期 3 条";
      else toggle.textContent = r.recentOpen ? "收起近期" : "近期 3 条";
    }
  }

  function loadHistory(x, g, r, { refresh = false, skip = 0, tip = undefined, prefetch = false } = {}) {
    if (!skip) {
      if (refresh) {
        r.historyCache = null;
        r.historyRequest = null;
      } else {
        if (r.historyCache) return Promise.resolve(r.historyCache);
        if (r.historyRequest) return r.historyRequest;
      }
    }
    // The extra row indicates another page. Keep paging from the first commit even if HEAD moves.
    const req = request(x, g, "history", r.path, {
      refs: true, limit: historyLimit + 1, ...(skip ? { skip, tip } : {}),
      ...(prefetch ? { prefetch: true } : { interactive: true }),
    }).then(raw => ({ rows: commitRows(raw.slice(0, historyLimit)), hasMore: raw.length > historyLimit }));
    if (!skip) {
      r.historyRequest = req;
      r.recentError = "";
      req.then(page => {
        if (r.historyRequest === req) {
          r.historyCache = page;
        }
      }, e => {
        if (r.historyRequest !== req) return;
        r.historyRequest = null;
        const msg = errorText(e);
        r.recentError = msg;
      }).then(() => {
        if (x.git !== g || !visible(x) || g.history) return;
        if (r === g.selected && !g.overview) renderLog(x, r);
        else if (r.recentOpen) renderRepoRecent(x, g, r);
      });
    }
    return req;
  }

  function toggleRepoRecent(x, g, r) {
    if (!r || x.git !== g) return;
    r.recentOpen = !r.recentOpen;
    renderRepoRecent(x, g, r);
    if (r.recentOpen && !r.historyCache) {
      loadHistory(x, g, r, { refresh: !!r.recentError }).catch(() => {});
    }
  }

  function applySearch(x, g, value) {
    g.searchTerm = value.trim().toLowerCase();
    if (g.searchTerm && g.pendingQueue?.length) {
      // Promote matching unqueried repositories to the front of the live scan queue.
      const hit = [], rest = [];
      for (const r of g.pendingQueue) (matchesSearch(g, r) ? hit : rest).push(r);
      g.pendingQueue = [...hit, ...rest];
    }
    if (x.git === g && visible(x) && !g.history) {
      syncPage(x, g, true);
      updateActions(x, g);
    }
  }

  async function scan(x) {
    if (x.gitWrite) {
      x.git.refreshAfterWrite = true;
      return;
    }
    const hints = [...new Set([x.file?.path, x.resumePath, ...x.tabs.map(f => f.path)].filter(Boolean))];
    const pinned = !!x.git?.pinned;
    const preferred = pinned ? x.git.selected?.path : null;
    if (x.git) stop(x, x.git);
    x.gitDrafts ??= new Map();
    const expanded = [...x.expanded].filter(Boolean);
    const g = x.git = {
      reads: scanReads(),
      start: Date.now(), status: "发现仓库…", repos: [], busy: true, pinned,
      count: 0, staged: 0, stagedRepos: 0, conflicts: 0, done: 0, failed: 0, warned: 0,
      hints: new Set(hints.slice(0, 32)),
      searchTerm: "",
    };
    if (visible(x)) panel();
    updateFooter(x, g.status);
    const tick = setInterval(() => {
      if (x.git !== g || !g.busy) clearInterval(tick);
      else if (visible(x) && !g.history) updateSummary(g);
    }, 1000);
    try {
      const data = await request(x, g, "repos", "", {
        hints, includeHead: true, ...(!visible(x) ? { prefetch: true } : {}),
      });
      if (x.git !== g || g.stopped) return;
      g.discovered = true;
      g.batch = !!data.batch;
      g.scope = data.scope;
      g.partial = data.partial;
      g.parentRoot = data.parentRoot;
      g.warnings = data.warnings;
      g.repos = orderRepos(data, x.file?.path ? [x.file.path, ...hints] : hints, expanded);
      g.selected = g.repos.find(r => r.path === preferred) || g.repos[0];
      if (data.head?.branch) {
        const r = g.repos.find(r => r.path === data.head.path);
        if (r) r.branch = data.head.branch;
      }
      g.status = status(g);
      if (visible(x)) panel();
      if (g.selected) {
        const history = loadHistory(x, g, g.selected, { prefetch: !visible(x) });
        // Discovery left an SSH connection warm. Give a short log read time
        // to release it, then let status proceed even if history is stalled.
        if (x.host && g.selected.trackedFirst) {
          await new Promise(resolve => {
            const timer = setTimeout(resolve, 800);
            const finish = () => { clearTimeout(timer); resolve(); };
            g.cancelWait = finish;
            history.then(finish, finish);
          });
          g.cancelWait = null;
        } else history.catch(() => {});
      }
      if (g.stopped || x.git !== g) return;
      const useBatch = g.batch && g.repos.length >= batchThreshold;
      g.pendingQueue = g.repos.slice();
      for (const r of g.pendingQueue) r.queued = true;

      async function worker() {
        while (x.git === g && !g.stopped && g.pendingQueue.length) {
          if (useBatch && !g.pendingQueue[0].priority) {
            // A slow peer must never hold back an open file's repository.
            const batch = [];
            while (batch.length < batchSize && g.pendingQueue.length && !g.pendingQueue[0].priority)
              batch.push(g.pendingQueue.shift());
            await queryBatch(x, g, batch);
          } else {
            const next = g.pendingQueue.shift();
            if (next.queued) await query(x, g, next, false);
          }
        }
      }
      // One foreground SSH scan should leave one of the three host workers
      // available to a user opening a diff or a commit during the scan.
      await Promise.all(Array.from({ length: useBatch || x.host ? 2 : 3 }, worker));
    } catch (e) {
      if (!g.stopped) g.error = errorText(e);
    } finally {
      clearInterval(tick);
      g.busy = false;
      update(x, g, null, true);
    }
  }

  // A path result is provisional. It can neither authorize writes nor
  // replace a newer save or a completed full status.
  async function previewPath(x, g, r, check) {
    const { name } = check;
    try {
      const result = await request(x, g, "status", r.path, {
        file: name, verifyOwner: true, branch: true, reportWarnings: true, interactive: true,
      });
      if (x.git !== g || g.stopped || r.checkingFile !== check || r.rescan) return;
      if (result.rediscover) return scan(x);
      if (!result.warning && result.branch === r.branch && result.items.every(a => a.name === name && !a.old)) {
        const items = r.items.filter(item => item.name !== name);
        items.push(...result.items);
        replaceSnapshot(g, r, { ...result, items });
        update(x, g, r);
      }
    } catch {
      // The full status remains authoritative.
    }
  }

  function refreshFile(x, filePath) {
    const g = x.git;
    if (!g?.discovered || !filePath || g.stopped || g.error || g.partial || g.warned || g.failed)
      return false;
    const dirs = new Set(g.repos.map(r => r.path));
    const hit = matchAncestor(dirs, filePath, false);
    const r = hit && g.repos.find(r => r.path === hit);
    if (!r || r.error || r.warning) return false;
    const name = hit === "." ? filePath : filePath.slice(hit.length + 1);
    g.reads.invalidate(r.path, name);
    const canPreview = (x.host || g.repos.length === 1) && r.items && !r.items.some(a =>
      a.old || a.name.endsWith("/") && name.startsWith(a.name));
    if (!canPreview && name.includes("/") && !g.hints.has(filePath)) return false;
    if (g.repos.length > 1 && (g.busy || g.done !== g.repos.length) && !r.checkingFile) return false;
    if (x.gitWrite && x.gitWrite.path !== hit) return false;
    const check = { label: "已保存 · " + name + " · 正在核对", name: canPreview ? name : null, projectPath: filePath };
    if (r.loading || x.gitWrite) {
      r.rescan = check;
      if (r.loading) {
        r.checkingFile = check;
        update(x, g, r);
      }
      return true;
    }
    if (!r.done) return false;
    query(x, g, r, true, check);
    return true;
  }

  function stop(x, g) {
    g.reads.close();
    if (activeHost?.g === g) activeHost = null;
    g.stopped = true;
    g.busy = false;
    g.cancelWait?.();
  }
  function filter(x, g) {
    if (x.git !== g || !visible(x) || g.history) return;
    g.filtered = !g.filtered;
    if (g.filtered) g.stagedOnly = false;
    syncPage(x, g, true);
    updateActions(x, g);
    el("gitActions")?.querySelector('[data-action="gitFilter"]')?.focus({ preventScroll: true });
  }
  function filterStaged(x, g) {
    if (x.git !== g || !visible(x) || g.history) return;
    g.stagedOnly = !g.stagedOnly;
    if (g.stagedOnly) g.filtered = false;
    syncPage(x, g, true);
    updateActions(x, g);
    (el("gitActions")?.querySelector('[data-action="gitStaged"]') ||
      el("gitActions")?.querySelector('[data-action="gitFilter"]'))?.focus({ preventScroll: true });
  }
  function more(x, g, r, layer) {
    if (!r || x.git !== g) return;
    if (!g.overview) {
      const start = r.limit;
      r.limit += pageSize;
      updateSelected(x, g, r);
      el("repo-" + r.index)?.querySelectorAll('[data-layer="' + layer + '"] .gitPath')[start]?.focus();
      return;
    }
    const button = el("repo-" + r.index)?.querySelector('[data-action="gitMore"]');
    if (!button || x.git !== g) return;
    const entries = orderedEntries(r);
    const start = r.limit, focused = button === el("list").ownerDocument.activeElement;
    const prevTier = start > 0 ? entries[start - 1].tier : -1;
    r.limit += pageSize;
    const slice = entries.slice(start, r.limit);
    button.insertAdjacentHTML("beforebegin", renderEntries(r, slice, prevTier));
    if (focused && slice.length) {
      const first = el("repo-" + r.index).querySelector('[data-action="changed"][data-value="' + r.index + ',' + slice[0].j + '"]');
      first?.focus({ preventScroll: true });
      first?.scrollIntoView({ block: "nearest" });
    }
    if (r.limit >= entries.length) button.remove();
  }
  return {
    listen, view, scan, query, stop, filter, filterStaged, more, followFile, syncPreview, turnPage, editState, checkActive,
    loadHistory, refreshFile, toggleRepoRecent, select, write, toggleGroup, appendLog, expandFolder, checkWrite,
  };
}
