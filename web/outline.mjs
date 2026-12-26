// Lightweight, zero-dependency symbol extractor tailored for Android BSP source trees
// (C/C++, Device Tree, Java/Kotlin, Python, JS/TS, Rust, Shell, Kconfig, Android.bp, Markdown).

const C_CONTROL = new Set([
  "if", "else", "for", "while", "switch", "do", "return", "sizeof", "typeof",
  "catch", "try", "case", "default", "goto", "delete", "new", "throw",
]);

function extOf(path = "") {
  const base = String(path).split(/[/\\]/).pop() || "";
  const lower = base.toLowerCase();
  if (lower === "makefile" || lower === "gnumakefile" || lower.endsWith(".mk")) return "mk";
  if (lower === "kconfig" || lower.startsWith("kconfig.")) return "kconfig";
  if (lower === "android.bp" || lower.endsWith(".bp")) return "bp";
  const dot = lower.lastIndexOf(".");
  return dot >= 0 ? lower.slice(dot + 1) : "";
}

function stripCComments(line, state) {
  let out = "";
  let i = 0;
  let quote = "";
  while (i < line.length) {
    if (state.inComment) {
      const end = line.indexOf("*/", i);
      if (end < 0) return out;
      state.inComment = false;
      i = end + 2;
      continue;
    }
    const ch = line[i];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < line.length) {
        out += line[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = "";
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === "/" && line[i + 1] === "*") {
      state.inComment = true;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function extractOutline(text, path = "") {
  if (!text || typeof text !== "string") return [];
  const ext = extOf(path);
  const lines = text.split(/\r?\n/);
  const items = [];
  const push = (kind, name, line, detail = "") => {
    if (!name) return;
    items.push({ kind, name: name.trim(), line, detail });
  };

  if (ext === "md" || ext === "markdown" || ext === "mdx") {
    let fenced = false;
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i];
      if (/^\s*```/.test(s)) { fenced = !fenced; continue; }
      if (fenced) continue;
      const m = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(s);
      if (m) push("H" + m[1].length, m[2], i + 1);
    }
    return items;
  }

  if (ext === "dts" || ext === "dtsi" || ext === "dtso") {
    const state = { inComment: false };
    for (let i = 0; i < lines.length; i++) {
      const trimmed = stripCComments(lines[i], state).trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("/dts-v1/")) continue;
      // &label {  OR  &{/path/node} {  OR  label: node@addr {  OR  node@addr {  OR  / {
      const m = /^(?:([A-Za-z_][\w-]*)\s*:\s*)?(&\{[^}]+\}|&[A-Za-z_][\w-]*|\/|[A-Za-z_][\w.,+-]*(?:@[0-9a-fA-F,]+)?)\s*\{/.exec(trimmed);
      if (m) {
        const label = m[1], node = m[2];
        push("dts", label ? `${label}: ${node}` : node, i + 1);
      }
    }
    return items;
  }

  if (ext === "rc") {
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i].trim();
      if (!s || s.startsWith("#")) continue;
      let m = /^service\s+([A-Za-z0-9_.-]+)(?:\s+(.+))?$/.exec(s);
      if (m) { push("service", m[1], i + 1, m[2] ? m[2].split(/\s+/)[0] : ""); continue; }
      m = /^on\s+(.+)$/.exec(s);
      if (m) { push("on", m[1].trim(), i + 1); continue; }
      m = /^import\s+(.+)$/.exec(s);
      if (m) push("import", m[1].trim(), i + 1);
    }
    return items;
  }

  if (ext === "aidl" || ext === "hal") {
    const state = { inComment: false };
    for (let i = 0; i < lines.length; i++) {
      const s = stripCComments(lines[i], state).trim();
      if (!s || s.startsWith("@") || s.startsWith("package ") || s.startsWith("import ")) continue;
      let m = /^(?:(?:oneway|const|parcelable)\s+)?(interface|parcelable|enum|struct|union)\s+([A-Za-z_]\w*)/.exec(s);
      if (m) { push(m[1], m[2], i + 1); continue; }
      m = /^(?:oneway\s+)?(?:[\w.<>\[\]:,\s]+\s+)?([A-Za-z_]\w*)\s*\([^)]*\)\s*(?:generates\s*\([^)]*\)\s*)?;/.exec(s);
      if (m && !C_CONTROL.has(m[1])) push("fn", m[1], i + 1);
    }
    return items;
  }

  if (ext === "py") {
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)(?:async\s+)?(class|def)\s+([A-Za-z_]\w*)/.exec(lines[i]);
      if (m) push(m[2] === "class" ? "class" : "fn", m[3], i + 1, m[1].length ? "方法" : "");
    }
    return items;
  }

  if (ext === "rs") {
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i].trim();
      if (s.startsWith("//")) continue;
      let m = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:extern\s+"[^"]+"\s+)?fn\s+([A-Za-z_]\w*)/.exec(s);
      if (m) { push("fn", m[1], i + 1); continue; }
      m = /^(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|mod)\s+([A-Za-z_]\w*)/.exec(s);
      if (m) { push(m[1], m[2], i + 1); continue; }
      m = /^impl(?:<[^>]*>)?\s+([A-Za-z_][\w:<>,\s]+?)\s*(?:\{|where\b)/.exec(s);
      if (m) push("impl", m[1].trim(), i + 1);
    }
    return items;
  }

  if (["js", "mjs", "cjs", "ts", "jsx", "tsx"].includes(ext)) {
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i];
      if (/^\s*\/\//.test(s)) continue;
      let m = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/.exec(s);
      if (m) { push("fn", m[1], i + 1); continue; }
      m = /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?(class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(s);
      if (m) { push(m[1], m[2], i + 1); continue; }
      m = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(s);
      if (m) { push("fn", m[1], i + 1); continue; }
    }
    return items;
  }

  if (ext === "java" || ext === "kt") {
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i].trim();
      if (!s || s.startsWith("//") || s.startsWith("*")) continue;
      let m = /^(?:(?:public|private|protected|internal|abstract|final|static|open|data|sealed)\s+)*(class|interface|enum|object)\s+([A-Za-z_]\w*)/.exec(s);
      if (m) { push(m[1], m[2], i + 1); continue; }
      if (ext === "kt") {
        m = /^(?:(?:public|private|protected|internal|override|suspend|inline|open|final)\s+)*fun\s+(?:<[^>]+>\s*)?([A-Za-z_][\w.]*)\s*\(/.exec(s);
        if (m) push("fn", m[1], i + 1);
      } else {
        m = /^(?:(?:public|private|protected|static|final|synchronized|abstract|native)\s+)+(?:<[^>]+>\s*)?[\w.<>\[\],\s]+?\s+([A-Za-z_]\w*)\s*\([^;]*$/.exec(s);
        if (m && !C_CONTROL.has(m[1]) && (s.includes("{") || lines[i + 1]?.trim().startsWith("{"))) {
          push("fn", m[1], i + 1);
        }
      }
    }
    return items;
  }

  if (ext === "sh" || ext === "bash" || ext === "zsh") {
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i].trim();
      if (!s || s.startsWith("#")) continue;
      const m = /^(?:function\s+)?([A-Za-z_][\w-]*)\s*(?:\(\s*\))?\s*\{/.exec(s) ||
        /^function\s+([A-Za-z_][\w-]*)\b/.exec(s);
      if (m && !C_CONTROL.has(m[1])) push("fn", m[1], i + 1);
    }
    return items;
  }

  if (ext === "kconfig") {
    for (let i = 0; i < lines.length; i++) {
      const m = /^(menuconfig|config)\s+([A-Za-z0-9_]+)/.exec(lines[i]);
      if (m) { push("cfg", m[2], i + 1); continue; }
      const mm = /^menu\s+"([^"]+)"/.exec(lines[i]);
      if (mm) push("menu", mm[1], i + 1);
    }
    return items;
  }

  if (ext === "bp") {
    for (let i = 0; i < lines.length; i++) {
      const m = /^([a-zA-Z_][\w]*)\s*\{/.exec(lines[i]);
      if (!m) continue;
      let modName = "";
      for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
        const nm = /^\s*name\s*:\s*"([^"]+)"/.exec(lines[j]);
        if (nm) { modName = nm[1]; break; }
        if (/^\}/.test(lines[j])) break;
      }
      push("mod", modName ? `${modName} (${m[1]})` : m[1], i + 1);
    }
    return items;
  }

  if (ext === "mk") {
    for (let i = 0; i < lines.length; i++) {
      const m = /^([A-Za-z0-9_./-]+)\s*:(?![:=])/.exec(lines[i]);
      if (m && !m[1].startsWith(".")) push("target", m[1], i + 1);
    }
    return items;
  }

  // Default: C / C++ / Header parser
  const state = { inComment: false };
  let prevTrimmed = "";
  for (let i = 0; i < lines.length; i++) {
    const clean = stripCComments(lines[i], state);
    const trimmed = clean.trim();
    if (!trimmed) continue;

    // Function-like #define macro
    const mac = /^#\s*define\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed);
    if (mac) { push("macro", mac[1], i + 1); prevTrimmed = ""; continue; }
    if (trimmed.startsWith("#")) { prevTrimmed = ""; continue; }

    // Top-level struct / union / enum / enum class / class
    const typeMatch = /^(?:typedef\s+)?(struct|union|enum(?:\s+class)?|class)\s+([A-Za-z_]\w*)\s*(?::[^{;]+)?\{/.exec(trimmed);
    if (typeMatch) { push(typeMatch[1].replace(/\s+/, " "), typeMatch[2], i + 1); prevTrimmed = trimmed; continue; }

    // Function definition at column 0 or light indentation (C/C++ methods)
    const leadingControl = /^(?:if|else|for|while|switch|do|return|catch|case|goto)\b/.test(trimmed);
    if (leadingControl || !/^[ \t]{0,4}\S/.test(clean) || trimmed.endsWith(";")) {
      prevTrimmed = trimmed;
      continue;
    }
    const fnMatch = /([A-Za-z_~][\w:~]*)\s*\([^;]*$/.exec(trimmed);
    if (!fnMatch) { prevTrimmed = trimmed; continue; }
    const name = fnMatch[1];
    if (C_CONTROL.has(name) || (name.startsWith("~") && name.length === 1)) {
      prevTrimmed = trimmed;
      continue;
    }
    const prefix = trimmed.slice(0, fnMatch.index).trim();
    if (prefix.includes("(") || prefix.includes("=") || prefix.endsWith(".") || prefix.endsWith("->")) {
      prevTrimmed = trimmed;
      continue;
    }
    // Confirm opening brace on this line or within next 4 lines (multi-line parameter list)
    let hasBrace = trimmed.includes("{");
    if (!hasBrace) {
      let seenSemi = false;
      for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
        const next = lines[j].replace(/\/\/.*$/, "").trim();
        if (!next) continue;
        if (next.includes("{")) { hasBrace = true; break; }
        if (next.includes(";")) { seenSemi = true; break; }
      }
      if (seenSemi) { prevTrimmed = trimmed; continue; }
    }
    if (!hasBrace) { prevTrimmed = trimmed; continue; }
    // Allow Linux kernel two-line style: return type on previous line, name at col 0
    const kernelSplit =
      !prefix &&
      !/^\s/.test(clean) &&
      !!prevTrimmed &&
      !/[;{}()=:]/.test(prevTrimmed) &&
      /[A-Za-z0-9_*]$/.test(prevTrimmed);
    if (!prefix && !kernelSplit && !name.includes("::") && !/^[A-Z0-9_]+$/.test(name)) {
      prevTrimmed = trimmed;
      continue;
    }
    push("fn", name, i + 1);
    prevTrimmed = trimmed;
  }
  return items;
}
