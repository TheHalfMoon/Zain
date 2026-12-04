export const MAX_MONACO_EDITABLE_BYTES = 50 * 1024 * 1024;
export const LARGE_FILE_OPTIMIZATION_BYTES = 2 * 1024 * 1024;

const EXTENSION_TO_MONACO_LANGUAGE: Readonly<Record<string, string>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  json: "json",
  jsonc: "json",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  md: "markdown",
  mdx: "markdown",
  rs: "rust",
  py: "python",
  pyw: "python",
  go: "go",
  yaml: "yaml",
  yml: "yaml",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  ps1: "powershell",
  psm1: "powershell",
  sql: "sql",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  java: "java",
  cs: "csharp",
  xml: "xml",
  svg: "xml",
  graphql: "graphql",
  gql: "graphql",
  dockerfile: "dockerfile",
};

const BASENAME_TO_MONACO_LANGUAGE: Readonly<Record<string, string>> = {
  dockerfile: "dockerfile",
  makefile: "shell",
  ".gitignore": "ini",
  ".npmrc": "ini",
  ".editorconfig": "ini",
};

/** Maps a workspace file path or name to a built-in Monaco language identifier. */
export function resolveMonacoLanguage(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/");
  const baseName = normalized.split("/").at(-1)?.toLowerCase() ?? "";
  const exact = BASENAME_TO_MONACO_LANGUAGE[baseName];
  if (exact !== undefined) return exact;

  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === baseName.length - 1) {
    return "plaintext";
  }
  const ext = baseName.slice(dotIdx + 1);
  return EXTENSION_TO_MONACO_LANGUAGE[ext] ?? "plaintext";
}
