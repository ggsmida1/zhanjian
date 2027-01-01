import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
import "monaco-editor/esm/vs/base/browser/ui/codicons/codiconStyles.js";
import "monaco-editor/esm/vs/basic-languages/cpp/cpp.contribution.js";
import { language as cppLanguage } from "monaco-editor/esm/vs/basic-languages/cpp/cpp.js";
import "monaco-editor/esm/vs/basic-languages/python/python.contribution.js";
import {
  conf as shellConf,
  language as shellLanguage,
} from "monaco-editor/esm/vs/basic-languages/shell/shell.js";
import "monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution.js";
import "monaco-editor/esm/vs/basic-languages/xml/xml.contribution.js";
import "monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution.js";
import "monaco-editor/esm/vs/basic-languages/ini/ini.contribution.js";
import "monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js";
import "monaco-editor/esm/vs/basic-languages/kotlin/kotlin.contribution.js";
import "monaco-editor/esm/vs/basic-languages/java/java.contribution.js";
import "monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js";
import { invoke } from "./ipc.ts";

let languagesRegistered = false;

export function registerWorkbenchLanguages(): void {
  if (languagesRegistered) return;
  languagesRegistered = true;

  monaco.languages.register({ id: "git-patch" });
  monaco.languages.setMonarchTokensProvider("git-patch", {
    tokenizer: {
      root: [
        [/^@@.*$/, "patchHunk"],
        [
          /^(?:diff --git |index |commit [a-f0-9]{40,64}|--- "?a\/|\+\+\+ "?b\/|--- \/dev\/null|\+\+\+ \/dev\/null).*$/,
          "patchMeta",
        ],
        [/^(?:Author|AuthorDate|Commit|CommitDate|Date|Merge|分支|基线):.*$/, "patchMeta"],
        [
          /^ (?:.+ \| +\d+(?: [+-]+)?|\d+ files? changed(?:, \d+ insertions?\(\+\))?(?:, \d+ deletions?\(-\))?)$/,
          "patchStat",
        ],
        [/^\+.*$/, "patchAddition"],
        [/^-.*$/, "patchDeletion"],
      ],
    },
  });

  const cppTokens = {
    ...cppLanguage,
    tokenizer: {
      ...cppLanguage.tokenizer,
      root: [
        [/^(\s*#\s*(?:define|undef|ifdef|ifndef)\s+)([A-Za-z_]\w*)/, ["keyword.directive", "macro"]],
        [
          /[A-Za-z_]\w*(?=\s*\()/,
          { cases: { "@keywords": { token: "keyword.$0" }, "@default": "function" } },
        ],
        ...cppLanguage.tokenizer.root,
      ],
    },
  };
  monaco.languages.setMonarchTokensProvider("cpp", cppTokens as any);

  monaco.languages.register({ id: "device-tree" });
  monaco.languages.setMonarchTokensProvider("device-tree", {
    tokenizer: {
      root: [
        [
          /^\s*\/(?:dts-v1|plugin|memreserve|include|bits|delete-node|delete-property)\//,
          "keyword.directive",
        ],
        [/^\s*#\s*(?:include|define|ifdef|ifndef|endif|if|else)\b.*$/, "keyword.directive"],
        [/\/\//, { token: "comment", next: "@lineComment" }],
        [/\/\*/, { token: "comment", next: "@comment" }],
        [/#.*$/, "comment"],
        [/"(?:[^"\\]|\\.)*"/, "string"],
        [/&\{[^}]+\}/, "type.identifier"],
        [/&[A-Za-z_]\w*/, "type.identifier"],
        [/\b(?:true|false|okay|ok|disabled|fail)\b/, "keyword"],
        [/\b0[xX][0-9a-fA-F]+\b/, "number.hex"],
        [/\b\d+\b/, "number"],
        [/[A-Za-z_][\w,.-]*(?=\s*:\s*)/, "type.identifier"],
        [/[A-Za-z_][\w,.-]*(?=\s*=)/, "identifier"],
        [/[A-Za-z_][\w,.-]*/, "identifier"],
        [/[{}\[\]();:,<>]/, "delimiter"],
      ],
      lineComment: [[/.*$/, "comment", "@pop"]],
      comment: [
        [/[^/*]+/, "comment"],
        [/\*\//, "comment", "@pop"],
        [/[/*]/, "comment"],
      ],
    },
  });

  monaco.languages.register({ id: "makefile" });
  monaco.languages.setMonarchTokensProvider("makefile", {
    tokenizer: {
      root: [
        [/^\s*#.*$/, "comment"],
        [
          /^\s*(?:-?include|ifeq|ifneq|ifdef|ifndef|else|endif|define|endef|export|override|unexport|vpath)\b.*$/,
          "keyword",
        ],
        [/\$\([^)]+\)|\$\{[^}]+\}|\$[@%<?^+*]/, "variable"],
        [/^[^\s:=#][^:=#]*(?=\s*(?:::|:))/, "type.identifier"],
        [/\b[A-Za-z_][\w.-]*(?=\s*[:+?!]?=)/, "macro"],
        [/[:+?!]?=/, "operator"],
        [/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/, "string"],
        [/\b0[xX][0-9a-fA-F]+\b/, "number.hex"],
        [/\b\d+\b/, "number"],
        [/[A-Za-z_][\w.-]*/, "identifier"],
        [/[\\|&;(){}]/, "delimiter"],
      ],
    },
  });

  // Markdown resolves fenced languages by alias. Include bash and zsh in the Shell registration.
  monaco.languages.register({
    id: "shell",
    aliases: ["Shell", "sh", "bash", "zsh"],
    extensions: [".sh", ".bash", ".zsh"],
  });
  monaco.languages.setLanguageConfiguration("shell", shellConf as any);
  monaco.languages.setMonarchTokensProvider("shell", {
    ...shellLanguage,
    tokenizer: {
      ...shellLanguage.tokenizer,
      root: [[/(?:^|\s)\.{1,2}\/[\w./-]+/, "function"], ...shellLanguage.tokenizer.root],
    },
  } as any);
}

export function applyWorkbenchTheme(
  dark: boolean,
  ocean: boolean,
  left: boolean,
  childDocs: Set<Document>,
): void {
  document.body.classList.toggle("dark", dark);
  document.body.classList.toggle("ocean", ocean);
  document.body.classList.toggle("left", left);
  for (const doc of childDocs) {
    doc.body.className = "floating " + document.body.className.replace(/\bdraggingPane\b/g, "").trim();
  }
  const css = getComputedStyle(document.body);
  const color = (name: string) => css.getPropertyValue(name).trim().replace(/^#/, "").toUpperCase();
  monaco.editor.defineTheme("desk", {
    base: ocean ? "vs-dark" : dark ? "hc-black" : "vs",
    inherit: true,
    rules: [
      { token: "identifier", foreground: color("--code-foreground") },
      { token: "delimiter", foreground: color("--code-foreground") },
      { token: "keyword.md", foreground: color("--code-keyword"), fontStyle: "bold" },
      { token: "strong.md", foreground: color("--code-macro"), fontStyle: "bold" },
      { token: "emphasis.md", foreground: color("--code-directive"), fontStyle: "italic" },
      { token: "variable.md", foreground: color("--code-type") },
      { token: "variable.source.md", foreground: color("--code-string") },
      { token: "comment.md", foreground: color("--code-directive") },
      { token: "string.link.md", foreground: color("--code-keyword"), fontStyle: "underline" },
      { token: "attribute.name.shell", foreground: color("--code-directive") },
      { token: "keyword", foreground: color("--code-keyword") },
      { token: "keyword.directive", foreground: color("--code-directive") },
      { token: "macro", foreground: color("--code-macro") },
      { token: "type", foreground: color("--code-type") },
      { token: "type.identifier", foreground: color("--code-type") },
      { token: "function", foreground: color("--code-function") },
      { token: "variable", foreground: color("--code-variable") },
      { token: "string", foreground: color("--code-string") },
      { token: "number", foreground: color("--code-number") },
      { token: "number.hex", foreground: color("--code-hex") },
      { token: "comment", foreground: color("--code-comment") },
      { token: "patchMeta", foreground: color("--patch-meta") },
      {
        token: "patchHunk",
        foreground: color("--patch-hunk"),
        background: color("--patch-hunk-bg"),
        fontStyle: "bold",
      },
      { token: "patchStat", foreground: color("--patch-stat") },
      { token: "patchAddition", foreground: color("--git-add-fg") },
      { token: "patchDeletion", foreground: color("--git-del-fg") },
    ],
    colors: {
      "editor.background": css.getPropertyValue("--bg").trim(),
      "editor.foreground": css.getPropertyValue("--code-foreground").trim(),
      "editorLineNumber.foreground": css.getPropertyValue("--sub").trim(),
      "editorLineNumber.activeForeground": css.getPropertyValue("--accent").trim(),
      "editorCursor.foreground": css.getPropertyValue("--accent").trim(),
      "editorIndentGuide.background1": css.getPropertyValue("--line").trim(),
      "editorIndentGuide.activeBackground1": css.getPropertyValue("--sub").trim(),
      focusBorder: css.getPropertyValue("--accent").trim(),
      "editor.lineHighlightBackground": css.getPropertyValue("--editor-line-highlight").trim(),
      "editor.lineHighlightBorder": "#00000000",
      "editorWidget.background": ocean
        ? css.getPropertyValue("--soft").trim()
        : dark
          ? "#09141a"
          : css.getPropertyValue("--soft").trim(),
      "editorWidget.foreground": css.getPropertyValue("--ink").trim(),
      "editorWidget.border": dark && !ocean
        ? css.getPropertyValue("--accent").trim()
        : css.getPropertyValue("--line").trim(),
      "input.background": css.getPropertyValue("--bg").trim(),
      "input.foreground": css.getPropertyValue("--ink").trim(),
      "input.border": css.getPropertyValue("--line").trim(),
      "inputOption.activeBorder": css.getPropertyValue("--accent").trim(),
      "inputOption.activeBackground": css.getPropertyValue("--pick").trim(),
      "inputOption.activeForeground": css.getPropertyValue("--ink").trim(),
      "widget.shadow": dark ? "#000000aa" : "#121e3226",
      "editor.findMatchBackground": dark ? "#55d6f555" : "#526eab44",
      "editor.findMatchHighlightBackground": css.getPropertyValue("--selection-highlight").trim(),
      "editor.findRangeHighlightBackground": css.getPropertyValue("--pick").trim(),
      "editorOverviewRuler.background": css.getPropertyValue("--bg").trim(),
      "editorOverviewRuler.border": css.getPropertyValue("--line").trim(),
      "scrollbarSlider.background": dark ? "#7c95a64d" : "#526eab38",
      "scrollbarSlider.hoverBackground": dark ? "#7c95a67a" : "#526eab5c",
      "scrollbarSlider.activeBackground": dark ? "#55d6f58c" : "#526eab7a",
      "diffEditorOverview.insertedForeground": css.getPropertyValue("--git-add-edge").trim(),
      "diffEditorOverview.removedForeground": css.getPropertyValue("--git-del-edge").trim(),
      "editor.selectionBackground": css.getPropertyValue("--selection").trim(),
      "editor.inactiveSelectionBackground": css.getPropertyValue("--selection").trim(),
      "editor.selectionForeground": "#00000000",
      "editor.selectionHighlightBackground": css.getPropertyValue("--selection-highlight").trim(),
      "diffEditor.insertedLineBackground": css.getPropertyValue("--git-diff-add-line").trim(),
      "diffEditor.removedLineBackground": css.getPropertyValue("--git-diff-del-line").trim(),
      "diffEditor.insertedTextBackground": css.getPropertyValue("--git-diff-add-bg").trim(),
      "diffEditor.removedTextBackground": css.getPropertyValue("--git-diff-del-bg").trim(),
      "diffEditor.insertedTextBorder": "#00000000",
      "diffEditor.removedTextBorder": "#00000000",
      "diffEditor.diagonalFill": css.getPropertyValue("--line").trim(),
    },
  });
  monaco.editor.setTheme("desk");
  invoke("set_window_theme", { dark, ocean }).catch(() => {});
}

// WebView2 can measure the fallback during startup, before the embedded face is decoded.
export function loadEditorFont(doc: Document, monoFont: string): void {
  doc.fonts
    .load("16px " + monoFont, "mｍ中")
    .then(() => monaco.editor.remeasureFonts())
    .catch(console.warn);
}

const LANG_BY_EXT: Record<string, string> = {
  c: "cpp",
  cc: "cpp",
  h: "cpp",
  hh: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  cxx: "cpp",
  hxx: "cpp",
  inl: "cpp",
  ipp: "cpp",
  hal: "cpp",
  dts: "device-tree",
  dtsi: "device-tree",
  dtso: "device-tree",
  java: "java",
  aidl: "java",
  kt: "kotlin",
  kts: "kotlin",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  xml: "xml",
  yaml: "yaml",
  yml: "yaml",
  ini: "ini",
  properties: "ini",
  conf: "ini",
  cfg: "ini",
  defconfig: "ini",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  bp: "javascript",
  py: "python",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  rc: "shell",
  ts: "typescript",
  mk: "makefile",
};

export function langForPath(path: string, baseFn: (p: string) => string): string {
  const filename = baseFn(path).toLowerCase();
  const extension = filename.includes(".") ? filename.split(".").pop() || "" : "";
  if (LANG_BY_EXT[extension]) return LANG_BY_EXT[extension];
  if (/(?:^|\/)(?:makefile|gnumakefile|kbuild)$/.test(filename)) return "makefile";
  if (filename === "kconfig" || filename.startsWith("kconfig.") || filename.endsWith("_defconfig")) return "ini";
  return "plaintext";
}

export function patchDecorations(
  model: monaco.editor.ITextModel,
  first: number,
  last: number,
): monaco.editor.IModelDeltaDecoration[] {
  const decorations: monaco.editor.IModelDeltaDecoration[] = [];
  for (let lineNumber = first; lineNumber <= last; lineNumber++) {
    const line = model.getLineContent(lineNumber);
    const added = line.startsWith("+") && !/^\+\+\+ (?:"?b\/|\/dev\/null)/.test(line);
    const deleted = line.startsWith("-") && !/^--- (?:"?a\/|\/dev\/null)/.test(line);
    const hunk = line.startsWith("@@");
    if (!added && !deleted && !hunk) continue;
    const kind = hunk ? "Hunk" : added ? "Added" : "Deleted";
    decorations.push({
      range: new monaco.Range(lineNumber, 1, lineNumber, 1),
      options: {
        isWholeLine: true,
        className: "gitDiff" + kind + "Line",
        linesDecorationsClassName: hunk ? undefined : "gitDiff" + kind + "Stripe",
      },
    });
  }
  return decorations;
}
