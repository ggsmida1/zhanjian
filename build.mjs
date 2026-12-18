import { build } from "esbuild";
import fs from "node:fs";
import * as icons from "lucide";
fs.mkdirSync("ui", { recursive: true });
const dict = {};
for (const name of "Layers ChevronRight ChevronDown ChevronUp Folder FolderOpen FileCode2 GitBranch Terminal Usb Hammer Search RefreshCw PanelRight PanelLeft Sun Moon X Plus Maximize2 Minimize2 History ArrowLeft ArrowRight Play Clock Save ArrowUpRight SquareTerminal Server Laptop CircleAlert Check Pause Send Unplug Download ListFilter Eye Pin LocateFixed RotateCcw Copy Star".split(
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
await build({
  entryPoints: ["web/app.ts"],
  define: { ICONS: JSON.stringify(dict) },
  bundle: true,
  minify: true,
  outfile: "ui/app.js",
  loader: { ".ttf": "file" },
});
await build({
  entryPoints: ["monaco-editor/esm/vs/editor/editor.worker.js"],
  bundle: true,
  minify: true,
  outfile: "ui/worker.js",
});
