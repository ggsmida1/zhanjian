/**
 * Typed IPC protocol contracts shared across the WebView2 frontend and Tauri 2 Rust host.
 * Mirrors `src/protocol.rs` (`ApiAction` / `IoAction`) and `src/host/dispatch.py`.
 */

export type PerfCategory = "ls" | "read" | "search" | "git";

export type ApiOp =
  | "aliases"
  | "browse"
  | "pickUploads"
  | "pickSaveLog"
  | "transferDrop"
  | "transferList"
  | "transferControl"
  | "ls"
  | "read"
  | "save"
  | "terminalDir"
  | "search"
  | "cancelSearch"
  | "repos"
  | "status"
  | "history"
  | "diff"
  | "show"
  | "branches"
  | "switch"
  | "stageFiles"
  | "unstageFiles"
  | "commitStaged"
  | "blame"
  | "buildConfigs"
  | "buildFiles"
  | "buildTransferSource"
  | "buildSource"
  | "start"
  | "poll"
  | "stop"
  | "cleanBuild";

export interface ApiRequestBase {
  op: ApiOp;
  host?: string;
  root?: string;
  path?: string;
  [key: string]: unknown;
}

export interface DirectoryEntryResponse {
  root: string;
  items: Array<[string, boolean]>;
  total?: number;
  offset?: number;
  revision?: string;
  anchorMissing?: boolean;
}

export interface FileReadResponse {
  text?: string;
  hash?: string;
  readonly?: boolean;
  link?: boolean;
  externalLink?: string;
  truncated?: boolean;
  problem?: string;
  size?: number;
}

export interface SearchResponse {
  items: Array<[string, number, string]>;
  partial?: boolean;
  reason?: string;
  skipped?: number;
}

export interface FullDiffResponse {
  original: string;
  modified: string;
  originalLabel?: string;
  modifiedLabel?: string;
  binary?: boolean;
  truncated?: boolean;
  empty?: boolean;
  problem?: string;
  size?: number;
}

export interface BlameResponse {
  commits: Array<[string, string, string, string]>;
  lines: number[];
}

export type IoRequest =
  | { op: "ports" }
  | { op: "portLabels" }
  | { op: "close"; id: string }
  | { op: "recordStart"; id: string; path: string; append?: boolean }
  | { op: "recordStop"; id: string }
  | { op?: "write"; id: string; text: string }
  | { op?: "resize"; id: string; rows: number; cols: number };

export interface TauriChannel<T = string> {
  onmessage?: (data: T) => void;
}

export interface TauriCore {
  invoke<T = any>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  Channel: new <T = string>() => TauriChannel<T>;
}

declare global {
  const ICONS: Record<string, string>;
  const MATERIAL_THEME: {
    fileNames: Record<string, string>;
    fileExtensions: Record<string, string>;
    folderNames: Record<string, string>;
  };

  interface Window {
    __TAURI__: { core: TauriCore };
    MonacoEnvironment?: {
      globalAPI?: boolean;
      getWorker?: () => Worker;
    };
    requestExit?: () => void;
    workbenchDrop?: (...args: any[]) => void;
  }
}
