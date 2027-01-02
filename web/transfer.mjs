import "./transfer.css";
import { fileIcon } from "./file-icons.mjs";

const localKey = "transfer.local";
const resumeKey = () => {
  const key = "transfer.resume.v1";
  const saved = localStorage.getItem(key);
  if (saved) return saved;
  const value = crypto.randomUUID();
  localStorage.setItem(key, value);
  return value;
};
const labels = {waiting:"等待中", starting:"连接中", running:"传输中", paused:"已暂停", canceling:"正在取消",
  canceled:"已取消", failed:"失败", complete:"已完成"};
const pending = j => ["waiting","starting","running","paused","canceling"].includes(j.state);
const count = jobs => jobs.filter(pending).length;
const direction = upload => upload ? "上传" : "下载";
const icon = upload => upload ? "Upload" : "Download";
const message = e => String(e?.message || e);
const lastFolder = () => localStorage.getItem(localKey) || "";
const remoteKey = x => "transfer.remote." + JSON.stringify([x.host, x.root]);

export function createTransfers({pane, api, btn, esc, icons, form, dialog, invoke, Channel, fileSize,
  notify, badge, current, projects, join, base, tree, uploaded}) {
  const jobs = [], sides = [];
  let workspace, active, highlighted;
  const find = s => pane.querySelector(s);
  const button = (action, v, title, symbol, text = "", cls = "") =>
    btn("transfer" + action, text, symbol, cls, title, v);
  const browse = () => api({}, "browse");
  pane.innerHTML = '<div class="txPanes"></div><div class="txQueue"><div class="line txTitle">' +
    icons.ArrowLeftRight + '传输队列<small role="status"></small><span class="grow"></span>' +
    button("Clear", "", "清除已结束的传输记录", "", "清除记录") +
    '</div><div class="txJobs"></div></div>';
  for (const id of [0,1]) {
    const el = document.createElement("div");
    el.className = "txSide";
    el.dataset.side = id;
    find(".txPanes").append(el);
    const side = {id, el, token:0, selected:new Set(), items:[]};
    sides.push(side);
    el.innerHTML = '<div class="line txTitle">' + icons[id ? "Server" : "Laptop"] +
      '<strong class="ellipsis"></strong><span class="grow"></span>' +
      button("Home", id, id ? "返回工程根目录" : "选择本机目录", id ? "LocateFixed" : "FolderOpen") +
      button("Refresh", id, "刷新", "RefreshCw") +
      '</div><div class="line txPath">' + button("Up", id, "上一级", "ArrowUp") +
      '<input spellcheck="false" aria-label="' + (id ? "远程" : "本机") + '路径" placeholder="输入路径后按 Enter"></div>' +
      '<div class="txEntries"></div><div class="line txFoot"><small class="grow ellipsis"></small>' +
      button("Selected", id, id ? "下载到左侧目录" : "上传到右侧目录", icon(!id), direction(!id), "primary") + '</div>';
    side.input = el.querySelector("input");
    side.box = el.querySelector(".txEntries");
    side.input.oninput = footers;
    side.input.onkeydown = e => {
      if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) load(side, side.input.value);
      if (e.key === "Escape") { side.input.value = side.path || ""; footers(); }
    };
    side.box.onchange = e => select(side, Number(e.target.value), e.target.checked);
    side.box.addEventListener("pointerdown", e => startDrag(e, side));
    side.box.onclick = e => {
      const row = e.target?.closest?.("button[data-index]");
      if (!row) return;
      const i = +row.dataset.index;
      const entry = side.items[i];
      if (!entry) return;
      const [name, folder] = entry;
      if (folder) load(side, join(side.path, name));
      else select(side, i, !side.selected.has(i));
    };
  }

  function select(side, i, value) {
    const row = side.box.children[i];
    if (!row) return;
    if (value) side.selected.add(i);
    else side.selected.delete(i);
    row.classList.toggle("chosen", value);
    row.querySelector("input").checked = value;
    footers();
  }
  function footers() {
    for (const s of sides) {
      const n = s.selected.size;
      s.el.querySelector(".txFoot small").textContent = n ? "已选 " + n + " / " + s.items.length + " 项" :
        (s.path ? s.items.length + " 项" : "");
      s.el.querySelector(".primary").disabled = !n || !sides.every(d => d.path && !d.loading && d.input.value === d.path);
      s.el.querySelector("[data-action=transferUp]").disabled = !s.parent || s.path === s.parent || !!s.loading;
    }
  }
  function entries(s, start = 0) {
    const more = start + 300;
    s.box.querySelector("[data-action=transferMore]")?.remove();
    s.box.insertAdjacentHTML("beforeend", s.items.slice(start, more).map(([name, folder, size], offset) => {
      const i = start + offset;
      return '<div class="txEntry"><input type="checkbox" value="' + i + '" aria-label="选择 ' + esc(name) +
        '"><button type="button" data-index="' + i + '" title="' + esc(name) + '">' +
        fileIcon(name,folder) + '<span class="ellipsis grow">' + esc(name) + '</span>' +
        (folder ? icons.ChevronRight : "<small>" + fileSize(size) + "</small>") + '</button></div>';
    }).join("") + (more < s.items.length ? button("More", s.id, "继续加载", "ChevronDown", "继续加载") : ""));
  }
  async function load(s, path) {
    const token = ++s.token;
    s.selected.clear();
    s.items = [];
    s.path = s.parent = "";
    s.input.value = path;
    s.box.scrollTop = 0;
    s.loading = true;
    footers();
    if (s.id && !workspace?.host) {
      s.input.disabled = true;
      s.box.innerHTML = '<div class="txEmpty">选择远程工程后即可传输' +
        btn("projects", "选择工程", "FolderOpen") + '</div>';
      s.loading = false;
      footers();
      return;
    }
    s.input.disabled = false;
    s.box.innerHTML = '<div class="txEmpty">正在读取…</div>';
    try {
      const data = await api(s.id ? workspace : {}, "transferList", path);
      if (token !== s.token) return;
      if (!data || typeof data.path !== "string" || !Array.isArray(data.items)) {
        throw new Error("目录响应无效");
      }
      s.path = s.input.value = data.path;
      s.parent = data.parent;
      s.items = data.items;
      s.box.innerHTML = s.items.length ? "" : '<div class="txEmpty">空目录</div>';
      entries(s);
      localStorage.setItem(s.id ? remoteKey(workspace) : localKey, s.path);
    } catch (e) {
      if (token !== s.token) return;
      s.box.innerHTML = '<div class="txEmpty">' + esc(message(e)) + button("Home", s.id, "重新选择目录",
        "FolderOpen", s.id ? "返回工程" : "选择目录") + '</div>';
    } finally {
      if (token === s.token) { s.loading = false; footers(); }
    }
  }
  function bind(x) {
    if (workspace === x && sides[0].token) return;
    workspace = x;
    const [local, remote] = sides;
    local.el.querySelector("strong").textContent = "本机";
    remote.el.querySelector("strong").textContent = x?.host || "远程";
    if (!local.token) load(local, lastFolder() || "~");
    load(remote, x?.host ? localStorage.getItem(remoteKey(x)) || x.root : "");
  }

  function menu(path, folder = false) {
    if (!current()?.host) return "";
    const last = lastFolder();
    return (last ? button("Quick", path, "下载到 " + last, "Download", "下载到 " + base(last), "row txQuick") : "") +
      button("Save", path, "选择本机保存目录", "Download", "下载到…", "row") +
      (folder ? button("Pick", path, "上传到此目录", "Upload", "上传到此目录…", "row") : "");
  }

  function outside(e, doc) {
    const win = doc.defaultView;
    return e.clientX < 0 || e.clientY < 0 || e.clientX >= win.innerWidth || e.clientY >= win.innerHeight;
  }
  async function dragOut(x, sources, selection) {
    const dest = await api({}, "transferDrop");
    if (dest && x === current() && !dialog.open) confirm(x.host, sources, dest, false, null, selection);
  }
  function treeDrop(event, doc, x, path) {
    if (x?.host && outside(event, doc)) dragOut(x, [join(x.root, path)]).catch(notify);
  }
  function startDrag(e, side) {
    const row = e.target?.closest?.("button[data-index]");
    if (!row || !e.isPrimary || e.button !== 0 || e.pointerType === "touch" || !workspace?.host) return;
    const box = side.box, doc = box.ownerDocument, other = sides[1-side.id], x = workspace;
    const i = +row.dataset.index, selected = side.selected.has(i);
    const sources = (selected ? [...side.selected] : [i]).map(k => join(side.path, side.items[k][0]));
    const events = new AbortController(), opts = {capture:true, signal:events.signal};
    let dragging = false, target;
    function end() {
      events.abort();
      target?.classList.remove("txTarget");
      box.classList.remove("txDragging");
      if (box.hasPointerCapture(e.pointerId)) box.releasePointerCapture(e.pointerId);
    }
    function destination(event) {
      const hit = doc.elementFromPoint(event.clientX, event.clientY);
      if (!other.el.contains(hit) || !other.path || other.input.value !== other.path) return;
      const entry = hit.closest(".txEntry")?.querySelector("button");
      const item = entry && other.items[entry.dataset.index];
      return item?.[1] ? [entry, join(other.path, item[0])] : [other.el, other.path];
    }
    doc.defaultView.addEventListener("blur", end, {signal:events.signal});
    doc.addEventListener("keydown", end, opts);
    doc.addEventListener("pointercancel", end, opts);
    box.addEventListener("lostpointercapture", end, opts);
    doc.addEventListener("pointermove", event => {
      if (event.pointerId !== e.pointerId) return;
      if (!row.isConnected || current() !== x || !(event.buttons & 1)) return end();
      if (!dragging) {
        if (Math.hypot(event.clientX-e.clientX, event.clientY-e.clientY) <= 5) return;
        dragging = true;
        box.setPointerCapture(e.pointerId);
        box.classList.add("txDragging");
      }
      target?.classList.remove("txTarget");
      target = destination(event)?.[0];
      target?.classList.add("txTarget");
    }, opts);
    doc.addEventListener("pointerup", event => {
      if (event.pointerId !== e.pointerId) return;
      end();
      if (!dragging || !row.isConnected || current() !== x || dialog.open) return;
      const selection = selected ? side : null;
      const dest = destination(event)?.[1];
      if (dest) confirm(x.host, sources, dest, !side.id, null, selection);
      else if (side.id && outside(event, doc)) dragOut(x, sources, selection).catch(notify);
    }, opts);
  }

  function confirm(host, sources, dest, upload, build, selection) {
    if (!host || !sources.length || !dest) return;
    const verb = direction(upload);
    const files = sources.map(f => '<div>' + esc(f) + '</div>').join("");
    form(verb + " " + sources.length + " 项",
      '<div class="caption">来源 · ' + esc(upload ? "本机" : host) + '</div><div class="txConfirm">' + files +
      '</div><div class="caption">目标 · ' + esc(upload ? host : "本机") + '</div><div class="txConfirm">' + esc(dest) +
      '</div><label class="line txPolicy">同名文件<select name="policy">' +
      '<option value="skip">跳过，保留原文件</option><option value="rename">自动重命名</option>' +
      '<option value="overwrite">覆盖原文件</option></select></label>' +
      '<small>同名目录默认合并，跳过链接和特殊文件。中断后可在相同目录续传。</small>', "开始" + verb, ({policy}) => {
        if (!upload) localStorage.setItem(localKey, dest);
        if (selection) {
          selection.selected.clear();
          for (const row of selection.box.querySelectorAll(".chosen")) {
            row.classList.remove("chosen");
            row.querySelector("input").checked = false;
          }
          footers();
        }
        for (const source of sources) jobs.push({
          id:crypto.randomUUID(), host, source, dest, upload, policy, build, state:"waiting"
        });
        pump();
        if (pane.hidden) notify("已加入传输队列 · " + sources.length + " 项", true);
      });
  }
  async function download(x, path, build) {
    const dest = await browse();
    if (dest) confirm(x.host, [path], dest, false, build);
  }
  function pick(x, path) {
    const dest = path ? join(x.root, path) : x.root;
    form("上传到远程目录", '<div class="txConfirm">' + esc(x.host + " · " + dest) + '</div>' +
      button("Files", path, "选择文件", "FileCode2", "选择文件…", "row") +
      button("Folder", path, "选择文件夹", "FolderOpen", "选择文件夹…", "row"));
  }
  function drop(x, y, paths) {
    highlighted?.classList.remove("txTarget");
    highlighted = null;
    const w = current();
    if (!w?.host || dialog.open || x == null) return;
    const hit = document.elementFromPoint(x / devicePixelRatio, y / devicePixelRatio);
    const list = tree(), remote = sides[1];
    let dest, target;
    if (list && list.contains(hit)) {
      const row = hit.closest(".folderRow")?.querySelector("[data-action=dir],[data-action=file]");
      const rel = row?.dataset.action === "file" ? row.dataset.value.split("/").slice(0,-1).join("/") : row?.dataset.value;
      dest = rel ? join(w.root, rel) : w.root;
      target = row || list;
    } else if (remote.el.contains(hit) && workspace === w && remote.path) {
      const row = hit.closest(".txEntry")?.querySelector("button");
      const entry = row && remote.items[row.dataset.index];
      dest = entry?.[1] ? join(remote.path, entry[0]) : remote.path;
      target = entry?.[1] ? row : remote.el;
    } else return;
    if (paths) confirm(w.host, paths, dest, true);
    else { highlighted = target; target.classList.add("txTarget"); }
  }
  window.workbenchDrop = drop;

  function render() {
    const n = count(jobs);
    const failures = jobs.filter(j => j.state === "failed").length;
    badge("transfer", n || (failures ? "!" : ""), !n && failures > 0);
    find(".txQueue small").textContent = (n ? n + " 项待完成" : "") + (failures ? "　" + failures + " 项失败" : "");
    find(".txQueue [data-action=transferClear]").hidden = !jobs.some(j => !pending(j));
    const list = find(".txJobs");
    const sorted = [...jobs.filter(pending), ...jobs.filter(j => !pending(j)).reverse()];
    if (!jobs.length) {
      list.innerHTML = '<div class="txEmpty">暂无任务，勾选文件或目录后可批量传输</div>';
      return;
    }
    list.querySelector(".txEmpty")?.remove();
    sorted.forEach((j,i) => {
      let row = j.row;
      if (!row) {
        row = pane.ownerDocument.createElement("div");
        row.dataset.job = j.id;
        row.className = "txJob";
      }
      if (row !== list.children[i]) list.insertBefore(row, list.children[i] || null);
      if (row.dataset.state === j.state) return;
      row.dataset.state = j.state;
      const info = j.error || j.result?.path || j.dest;
      const details = j.host + " · " + j.source + " → " + info;
      const control = (a, title, symbol) => button(a, j.id, title, symbol);
      row.innerHTML = icons[icon(j.upload)] + '<div class="grow" title="' + esc(details) +
        '"><div class="ellipsis">' + esc(base(j.source)) + '</div><small class="ellipsis' +
        (j.error ? " bad" : "") + '">' + esc(j.error || j.host + " · " + info) + '</small></div>' +
        '<div class="txStat"><span></span><progress max="100"></progress></div>' +
        (j.state === "running" ? control("Pause","暂停","Pause") : j.state === "paused" ? control("Resume","继续","Play") : "") +
        (["waiting","running","paused"].includes(j.state) ? control("Cancel","取消传输","X") : "") +
        (["failed","canceled"].includes(j.state) ? control("Retry","重试并续传","RotateCcw") : "") +
        (j.state === "complete" && j.result?.sha256 ? control("CopyHash","复制已验证 SHA-256\n" + j.result.sha256,"Copy") : "");
      j.row = row;
      stats(j);
    });
  }
  function stats(j) {
    const bar = j.row.querySelector("progress"), span = j.row.querySelector(".txStat span");
    const result = j.result;
    let text = labels[j.state];
    if (result) {
      const check = result.sha256
        ? " · SHA-256 " + result.sha256.slice(0, 12) + " ✓"
        : result.verified
          ? " · 已校验 " + result.verified + " 项 ✓"
          : "";
      text = (result.skipped ? "完成 " + result.copied + " · 跳过 " + result.skipped : "已完成") +
        " · " + fileSize(result.total) + (result.resumed ? " · 续传起点 " + fileSize(result.resumed) : "") + check;
      span.title = result.sha256 ? "端到端 SHA-256 校验一致：" + result.sha256 : text;
    }
    bar.hidden = !["running","paused"].includes(j.state);
    if (!bar.hidden && j.total) {
      bar.value = Math.max(0, Math.min(100, j.done / j.total * 100));
      text = (j.state === "paused" ? "已暂停 · " : j.resumed ? "续传中 · " : "") + fileSize(j.done) + " / " + fileSize(j.total);
      if (j.checking && j.state === "running") text = "正在校验已传内容 · " + fileSize(j.checking);
      else if (j.speed > 0 && j.state === "running")
        text += " · " + fileSize(j.speed) + "/s · 剩余 " + Math.max(0, Math.ceil((j.total-j.done)/j.speed)) + " 秒";
    }
    span.textContent = text;
    if (!result) span.title = text;
  }
  async function pump() {
    render();
    if (active) return;
    const j = jobs.find(j => j.state === "waiting");
    if (!j) return;
    active = j;
    j.state = "starting";
    render();
    const {id,source,dest,host,upload,policy,build} = j;
    const progress = new Channel();
    progress.onmessage = ev => {
      if (j !== active || j.state === "canceling") return;
      if (ev.ready) { j.state = "running"; render(); return; }
      const now = performance.now();
      if (ev.resumed !== j.resumed || ev.checking) { j.sample = null; j.speed = 0; }
      j.resumed = ev.resumed;
      j.checking = ev.checking;
      if (j.sample && now - j.sample.time > 500) {
        j.speed = Math.max(0, Math.round((ev.done - j.sample.done) * 1000 / (now - j.sample.time)));
        j.sample = null;
      }
      j.sample ??= {time:now, done:ev.done};
      j.done = ev.done;
      j.total = ev.total;
      stats(j);
    };
    try {
      if (build) {
        const path = await api({host,root:build.root}, "buildTransferSource", build.path, {spec:build.spec});
        if (path !== source) throw Error("编译输出路径已变化，请刷新目录");
      }
      j.result = await invoke("transfer", {q:{id,source,dest,host,upload,policy,buildSize:build?.size,resumeKey:resumeKey()}, progress});
      j.state = "complete";
    } catch (e) {
      if (j.state === "canceling") j.state = "canceled";
      else { j.state = "failed"; j.error = message(e); }
    } finally {
      active = null;
      const side = sides[upload ? 1 : 0];
      const another = jobs.some(item => item.state === "waiting" && item.upload === upload &&
        item.dest === dest && item.host === host);
      if (!another && side.path === dest && (!upload || workspace?.host === host) && !side.selected.size &&
          side.input.value === side.path) load(side, dest);
      if (upload && !another) uploaded(host,dest);
      if (j.error || !count(jobs)) notify((j.error || (j.result?.skipped ? "已跳过 " + j.result.skipped + " 项" :
        direction(upload) + labels[j.state])) + " · " + base(source), true);
      pump();
    }
  }

  async function action(a, v) {
    const x = current(), s = sides[Number(v)];
    switch (a) {
      case "transferHome":
        if (s.id) return x?.host ? load(s, x.root) : projects();
        { const dir = await browse(); if (dir) load(s, dir); return; }
      case "transferUp": return load(s, s.parent);
      case "transferRefresh": return load(s, s.path || s.input.value);
      case "transferMore": return entries(s, s.box.children.length-1);
      case "transferSelected":
        if (workspace === x && x?.host && s.path)
          confirm(x.host, [...s.selected].map(i => join(s.path, s.items[i][0])), sides[1-s.id].path, !s.id, null, s);
        return;
      case "transferQuick": return x?.host && confirm(x.host, [join(x.root,v)], lastFolder(), false);
      case "transferSave": return x?.host && download(x, join(x.root,v));
      case "transferPick": return x?.host && pick(x,v);
      case "transferFolder":
      case "transferFiles": {
        const paths = a === "transferFolder" ? [await browse()].filter(Boolean) : await api({},"pickUploads");
        if (!paths?.length || current() !== x) return;
        return confirm(x.host, paths, v ? join(x.root,v) : x.root, true);
      }
      case "transferClear":
        for (let i=jobs.length-1;i>=0;i--) if (!pending(jobs[i])) {
          jobs[i].row?.remove();
          jobs.splice(i,1);
        }
        return render();
    }
    const j = jobs.find(job => job.id === v);
    if (!j) return;
    if (a === "transferCopyHash" && j.result?.sha256) {
      try {
        const clip = pane.ownerDocument.defaultView?.navigator.clipboard || navigator.clipboard;
        await clip.writeText(j.result.sha256);
        notify("已复制 SHA-256 · " + j.result.sha256.slice(0, 16) + "…");
      } catch {
        notify("SHA-256 · " + j.result.sha256);
      }
      return;
    }
    if (a === "transferRetry") {
      Object.assign(j,{state:"waiting", error:null, result:null, sample:null, speed:0, total:0, done:0, resumed:0, checking:0});
      return pump();
    }
    if (a === "transferCancel" && j.state === "waiting") { j.state = "canceled"; return render(); }
    if (j !== active) return;
    const control = a.slice("transfer".length).toLowerCase();
    const nextState = {pause:"paused", resume:"running", cancel:"canceling"}[control];
    if (!nextState) return;
    const previous = j.state;
    j.state = nextState;
    j.sample = null;
    j.speed = 0;
    render();
    try { await api({},"transferControl","",{id:j.id,control}); }
    catch (e) {
      if (j === active) { j.state = previous; render(); notify(e); }
    }
  }
  render();
  return {bind, menu, action, download, treeDrop, pending:() => count(jobs)};
}
