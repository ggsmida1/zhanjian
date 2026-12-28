import { fileIcon } from "./file-icons.mjs";

export const childDocs = new Set<Document>();

export function $<T extends HTMLElement = HTMLElement>(id: string): T | null {
  const local = document.getElementById(id);
  if (local) return local as T;
  for (const doc of childDocs) {
    const el = doc.getElementById(id);
    if (el) return el as T;
  }
  return null;
}

export const html = (id: string, s: string): string => {
  const el = $(id);
  if (el) el.innerHTML = s;
  return s;
};

export const hide = (id: string, bool: boolean): boolean => {
  const el = $(id);
  if (el) el.hidden = bool;
  return bool;
};

export const esc = (x: unknown): string =>
  String(x ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export const btn = (
  a: string,
  t = "",
  i = "",
  css = "",
  title = t,
  value: string | number = "",
  trailingIcon = "",
): string =>
  '<button type="button" data-action="' +
  a +
  '" data-value="' +
  esc(value) +
  '" class="' +
  css +
  '" title="' +
  esc(title) +
  '" aria-label="' +
  esc(title) +
  '">' +
  (ICONS[i] || "") +
  (t ? '<span class="ellipsis">' + esc(t) + "</span>" : "") +
  (ICONS[trailingIcon] || "") +
  "</button>";

export const fill = "<div class=grow></div>";

export const base = (p: string): string =>
  p
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() || p;

export const join = (a: string, b: string): string => (a && a !== "." ? a + "/" + b : b);

export const item = (
  a: string,
  t: string,
  d: string,
  i: string,
  v: string | number,
  css = "",
): string =>
  '<button class="' +
  (css ? "row " + css : "row") +
  '" type=button data-action="' +
  a +
  '" data-value="' +
  esc(v) +
  '" title="' +
  esc(d ? t + " · " + d : t) +
  '">' +
  (i === "FileCode2" || i === "Folder" ? fileIcon(t, i === "Folder") : ICONS[i] || "") +
  "<span class=double><strong>" +
  esc(t) +
  "</strong><small>" +
  esc(d) +
  "</small></span></button>";

export const cap = (s: unknown): string => "<div class=caption>" + esc(s) + "</div>";

export const field = (name: string, label: string, ph = "", val = ""): string =>
  "<label>" +
  esc(label) +
  '<input name="' +
  name +
  '" placeholder="' +
  esc(ph) +
  '" value="' +
  esc(val) +
  '" required spellcheck=false></label>';

export const uid = (): string => crypto.randomUUID();

export const read = <T = any>(k: string, def: any): T => {
  try {
    return JSON.parse(localStorage.getItem(k) || "null") ?? def;
  } catch {
    return def;
  }
};

export const put = (k: string, v: unknown): void =>
  localStorage.setItem(k, JSON.stringify(v));

export const bytes = (b: string): Uint8Array =>
  Uint8Array.from(atob(b), (c) => c.charCodeAt(0));

export function fileSize(size: number): string {
  if (!Number.isFinite(size) || size < 0) return "0 B";
  if (size < 1024) return size + " B";
  const unit = Math.min(4, Math.floor(Math.log2(size) / 10));
  return (size / 1024 ** unit).toFixed(2) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][unit];
}

export function rowSelector(action: string, value: string): string {
  return '[data-action="' + action + '"][data-value="' + CSS.escape(value) + '"]';
}

export const nameHint =
  '<small class="grow ellipsis nameHint" style="text-align:center" role="status"></small>';

export function nameKeys(list: HTMLElement, selector = "button"): void {
  let query = "";
  let missed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hint: HTMLElement | null = null;
  const reset = () => {
    clearTimeout(timer);
    if (hint) hint.textContent = "";
    hint = null;
    query = "";
    missed = false;
  };
  list.addEventListener("focusout", reset);
  list.addEventListener("pointerdown", reset);
  list.addEventListener("keydown", (e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (
      e.defaultPrevented ||
      e.isComposing ||
      e.keyCode === 229 ||
      e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      !target ||
      target !== list.ownerDocument.activeElement ||
      !target.matches(selector)
    )
      return;
    let next: string;
    if (e.key === "Backspace" && !e.shiftKey && query) {
      e.preventDefault();
      next = Array.from(query).slice(0, -1).join("");
      if (!next) return reset();
    } else if (Array.from(e.key).length === 1 && e.key !== " ") {
      // After a miss, Backspace corrects the fragment. Typing starts a fresh one.
      next = (missed ? "" : query) + e.key;
    } else {
      if (e.key !== "Shift") reset();
      return;
    }
    const term = next.toLowerCase();
    let match: HTMLElement | undefined;
    for (const row of list.querySelectorAll<HTMLElement>(selector)) {
      if ((row.textContent || "").toLowerCase().includes(term)) {
        match = row;
        break;
      }
    }
    // A focus change clears the previous fragment synchronously.
    match?.focus();
    query = next;
    missed = !match;
    clearTimeout(timer);
    hint =
      list.parentElement?.querySelector<HTMLElement>(".nameHint") ||
      (list.id === "list"
        ? list.ownerDocument.querySelector<HTMLElement>('.dockStrip[data-drag="files"] .nameHint, .floatTitle .nameHint')
        : null);
    if (hint) {
      hint.textContent = match ? next : list.id === "folders" ? "本页未匹配 · " + next : "未匹配";
    }
    timer = setTimeout(reset, 900);
  });
}

/**
 * Keyed DOM incremental reconciler: preserves existing DOM nodes and focus
 * across high-frequency updates (tabs bar, shell session bar) while updating
 * changed items and reordering/removing only what actually changed.
 */
export function patchKeyedList<T>(
  container: HTMLElement,
  items: T[],
  keyOf: (item: T, index: number) => string,
  createNode: (item: T, index: number) => HTMLElement,
  updateNode: (node: HTMLElement, item: T, index: number) => void,
  trailingNodes: HTMLElement[] = [],
): void {
  const existing = new Map<string, HTMLElement>();
  for (const child of Array.from(container.children)) {
    const el = child as HTMLElement;
    const key = el.dataset.domKey;
    if (key !== undefined) existing.set(key, el);
  }

  const desired: HTMLElement[] = [];
  const used = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const key = keyOf(item, i);
    used.add(key);
    let node = existing.get(key);
    if (!node) {
      node = createNode(item, i);
      node.dataset.domKey = key;
    } else {
      updateNode(node, item, i);
    }
    desired.push(node);
  }
  for (const tail of trailingNodes) desired.push(tail);

  // Remove stale nodes not in desired list
  const desiredSet = new Set<Element>(desired);
  for (const child of Array.from(container.children)) {
    if (!desiredSet.has(child)) child.remove();
  }

  // Insert or reorder only mismatched positions to preserve focus & scroll
  for (let i = 0; i < desired.length; i++) {
    const node = desired[i];
    const current = container.children[i];
    if (current !== node) {
      container.insertBefore(node, current || null);
    }
  }
}
