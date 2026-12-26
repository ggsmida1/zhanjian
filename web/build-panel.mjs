import "./build-panel.css";

const labels = {
  settings:"Settings", launcher:"Launcher", framework:"Framework", kernel:"Kernel",
  module:"模块", target:"Target", rootfs:"RootFS", uboot:"U-Boot", recovery:"Recovery",
  incremental:"增量编译", update:"增量出包", full:"全量编译", package:"固件打包", unpack:"QFIL 拆包",
};
const firmware = ["incremental","update","full","package","unpack"];
const key = x => "build.v1." + JSON.stringify([x.host,x.root]);
const command = s => ["./build.sh", s.action, s.module, "-j", s.jobs, s.dry && "--dry-run"].filter(Boolean).join(" ");
export const taskLabel = s => (s.dry ? "试运行 · " : "") + (s.module || labels[s.action]) +
  (s.action === "target" ? " (Target)" : "") + " · " + s.branch + " / " + s.variant;

export function createBuildPanel({pane, api, btn, esc, icons, form, download, fileSize, start, stop, active, current, busy}) {
  const box = document.createElement("div");
  box.id = "buildControls";
  pane.querySelector(".logAside").prepend(box);
  let x, configs = [], selected, generation = 0, folderRequest = 0, files = [], location;
  const find = selector => box.querySelector(selector);
  const options = (values, chosen) => [...new Set(values)].map(value =>
    '<option' + (value === chosen ? " selected" : "") + '>' + esc(value) + '</option>').join("");
  const button = (a,t,i="",cls="",v="",title=t) => btn(a,t,i,cls,title,v);
  function header() {
    return '<div class="line logTitle">' + icons.Layers + '编译配置<span class="grow"></span>' +
      button("bspRefresh","","RefreshCw","","","重新读取配置") + '</div>';
  }
  function fallback(message) {
    box.innerHTML = header() + '<div class="buildFallback"><p>' + esc(message) + '</p>' +
      button("build","自定义命令","Terminal") + '</div>';
  }
  function remember() {
    const s = state();
    localStorage.setItem(key(x), JSON.stringify({folder:s.folder, jobs:s.jobs, action:s.action, module:find("#buildModule")?.value || ""}));
  }
  function state() {
    const {folder, sdk, branch, variant} = selected;
    const action = find("[data-action=bspChoose].on")?.dataset.value;
    const module = ["module","target"].includes(action) ? find("#buildModule").value.trim() : "";
    return {folder, sdk, branch, variant, action, module, jobs:Number(find("#buildJobs").value)};
  }
  function update() {
    if (!selected) return;
    const s = state();
    const invalid = !Number.isInteger(s.jobs) || s.jobs < 1 || s.jobs > 99;
    const missing = ["module","target"].includes(s.action) && !/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(s.module);
    const pending = busy(x, s);
    const preview = find(".buildCommand");
    preview.textContent = invalid ? "并行数应为 1 到 99 的整数" : missing ? "请填写单个模块名" : command(s);
    preview.classList.toggle("bad", invalid || missing);
    preview.title = selected.folder + "\n" + preview.textContent;
    for (const b of box.querySelectorAll("[data-action=bspRun]")) {
      b.disabled = invalid || missing || pending;
    }
    find(".buildRun .primary span").textContent = pending ? "任务进行中" : "开始编译";
    const stopBtn = find("[data-action=bspStop]");
    if (stopBtn) {
      const running = typeof pending === "object" && pending;
      stopBtn.hidden = !running;
      stopBtn.disabled = !!running?.stopping;
      stopBtn.querySelector("span").textContent = running?.stopping ? "停止中…" : "停止";
    }
    const idle = pane.querySelector(".logEmpty");
    if (!idle.hidden) {
      idle.innerHTML = icons.Hammer + "<h2>" + esc(selected.branch) + " · " + esc(selected.variant) +
        "</h2><p>" + esc(x.host) + "</p><code>" + esc(selected.folder) + "</code>";
    }
  }
  function choose(action) {
    for (const node of box.querySelectorAll("[data-action=bspChoose]")) {
      const on = node.dataset.value === action;
      node.classList.toggle("on", on);
      node.setAttribute("aria-pressed", String(on));
    }
    update();
  }
  function render(config, saved = {}) {
    selected = config;
    const {platform, branch, variant, actions} = config;
    const dual = actions.includes("target");
    const variants = configs.filter(c => c.platform === platform && c.branch === branch);
    const option = a => button("bspChoose", a === "module" && dual ? "QSSI" : labels[a], "", "", a, "./build.sh " + a);
    const group = names => '<div class="buildOptions">' + names.filter(a => actions.includes(a)).map(option).join("") + '</div>';
    const commonActions = ["settings","launcher","framework","kernel","rootfs","uboot","recovery"].filter(a => actions.includes(a));
    const firmwareActions = firmware.filter(a => actions.includes(a));
    box.innerHTML = header() + '<div class="buildBody">' +
      '<label>平台<select id="buildPlatform">' + options(configs.map(c=>c.platform),platform) + '</select></label>' +
      '<label>工程<select id="buildBranch">' + options(configs.filter(c=>c.platform===platform).map(c=>c.branch),branch) + '</select></label>' +
      '<div class="buildFields"><label>配置<select id="buildVariant">' + options(variants.map(c=>c.variant),variant) +
      '</select></label><label>并行<input id="buildJobs" type="number" min="1" max="99" value="' + esc(saved.jobs || config.jobs) + '"></label></div>' +
      (commonActions.length ? '<h3>常用目标</h3>' + group(commonActions) : "") +
      (actions.includes("module") ? '<div class="buildModule"><input id="buildModule" aria-label="模块名" placeholder="模块名，如 SystemUI" value="' +
        esc(saved.module || "") + '">' + option("module") + (dual ? option("target") : "") + '</div>' : "") +
      (firmwareActions.length ? '<h3>固件</h3>' + group(firmwareActions) : "") +
      '<code class="buildCommand"></code><div class="buildRun">' +
      button("bspRun","试运行","","","dry","仅执行脚本的 --dry-run") +
      button("bspRun","开始编译","Play","primary","start") +
      button("bspStop","停止","Square","bad","","停止当前配置的编译任务") +
      '</div><div class="buildLinks">' + button("bspFiles","日志","FolderOpen","","logs") +
      button("bspFiles","产物","FolderOpen","","artifacts") + button("build","自定义","Terminal") + '</div></div>';
    choose(actions.includes(saved.action) ? saved.action : actions.includes("incremental") ? "incremental" : actions[0] || "incremental");
    remember();
  }
  box.onchange = e => {
    if (!selected) return;
    if (e.target.tagName === "SELECT") {
      const id = e.target.id;
      const c = configs.find(c => c.platform === find("#buildPlatform").value &&
        (id === "buildPlatform" || c.branch === find("#buildBranch").value &&
        (id === "buildBranch" || c.variant === find("#buildVariant").value)));
      if (c) render(c);
    } else remember();
  };
  box.oninput = e => {
    if (!selected || e.target.tagName !== "INPUT") return;
    if (e.target.id === "buildModule") choose(state().action === "target" ? "target" : "module");
    else update();
  };
  async function load(workspace) {
    const token = ++generation;
    x = workspace;
    configs = [];
    selected = null;
    const idle = pane.querySelector(".logEmpty");
    idle.innerHTML = icons.Hammer + "<h2>编译输出</h2><p>选择编译目标，或从任务记录查看日志。</p>";
    if (!x?.host) return fallback("打开已登记的 SSH 工程可使用平台编译脚本。");
    box.innerHTML = header() + '<div class="caption">正在读取 configs.tsv…</div>';
    try {
      const rows = await api(x, "buildConfigs");
      if (token !== generation) return;
      if (!rows.length) return fallback("当前目录没有匹配的编译配置。");
      configs = rows;
      let saved;
      try { saved = JSON.parse(localStorage.getItem(key(x))); } catch {}
      const match = configs.find(c => c.folder === saved?.folder);
      render(match || configs[0], match ? saved : {});
    } catch (err) {
      if (token === generation) fallback("配置读取失败 · " + (err?.message || err));
    }
  }
  function bind(workspace) {
    if (workspace !== x || !box.firstChild) load(workspace);
    else update();
  }
  async function browse(ctx, path) {
    const token = ++folderRequest;
    const title = path.startsWith("logs") ? "编译日志" : "编译产物";
    const crumb = '<small class="buildPath">' + esc(ctx.spec.folder + "/" + path) + '</small>';
    form(title, crumb + '<div class="caption">正在读取…</div>');
    const doc = document.querySelector("#dialog form");
    const valid = () => token === folderRequest && doc.isConnected && doc.closest("dialog").open;
    try {
      const rows = await api(ctx.x, "buildFiles", path, {spec:ctx.spec});
      if (!valid()) return;
      location = {...ctx, path};
      files = rows;
      const parent = path.includes("/") ? button("bspUp","..","ArrowLeft","row") : "";
      form(title, crumb + '<div class="buildFiles">' + parent + (rows.map(([name,dir,size],i) =>
        button("bspEntry", name + (dir ? "" : "　" + fileSize(size)), dir ? "Folder" : "Download", "row", i,
          (dir ? "进入 " : "下载 ") + name)).join("") || '<div class="caption">此目录为空</div>') +
        '</div>');
    } catch (err) {
      if (valid()) form(title, crumb + '<p>目录尚未生成或无法读取。</p><small>' + esc(err?.message || err) + '</small>');
    }
  }
  function transfer(ctx, name, size) {
    const path = ctx.path + "/" + name;
    return download(ctx.x, ctx.spec.folder + "/" + path, {path, spec:ctx.spec, root:ctx.x.root, size});
  }
  function run(spec) {
    const workspace = x;
    if (workspace !== current() || !configs.some(c => c.folder === spec.folder && c.sdk === spec.sdk))
      throw Error("请先确认当前工程与编译配置");
    if (spec.action === "full" && !spec.dry)
      return form("确认全量编译", "<p>全量编译将重建已有输出，请核对目标。</p><code class=buildPath>" +
        esc(workspace.host + " / " + spec.folder) + "<br>" + esc(command(spec)) + "</code>", "全量编译", () => start(workspace,spec));
    return start(workspace,spec);
  }
  function action(a,v) {
    if (a === "bspRefresh") return load(current());
    if (a === "bspUp") return location && browse(location, location.path.slice(0,location.path.lastIndexOf("/")));
    if (a === "bspEntry") {
      const entry = files[+v];
      if (!location || !entry) return;
      const [name,dir,size] = entry;
      return dir ? browse(location, location.path + "/" + name) : transfer(location,name,size);
    }
    if (!selected || x !== current()) return;
    if (a === "bspChoose") {
      choose(v);
      if (["module","target"].includes(v)) find("#buildModule").focus();
      remember();
    }
    if (a === "bspFiles") {
      const t = active(), spec = state();
      const output = t?.spec?.folder === spec.folder && t.outputs?.[v];
      return browse({x,spec},output || v);
    }
    if (a === "bspRun") return run({...state(),dry:v==="dry"});
    if (a === "bspStop" && stop) {
      const running = busy(x, state());
      if (typeof running === "object" && running) return stop(running);
      return;
    }
    if (a === "bspRepeat" && active()?.spec) {
      const spec = active().spec;
      const config = configs.find(c => c.folder === spec.folder && c.sdk === spec.sdk);
      if (!config) throw Error("此任务的配置已变更，请重新选择");
      render(config,spec);
      return run(spec);
    }
  }
  function selectTask(t) {
    if (!t?.spec || x !== current()) return;
    const config = configs.find(c => c.folder === t.spec.folder && c.sdk === t.spec.sdk);
    if (config) render(config,t.spec);
  }
  return {bind, action, update, selectTask};
}
