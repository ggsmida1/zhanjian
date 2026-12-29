import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import * as icons from "lucide";
fs.mkdirSync("ui", { recursive: true });
const dict = {};
for (const name of "ArrowLeftRight Upload ArrowUp Layers TriangleAlert ChevronRight ChevronDown ChevronUp Folder FolderOpen FileCode2 GitBranch GitGraph Terminal Usb Hammer Search RefreshCw PanelRight PanelLeft Sun Moon X Plus Minus FileDiff FolderGit2 CircleCheck Maximize2 Minimize2 History ArrowLeft ArrowRight Play Clock Save ArrowUpRight SquareTerminal Server Laptop CircleAlert Check Pause Send Unplug Download ListFilter Eye Pin LocateFixed RotateCcw Copy PanelsTopLeft PanelBottom ExternalLink Cpu Settings GripHorizontal Cable Palette Lock Unlock Eraser ScrollText Plug CornerDownLeft Trash2 Square".split(
  " ",
)) {
  dict[name] =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    icons[name]
      .map(
        ([t, a]) =>
          "<" +
          t +
          " " +
          Object.entries(a)
            .map(([k, v]) => k + '="' + v + '"')
            .join(" ") +
          "/>",
      )
      .join("") +
    "</svg>";
}
fs.copyFileSync("web/index.html", "ui/index.html");
fs.copyFileSync("web/floating.html", "ui/floating.html");
fs.copyFileSync("web/fonts/Font-Licenses.txt", "ui/Font-Licenses.txt");
const theme = "node_modules/material-icon-theme";
const { iconDefinitions, fileNames, fileExtensions, folderNames } =
  JSON.parse(fs.readFileSync(theme + "/dist/material-icons.json", "utf8"));
fs.copyFileSync(theme + "/LICENSE", "ui/Material-Icon-Theme-LICENSE.txt");
await build({
  entryPoints: ["web/app.ts"],
  define: {
    ICONS: JSON.stringify(dict),
    MATERIAL_THEME: JSON.stringify({ fileNames, fileExtensions, folderNames }),
  },
  bundle: true,
  minify: true,
  outfile: "ui/app.js",
  // Keep the CJK fonts out of the stylesheet so inactive panels cost no decode time.
  loader: { ".ttf": "file", ".woff2": "file" },
});
// Emit only reachable Material icons into a separate stylesheet so floating
// windows and Monaco shadow DOM do not re-parse 1.4 MB of file-tree icons.
const reachable = new Set([
  "file", "folder", "folder-open",
  "folder-archive", "folder-dist", "folder-lib", "folder-connection", "folder-core",
  "folder-mobile", "folder-assembly", "folder-android", "folder-linux", "folder-mappings",
  "folder-config", "folder-debug", "folder-download", "folder-project",
  "verified", "settings", "makefile", "android", "tree", "hex", "dll",
  ...Object.values(fileNames),
  ...Object.values(fileExtensions),
  ...Object.values(folderNames),
]);
for (const id of [...reachable]) {
  if (id.startsWith("folder")) reachable.add(id + "-open");
}
const iconCSS = Object.entries(iconDefinitions)
  .filter(([id]) => reachable.has(id.endsWith("_light") ? id.slice(0, -6) : id))
  .map(([id, { iconPath }]) => {
    const svg = fs.readFileSync(path.join(theme, "icons", path.basename(iconPath)), "base64");
    const light = id.endsWith("_light");
    const selector = light ? "body:not(.dark) .mi-" + id.slice(0, -6) : ".mi-" + id;
    return selector + "{background-image:url(data:image/svg+xml;base64," + svg + ")}";
  });
fs.writeFileSync("ui/icons.css", iconCSS.join("\n"));
await build({
  entryPoints: ["monaco-editor/esm/vs/editor/editor.worker.js"],
  bundle: true,
  minify: true,
  outfile: "ui/worker.js",
});
