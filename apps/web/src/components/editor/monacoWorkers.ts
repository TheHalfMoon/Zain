import EditorWorker from "monaco-editor/editor/editor.worker.js?worker";
import CssWorker from "monaco-editor/language/css/css.worker.js?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker.js?worker";
import JsonWorker from "monaco-editor/language/json/json.worker.js?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker.js?worker";

type MonacoEnvironmentGlobal = typeof globalThis & {
  MonacoEnvironment?: {
    getWorker: (moduleId: string, label: string) => Worker;
  };
};

let initialized = false;

/**
 * Configures bundled local web workers for `monaco-editor` so editing works offline
 * and under Electron's strict `worker-src 'self' blob:` Content Security Policy.
 */
export function ensureMonacoEnvironment(): void {
  if (initialized || typeof globalThis === "undefined") return;
  const target = globalThis as MonacoEnvironmentGlobal;
  if (target.MonacoEnvironment?.getWorker) {
    initialized = true;
    return;
  }
  target.MonacoEnvironment = {
    getWorker(_moduleId: string, label: string): Worker {
      switch (label) {
        case "json":
          return new JsonWorker();
        case "css":
        case "scss":
        case "less":
          return new CssWorker();
        case "html":
        case "handlebars":
        case "razor":
          return new HtmlWorker();
        case "typescript":
        case "javascript":
          return new TsWorker();
        default:
          return new EditorWorker();
      }
    },
  };
  initialized = true;
}
