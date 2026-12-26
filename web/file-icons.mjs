// Material Icon Theme supplies the general rules. BSP conventions take priority.
const folders = new Map(Object.entries({
  ...MATERIAL_THEME.folderNames,
  artifacts: "folder-archive", firmware: "folder-dist", vendor: "folder-lib",
  drivers: "folder-connection", hardware: "folder-core", device: "folder-mobile",
  arch: "folder-assembly", system: "folder-android", boot: "folder-linux",
  "u-boot": "folder-linux", dts: "folder-mappings", configs: "folder-config",
}));
const files = new Map(Object.entries({
  ...MATERIAL_THEME.fileNames,
  complete: "verified", kconfig: "settings", kbuild: "makefile",
  "android.bp": "android", "android.mk": "makefile",
}));
const extensions = new Map(Object.entries({
  ...MATERIAL_THEME.fileExtensions,
  dts: "tree", dtsi: "tree", dtso: "tree", dtb: "hex", dtbo: "hex",
  img: "hex", mbn: "hex", elf: "hex", ko: "dll", defconfig: "settings",
  rc: "settings", te: "settings", aidl: "android", hal: "android",
}));

function fileType(name) {
  if (files.has(name)) return files.get(name);
  if (name.endsWith("_defconfig") || name.startsWith("kconfig.")) return "settings";
  // Prefer compound extensions such as schema.json over json.
  for (let dot = name.indexOf("."); dot !== -1; dot = name.indexOf(".", dot + 1)) {
    const id = extensions.get(name.slice(dot + 1));
    if (id) return id;
  }
  return "file";
}

function folderType(name) {
  if (/^kernel(?:[-_].*)?$/.test(name)) return "folder-linux";
  if (/(?:^|[-_])userdebug$/.test(name)) return "folder-debug";
  if (/^qfil[-_]download/.test(name)) return "folder-download";
  if (/^\d{8}-\d{4,6}$/.test(name)) return "folder-dist";
  if (/^(?:sg|sc|rk|msm|sm)\d{3,}/.test(name)) return "folder-project";
  return folders.get(name) || "folder";
}

export function fileIcon(name, folder = false, expanded = false) {
  const key = name.toLowerCase();
  const id = folder ? folderType(key) + (expanded ? "-open" : "") : fileType(key);
  return '<i class="fileIcon mi-' + id + '" aria-hidden="true"></i>';
}
