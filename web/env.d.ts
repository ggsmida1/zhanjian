declare module "*.css";
declare module "monaco-editor/esm/vs/base/browser/dom.js" {
  export function registerWindow(win: Window): { dispose(): void };
}
declare module "monaco-editor/esm/vs/basic-languages/cpp/cpp.js" {
  export const language: Record<string, any>;
}
declare module "monaco-editor/esm/vs/basic-languages/shell/shell.js" {
  export const conf: Record<string, any>;
  export const language: Record<string, any>;
}
declare module "monaco-editor/esm/vs/editor/contrib/find/browser/findController.js" {
  export const CommonFindController: { ID: string; get(editor: any): any };
}
