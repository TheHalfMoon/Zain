// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeWorkerThreads from "node:worker_threads";

import type { CodeIndexLanguage, CodeIndexSymbol } from "@thehalfmoon/contracts";
import { redactStructuredCredentials } from "@thehalfmoon/shared/observability";
// Type-only import keeps web-tree-sitter external for single-executable bundling (cli-executable-imports.ts).
import type * as WebTreeSitter from "web-tree-sitter";

import { isSafeConfinedFile } from "./CodeIndexIgnorePolicy.ts";

void (undefined as unknown as WebTreeSitter.Tree | undefined);

export const MAX_INDEXABLE_FILE_BYTES = 1_048_576;
export const MAX_TRIGRAM_TEXT_BYTES = 131_072;
const PARALLEL_WORKER_THRESHOLD = 64;
const DEFAULT_WORKER_TASK_TIMEOUT_MS = 60_000;

const EXTENSION_LANGUAGE_MAP: Readonly<Record<string, CodeIndexLanguage>> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".pyi": "python",
  ".rs": "rust",
  ".go": "go",
  ".cs": "csharp",
};

const GRAMMAR_WASM_MAP: Readonly<Record<CodeIndexLanguage, string>> = {
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript.wasm",
  python: "tree-sitter-python.wasm",
  rust: "tree-sitter-rust.wasm",
  go: "tree-sitter-go.wasm",
  csharp: "tree-sitter-c_sharp.wasm",
};

export function detectCodeIndexLanguage(relativePath: string): CodeIndexLanguage | null {
  const ext = NodePath.posix.extname(relativePath.toLowerCase());
  return EXTENSION_LANGUAGE_MAP[ext] ?? null;
}

export interface ParsedWorkspaceFile {
  readonly relativePath: string;
  readonly language: CodeIndexLanguage;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly sha256: string;
  readonly unchanged: boolean;
  readonly skipped: boolean;
  readonly oversized?: boolean | undefined;
  readonly trigramText?: string | undefined;
  readonly symbols: ReadonlyArray<CodeIndexSymbol>;
  readonly imports?: ReadonlyArray<string> | undefined;
  readonly references?: ReadonlyArray<string> | undefined;
}

export interface FileFingerprintHint {
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

interface WorkerFileTask {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly language: CodeIndexLanguage;
  readonly previous?: FileFingerprintHint | undefined;
}

interface WorkerInlineTask {
  readonly relativePath: string;
  readonly language: CodeIndexLanguage;
  readonly content: string;
}

const requireForTreeSitter = NodeModule.createRequire(import.meta.url);

function resolveTreeSitterPaths(): {
  readonly webTreeSitterEntry: string;
  readonly wasmRuntimePath: string;
  readonly wasmsOutDir: string;
} {
  const webTreeSitterEntry = requireForTreeSitter.resolve("web-tree-sitter");
  const wasmRuntimePath = NodePath.join(
    NodePath.dirname(webTreeSitterEntry),
    "web-tree-sitter.wasm",
  );
  const tsWasmSample = requireForTreeSitter.resolve(
    "@repomix/tree-sitter-wasms/out/tree-sitter-typescript.wasm",
  );
  const wasmsOutDir = NodePath.dirname(tsWasmSample);
  return {
    webTreeSitterEntry,
    wasmRuntimePath,
    wasmsOutDir,
  };
}

// Inline worker source is the single AST symbol extractor for TS/JS/Python/Rust/Go/C#;
// runs in both Vitest/Node dev and bundled single-file builds (matches nodeSqliteClient.ts).
const SYMBOL_WORKER_SOURCE = `
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { parentPort, workerData } = require("node:worker_threads");

if (workerData && workerData.disableNetwork) {
  const blockNetwork = () => {
    throw new Error("Z-28 network disabled during offline code indexing");
  };
  globalThis.fetch = blockNetwork;
  for (const modName of ["node:net", "node:http", "node:https", "node:tls", "node:dns"]) {
    try {
      const m = require(modName);
      if (m && m.Socket && m.Socket.prototype && typeof m.Socket.prototype.connect === "function") {
        m.Socket.prototype.connect = blockNetwork;
      }
      for (const fn of ["connect", "createConnection", "request", "get", "lookup", "resolve", "resolve4", "resolve6"]) {
        if (typeof m[fn] === "function") m[fn] = blockNetwork;
      }
    } catch {}
  }
}

const GRAMMAR_WASM_MAP = ${JSON.stringify(GRAMMAR_WASM_MAP)};
const MAX_BYTES = ${MAX_INDEXABLE_FILE_BYTES};
const MAX_TRIGRAM_BYTES = ${MAX_TRIGRAM_TEXT_BYTES};

let ParserClass = null;
let LanguageClass = null;
let parserReady = null;
const loadedLanguages = new Map();
const cachedParsers = new Map();

async function getParser(langName) {
  let promise = cachedParsers.get(langName);
  if (!promise) {
    promise = (async () => {
      const lang = await getLanguage(langName);
      const parser = new ParserClass();
      parser.setLanguage(lang);
      return parser;
    })();
    cachedParsers.set(langName, promise);
  }
  return await promise;
}

async function ensureParserInitialized() {
  if (!parserReady) {
    parserReady = (async () => {
      const WebTS = require(workerData.webTreeSitterEntry);
      ParserClass = WebTS.Parser || WebTS;
      LanguageClass = WebTS.Language || ParserClass.Language;
      const wasmBinary = fs.readFileSync(workerData.wasmRuntimePath);
      await ParserClass.init({
        wasmBinary,
        locateFile: () => workerData.wasmRuntimePath,
      });
    })();
  }
  await parserReady;
}

async function getLanguage(langName) {
  let promise = loadedLanguages.get(langName);
  if (!promise) {
    promise = (async () => {
      await ensureParserInitialized();
      const wasmFile = GRAMMAR_WASM_MAP[langName];
      if (!wasmFile) throw new Error("Unsupported tree-sitter language: " + langName);
      const fullPath = path.join(workerData.wasmsOutDir, wasmFile);
      const langBytes = fs.readFileSync(fullPath);
      return await LanguageClass.load(langBytes);
    })();
    loadedLanguages.set(langName, promise);
  }
  return await promise;
}

function makeSignature(source, node) {
  const start = node.startIndex;
  const limit = Math.min(node.endIndex, start + 260);
  let slice = source.slice(start, limit);
  const braceIdx = slice.indexOf("{");
  const nlIdx = slice.indexOf("\\n");
  let cut = slice.length;
  if (nlIdx !== -1 && nlIdx < cut) cut = nlIdx;
  if (braceIdx !== -1 && braceIdx > 0 && braceIdx < cut) cut = braceIdx;
  slice = slice.slice(0, cut).replace(/\\s+/g, " ").trim();
  if (slice.length > 200) slice = slice.slice(0, 197) + "...";
  return slice;
}

function pushSymbol(symbols, source, relativePath, language, node, nameNode, kind, containerName) {
  if (!nameNode) return;
  const name = nameNode.text ? String(nameNode.text).trim() : "";
  if (!name || name.length > 160) return;
  symbols.push({
    name,
    kind,
    language,
    relativePath,
    startLine: node.startPosition.row + 1,
    endLine: Math.max(node.startPosition.row + 1, node.endPosition.row + 1),
    startColumn: node.startPosition.column + 1,
    endColumn: node.endPosition.column + 1,
    signature: makeSignature(source, node),
    containerName: containerName || null,
  });
}

function findFirstDescendant(node, types) {
  const stack = [node];
  while (stack.length > 0) {
    const cur = stack.shift();
    if (types.includes(cur.type)) return cur;
    for (let i = 0; i < cur.namedChildCount; i += 1) {
      stack.push(cur.namedChild(i));
    }
  }
  return null;
}

function isJsFunctionLike(node) {
  if (!node) return false;
  return (
    node.type === "arrow_function" ||
    node.type === "function_expression" ||
    node.type === "function" ||
    node.type === "generator_function"
  );
}

function extractTsJs(root, source, relativePath, language, symbols) {
  function visit(node, containerName, insideFunction) {
    for (let i = 0; i < node.namedChildCount; i += 1) {
      const child = node.namedChild(i);
      const t = child.type;
      if (t === "export_statement") {
        visit(child, containerName, insideFunction);
        continue;
      }
      if (t === "function_declaration" || t === "generator_function_declaration") {
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), "function", containerName);
        continue;
      }
      if (t === "class_declaration" || t === "abstract_class_declaration") {
        const nameNode = child.childForFieldName("name");
        pushSymbol(symbols, source, relativePath, language, child, nameNode, "class", containerName);
        const body = child.childForFieldName("body");
        if (body && nameNode) visit(body, nameNode.text, false);
        continue;
      }
      if (t === "interface_declaration") {
        const nameNode = child.childForFieldName("name");
        pushSymbol(symbols, source, relativePath, language, child, nameNode, "interface", containerName);
        const body = child.childForFieldName("body");
        if (body && nameNode) visit(body, nameNode.text, false);
        continue;
      }
      if (t === "type_alias_declaration") {
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), "type", containerName);
        continue;
      }
      if (t === "enum_declaration") {
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), "enum", containerName);
        continue;
      }
      if (t === "internal_module" || t === "module") {
        const nameNode = child.childForFieldName("name");
        pushSymbol(symbols, source, relativePath, language, child, nameNode, "namespace", containerName);
        const body = child.childForFieldName("body");
        if (body && nameNode) visit(body, nameNode.text, false);
        continue;
      }
      if (t === "method_definition" || t === "method_signature") {
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), "method", containerName);
        continue;
      }
      if (t === "public_field_definition" || t === "field_definition" || t === "property_definition") {
        const val = child.childForFieldName("value");
        const kind = isJsFunctionLike(val) ? "method" : "variable";
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), kind, containerName);
        continue;
      }
      if (!insideFunction && (t === "lexical_declaration" || t === "variable_declaration")) {
        const isConst = child.text.startsWith("const ");
        for (let j = 0; j < child.namedChildCount; j += 1) {
          const decl = child.namedChild(j);
          if (decl.type !== "variable_declarator") continue;
          const idNode = decl.childForFieldName("name");
          if (!idNode || (idNode.type !== "identifier" && idNode.type !== "type_identifier")) continue;
          const val = decl.childForFieldName("value");
          const kind = isJsFunctionLike(val) ? "function" : (isConst ? "constant" : "variable");
          pushSymbol(symbols, source, relativePath, language, decl, idNode, kind, containerName);
        }
        continue;
      }
      if (t === "statement_block") {
        visit(child, containerName, true);
      }
    }
  }
  visit(root, null, false);
}

function extractPython(root, source, relativePath, language, symbols) {
  function visit(node, containerName) {
    for (let i = 0; i < node.namedChildCount; i += 1) {
      const child = node.namedChild(i);
      const t = child.type;
      if (t === "decorated_definition") {
        const def = child.childForFieldName("definition");
        if (def) {
          if (def.type === "class_definition") {
            const nameNode = def.childForFieldName("name");
            pushSymbol(symbols, source, relativePath, language, child, nameNode, "class", containerName);
            const body = def.childForFieldName("body");
            if (body && nameNode) visit(body, nameNode.text);
          } else if (def.type === "function_definition") {
            pushSymbol(symbols, source, relativePath, language, child, def.childForFieldName("name"), containerName ? "method" : "function", containerName);
          }
        }
        continue;
      }
      if (t === "class_definition") {
        const nameNode = child.childForFieldName("name");
        pushSymbol(symbols, source, relativePath, language, child, nameNode, "class", containerName);
        const body = child.childForFieldName("body");
        if (body && nameNode) visit(body, nameNode.text);
        continue;
      }
      if (t === "function_definition") {
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), containerName ? "method" : "function", containerName);
        continue;
      }
      if (!containerName && t === "expression_statement" && child.namedChildCount > 0) {
        const expr = child.namedChild(0);
        if (expr && expr.type === "assignment") {
          const left = expr.childForFieldName("left");
          if (left && left.type === "identifier") {
            const kind = left.text === left.text.toUpperCase() ? "constant" : "variable";
            pushSymbol(symbols, source, relativePath, language, expr, left, kind, null);
          }
        }
      }
    }
  }
  visit(root, null);
}

function extractRust(root, source, relativePath, language, symbols) {
  function visit(node, containerName, inImplOrTrait) {
    for (let i = 0; i < node.namedChildCount; i += 1) {
      const child = node.namedChild(i);
      const t = child.type;
      if (t === "mod_item") {
        const nameNode = child.childForFieldName("name");
        pushSymbol(symbols, source, relativePath, language, child, nameNode, "module", containerName);
        const body = child.childForFieldName("body");
        if (body && nameNode) visit(body, nameNode.text, false);
        continue;
      }
      if (t === "struct_item") {
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), "struct", containerName);
        continue;
      }
      if (t === "enum_item") {
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), "enum", containerName);
        continue;
      }
      if (t === "trait_item") {
        const nameNode = child.childForFieldName("name");
        pushSymbol(symbols, source, relativePath, language, child, nameNode, "trait", containerName);
        const body = child.childForFieldName("body");
        if (body && nameNode) visit(body, nameNode.text, true);
        continue;
      }
      if (t === "type_item") {
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), "type", containerName);
        continue;
      }
      if (t === "impl_item") {
        const typeNode = child.childForFieldName("type");
        const typeId = typeNode ? (findFirstDescendant(typeNode, ["type_identifier", "identifier"]) || typeNode) : null;
        if (typeId) {
          pushSymbol(symbols, source, relativePath, language, child, typeId, "impl", containerName);
        }
        const body = child.childForFieldName("body");
        if (body) visit(body, typeId ? typeId.text : containerName, true);
        continue;
      }
      if (t === "function_item" || t === "function_signature_item") {
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), inImplOrTrait ? "method" : "function", containerName);
        continue;
      }
      if (t === "const_item" || t === "static_item") {
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), "constant", containerName);
      }
    }
  }
  visit(root, null, false);
}

function extractGo(root, source, relativePath, language, symbols) {
  for (let i = 0; i < root.namedChildCount; i += 1) {
    const child = root.namedChild(i);
    const t = child.type;
    if (t === "function_declaration") {
      pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), "function", null);
      continue;
    }
    if (t === "method_declaration") {
      const receiverNode = child.childForFieldName("receiver");
      const typeNode = receiverNode ? findFirstDescendant(receiverNode, ["type_identifier"]) : null;
      pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), "method", typeNode ? typeNode.text : null);
      continue;
    }
    if (t === "type_declaration") {
      for (let j = 0; j < child.namedChildCount; j += 1) {
        const spec = child.namedChild(j);
        if (spec.type !== "type_spec" && spec.type !== "type_alias") continue;
        const typeNode = spec.childForFieldName("type");
        const kind = typeNode && typeNode.type === "struct_type"
          ? "struct"
          : (typeNode && typeNode.type === "interface_type" ? "interface" : "type");
        pushSymbol(symbols, source, relativePath, language, spec, spec.childForFieldName("name"), kind, null);
      }
      continue;
    }
    if (t === "const_declaration" || t === "var_declaration") {
      const kind = t === "const_declaration" ? "constant" : "variable";
      for (let j = 0; j < child.namedChildCount; j += 1) {
        const spec = child.namedChild(j);
        if (spec.type !== "const_spec" && spec.type !== "var_spec") continue;
        const names = spec.childrenForFieldName ? spec.childrenForFieldName("name") : [spec.childForFieldName("name")].filter(Boolean);
        for (const n of names) {
          pushSymbol(symbols, source, relativePath, language, spec, n, kind, null);
        }
      }
    }
  }
}

function extractCSharp(root, source, relativePath, language, symbols) {
  let fileScopedNs = null;
  function visit(node, containerName) {
    const activeContainer = containerName || fileScopedNs;
    for (let i = 0; i < node.namedChildCount; i += 1) {
      const child = node.namedChild(i);
      const t = child.type;
      if (t === "file_scoped_namespace_declaration") {
        const nameNode = child.childForFieldName("name");
        pushSymbol(symbols, source, relativePath, language, child, nameNode, "namespace", null);
        if (nameNode) fileScopedNs = nameNode.text;
        continue;
      }
      if (t === "namespace_declaration") {
        const nameNode = child.childForFieldName("name");
        pushSymbol(symbols, source, relativePath, language, child, nameNode, "namespace", activeContainer);
        const body = child.childForFieldName("body");
        if (body && nameNode) visit(body, nameNode.text);
        continue;
      }
      if (t === "class_declaration" || t === "record_declaration") {
        const nameNode = child.childForFieldName("name");
        pushSymbol(symbols, source, relativePath, language, child, nameNode, "class", activeContainer);
        const body = child.childForFieldName("body");
        if (body && nameNode) visit(body, nameNode.text);
        continue;
      }
      if (t === "struct_declaration") {
        const nameNode = child.childForFieldName("name");
        pushSymbol(symbols, source, relativePath, language, child, nameNode, "struct", activeContainer);
        const body = child.childForFieldName("body");
        if (body && nameNode) visit(body, nameNode.text);
        continue;
      }
      if (t === "interface_declaration") {
        const nameNode = child.childForFieldName("name");
        pushSymbol(symbols, source, relativePath, language, child, nameNode, "interface", activeContainer);
        const body = child.childForFieldName("body");
        if (body && nameNode) visit(body, nameNode.text);
        continue;
      }
      if (t === "enum_declaration") {
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), "enum", activeContainer);
        continue;
      }
      if (t === "delegate_declaration") {
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), "type", activeContainer);
        continue;
      }
      if (t === "method_declaration" || t === "constructor_declaration") {
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), "method", activeContainer);
        continue;
      }
      if (t === "property_declaration") {
        pushSymbol(symbols, source, relativePath, language, child, child.childForFieldName("name"), "variable", activeContainer);
      }
    }
  }
  visit(root, null);
}

function extractSymbols(root, source, relativePath, language) {
  const symbols = [];
  if (language === "typescript" || language === "tsx" || language === "javascript") {
    extractTsJs(root, source, relativePath, language, symbols);
  } else if (language === "python") {
    extractPython(root, source, relativePath, language, symbols);
  } else if (language === "rust") {
    extractRust(root, source, relativePath, language, symbols);
  } else if (language === "go") {
    extractGo(root, source, relativePath, language, symbols);
  } else if (language === "csharp") {
    extractCSharp(root, source, relativePath, language, symbols);
  }
  return symbols;
}

const MAX_IMPORTS_PER_FILE = 128;
const MAX_REFS_PER_FILE = 256;

function stripQuoteDelimiters(raw) {
  const trimmed = String(raw || "").trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"') || (first === String.fromCharCode(96) && last === String.fromCharCode(96))) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function addBoundedToken(set, raw, maxLen, limit) {
  if (set.size >= limit) return;
  const clean = String(raw || "").trim();
  if (clean.length < 2 || clean.length > maxLen) return;
  set.add(clean);
}

function extractImportsAndReferences(root, language) {
  const imports = new Set();
  const references = new Set();
  const stack = [root];
  let visited = 0;

  while (stack.length > 0 && visited < 15000) {
    const node = stack.pop();
    visited += 1;
    if (!node) continue;
    const t = node.type;

    if (language === "typescript" || language === "tsx" || language === "javascript") {
      if (t === "import_statement" || t === "export_statement") {
        const src = node.childForFieldName("source");
        if (src) addBoundedToken(imports, stripQuoteDelimiters(src.text), 240, MAX_IMPORTS_PER_FILE);
      } else if (t === "type_identifier") {
        addBoundedToken(references, node.text, 120, MAX_REFS_PER_FILE);
      } else if (t === "call_expression") {
        const fn = node.childForFieldName("function");
        if (fn) {
          if (fn.type === "identifier") {
            if (fn.text === "require" || fn.text === "import") {
              const args = node.childForFieldName("arguments");
              if (args && args.namedChildCount > 0) {
                const firstArg = args.namedChild(0);
                if (firstArg && firstArg.type === "string") {
                  addBoundedToken(imports, stripQuoteDelimiters(firstArg.text), 240, MAX_IMPORTS_PER_FILE);
                }
              }
            } else {
              addBoundedToken(references, fn.text, 120, MAX_REFS_PER_FILE);
            }
          } else if (fn.type === "member_expression") {
            const prop = fn.childForFieldName("property");
            if (prop) addBoundedToken(references, prop.text, 120, MAX_REFS_PER_FILE);
          }
        }
      }
    } else if (language === "rust") {
      if (t === "use_declaration") {
        const rawText = String(node.text || "");
        let spec = rawText.trim();
        if (spec.startsWith("pub ")) spec = spec.slice(4).trim();
        if (spec.startsWith("use ")) spec = spec.slice(4).trim();
        if (spec.endsWith(";")) spec = spec.slice(0, -1).trim();
        const braceIdx = spec.indexOf("{");
        if (braceIdx !== -1) {
          const prefix = spec.slice(0, braceIdx).trim();
          const innerEnd = spec.indexOf("}", braceIdx);
          const inner = innerEnd !== -1 ? spec.slice(braceIdx + 1, innerEnd) : spec.slice(braceIdx + 1);
          for (const part of inner.split(",")) {
            const item = part.trim().split(" as ")[0].trim();
            if (item && item !== "self" && item !== "*") {
              addBoundedToken(imports, prefix + item, 240, MAX_IMPORTS_PER_FILE);
            } else if (prefix.endsWith("::")) {
              addBoundedToken(imports, prefix.slice(0, -2), 240, MAX_IMPORTS_PER_FILE);
            }
          }
        } else if (spec.length > 0) {
          addBoundedToken(imports, spec.split(" as ")[0].trim(), 240, MAX_IMPORTS_PER_FILE);
        }
      } else if (t === "mod_item" && !node.childForFieldName("body")) {
        const nameNode = node.childForFieldName("name");
        if (nameNode) addBoundedToken(imports, "mod:" + nameNode.text, 240, MAX_IMPORTS_PER_FILE);
      } else if (t === "type_identifier") {
        addBoundedToken(references, node.text, 120, MAX_REFS_PER_FILE);
      } else if (t === "call_expression") {
        const fn = node.childForFieldName("function");
        if (fn) {
          if (fn.type === "identifier") {
            addBoundedToken(references, fn.text, 120, MAX_REFS_PER_FILE);
          } else if (fn.type === "scoped_identifier") {
            const leaf = fn.childForFieldName("name");
            if (leaf) addBoundedToken(references, leaf.text, 120, MAX_REFS_PER_FILE);
          } else if (fn.type === "field_expression") {
            const fld = fn.childForFieldName("field");
            if (fld) addBoundedToken(references, fld.text, 120, MAX_REFS_PER_FILE);
          }
        }
      }
    } else if (language === "python") {
      if (t === "import_from_statement") {
        const mod = node.childForFieldName("module_name");
        if (mod) addBoundedToken(imports, mod.text, 240, MAX_IMPORTS_PER_FILE);
      } else if (t === "import_statement") {
        for (let k = 0; k < node.namedChildCount; k += 1) {
          const ch = node.namedChild(k);
          if (ch && (ch.type === "dotted_name" || ch.type === "aliased_import")) {
            const mod = ch.type === "aliased_import" ? ch.childForFieldName("name") : ch;
            if (mod) addBoundedToken(imports, mod.text, 240, MAX_IMPORTS_PER_FILE);
          }
        }
      } else if (t === "call") {
        const fn = node.childForFieldName("function");
        if (fn) {
          if (fn.type === "identifier") {
            addBoundedToken(references, fn.text, 120, MAX_REFS_PER_FILE);
          } else if (fn.type === "attribute") {
            const attr = fn.childForFieldName("attribute");
            if (attr) addBoundedToken(references, attr.text, 120, MAX_REFS_PER_FILE);
          }
        }
      }
    } else if (language === "go") {
      if (t === "import_spec") {
        const p = node.childForFieldName("path");
        if (p) addBoundedToken(imports, stripQuoteDelimiters(p.text), 240, MAX_IMPORTS_PER_FILE);
      } else if (t === "call_expression") {
        const fn = node.childForFieldName("function");
        if (fn) {
          if (fn.type === "identifier") {
            addBoundedToken(references, fn.text, 120, MAX_REFS_PER_FILE);
          } else if (fn.type === "selector_expression") {
            const sel = fn.childForFieldName("field");
            if (sel) addBoundedToken(references, sel.text, 120, MAX_REFS_PER_FILE);
          }
        }
      } else if (t === "type_identifier") {
        addBoundedToken(references, node.text, 120, MAX_REFS_PER_FILE);
      }
    } else if (language === "csharp") {
      if (t === "using_directive") {
        let raw = String(node.text || "").trim();
        if (raw.startsWith("using ")) raw = raw.slice(6).trim();
        if (raw.endsWith(";")) raw = raw.slice(0, -1).trim();
        addBoundedToken(imports, raw, 240, MAX_IMPORTS_PER_FILE);
      } else if (t === "invocation_expression") {
        const fn = node.childForFieldName("function");
        if (fn && fn.type === "identifier") {
          addBoundedToken(references, fn.text, 120, MAX_REFS_PER_FILE);
        } else if (fn && fn.type === "member_access_expression") {
          const nameNode = fn.childForFieldName("name");
          if (nameNode) addBoundedToken(references, nameNode.text, 120, MAX_REFS_PER_FILE);
        }
      }
    }

    for (let i = node.namedChildCount - 1; i >= 0; i -= 1) {
      stack.push(node.namedChild(i));
    }
  }

  return {
    imports: Array.from(imports),
    references: Array.from(references),
  };
}

async function parseText(language, relativePath, source, sizeBytes, mtimeMs, sha256) {
  const parser = await getParser(language);
  let tree = null;
  try {
    tree = parser.parse(source);
    const symbols = extractSymbols(tree.rootNode, source, relativePath, language);
    const graph = extractImportsAndReferences(tree.rootNode, language);
    return {
      relativePath,
      language,
      sizeBytes,
      mtimeMs,
      sha256,
      unchanged: false,
      skipped: false,
      symbols,
      imports: graph.imports,
      references: graph.references,
    };
  } finally {
    if (tree) tree.delete();
  }
}

parentPort.on("message", async (msg) => {
  const { id, mode, items } = msg;
  try {
    const results = [];
    if (mode === "inline") {
      for (const item of items) {
        const buf = Buffer.from(item.content, "utf8");
        const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
        results.push(await parseText(item.language, item.relativePath, item.content, buf.byteLength, 0, sha256));
      }
    } else {
      for (const item of items) {
        let lstat;
        try {
          lstat = fs.lstatSync(item.absolutePath);
        } catch {
          results.push({ relativePath: item.relativePath, language: item.language, sizeBytes: 0, mtimeMs: 0, sha256: "", unchanged: false, skipped: true, symbols: [] });
          continue;
        }
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
          results.push({ relativePath: item.relativePath, language: item.language, sizeBytes: lstat.size, mtimeMs: Math.trunc(lstat.mtimeMs), sha256: "", unchanged: false, skipped: true, symbols: [] });
          continue;
        }
        if (lstat.size > MAX_BYTES) {
          results.push({
            relativePath: item.relativePath,
            language: item.language,
            sizeBytes: lstat.size,
            mtimeMs: Math.trunc(lstat.mtimeMs),
            sha256: "",
            unchanged: false,
            skipped: true,
            oversized: lstat.size <= 2_097_152,
            symbols: [],
          });
          continue;
        }
        const mtimeTrunc = Math.trunc(lstat.mtimeMs);
        if (item.previous && item.previous.sizeBytes === lstat.size && item.previous.mtimeMs === mtimeTrunc) {
          results.push({ relativePath: item.relativePath, language: item.language, sizeBytes: lstat.size, mtimeMs: mtimeTrunc, sha256: "", unchanged: true, skipped: false, symbols: [] });
          continue;
        }
        let buf;
        try {
          buf = fs.readFileSync(item.absolutePath);
        } catch {
          results.push({ relativePath: item.relativePath, language: item.language, sizeBytes: lstat.size, mtimeMs: mtimeTrunc, sha256: "", unchanged: false, skipped: true, symbols: [] });
          continue;
        }
        const probeLen = Math.min(buf.length, 4096);
        let hasNull = false;
        for (let k = 0; k < probeLen; k += 1) {
          if (buf[k] === 0) { hasNull = true; break; }
        }
        if (hasNull) {
          results.push({ relativePath: item.relativePath, language: item.language, sizeBytes: buf.length, mtimeMs: mtimeTrunc, sha256: "", unchanged: false, skipped: true, symbols: [] });
          continue;
        }
        const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
        const text = buf.toString("utf8");
        const parsed = await parseText(item.language, item.relativePath, text, buf.length, mtimeTrunc, sha256);
        if (buf.length <= MAX_TRIGRAM_BYTES) {
          parsed.trigramText = text;
        }
        results.push(parsed);
      }
    }
    parentPort.postMessage({ id, results });
  } catch (err) {
    parentPort.postMessage({ id, error: err && err.message ? err.message : String(err) });
  }
});
`;

function redactSymbolSignatures(
  results: ReadonlyArray<ParsedWorkspaceFile>,
): ParsedWorkspaceFile[] {
  return results.map((file) => ({
    ...file,
    symbols: file.symbols.map((sym) => {
      const scrubbed = redactStructuredCredentials(sym.signature);
      return {
        ...sym,
        signature: typeof scrubbed === "string" ? scrubbed : String(scrubbed),
      };
    }),
  }));
}

interface ActiveWorkerHandle {
  readonly runBatch: (
    mode: "files" | "inline",
    items: ReadonlyArray<WorkerFileTask> | ReadonlyArray<WorkerInlineTask>,
  ) => Promise<ParsedWorkspaceFile[]>;
  readonly terminate: () => Promise<void>;
}

function spawnSymbolWorker(paths: ReturnType<typeof resolveTreeSitterPaths>): ActiveWorkerHandle {
  const worker = new NodeWorkerThreads.Worker(SYMBOL_WORKER_SOURCE, {
    eval: true,
    workerData: {
      ...paths,
      disableNetwork: NodeProcess.env.ZAIN_CODE_INDEX_DISABLE_NETWORK === "1",
    },
  });
  let nextId = 1;
  const pending = new Map<
    number,
    {
      readonly resolve: (value: ParsedWorkspaceFile[]) => void;
      readonly reject: (reason?: unknown) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  worker.on(
    "message",
    (msg: {
      readonly id: number;
      readonly results?: ParsedWorkspaceFile[];
      readonly error?: string;
    }) => {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error !== undefined) {
        entry.reject(new Error(msg.error));
      } else {
        entry.resolve(redactSymbolSignatures(msg.results ?? []));
      }
    },
  );

  worker.on("error", (err) => {
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  });

  worker.on("exit", (code) => {
    if (pending.size > 0) {
      const err = new Error(`Tree-sitter worker exited unexpectedly with code ${code}`);
      for (const [id, entry] of pending.entries()) {
        pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(err);
      }
    }
  });

  return {
    runBatch: (mode, items) =>
      new Promise<ParsedWorkspaceFile[]>((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(
            new Error(
              `Tree-sitter worker task timed out after ${DEFAULT_WORKER_TASK_TIMEOUT_MS} ms`,
            ),
          );
        }, DEFAULT_WORKER_TASK_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        worker.postMessage({ id, mode, items });
      }),
    terminate: async () => {
      for (const [id, entry] of pending.entries()) {
        pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(new Error("Tree-sitter worker terminated"));
      }
      await worker.terminate();
    },
  };
}

export class TreeSitterSymbolExtractor {
  private readonly paths = resolveTreeSitterPaths();
  private warmWorker: ActiveWorkerHandle | null = null;
  private warmQueue: Promise<unknown> = Promise.resolve();

  private ensureWarmWorker(): ActiveWorkerHandle {
    this.warmWorker ??= spawnSymbolWorker(this.paths);
    return this.warmWorker;
  }

  async extractFromContent(input: {
    readonly relativePath: string;
    readonly language: CodeIndexLanguage;
    readonly content: string;
  }): Promise<ParsedWorkspaceFile> {
    const task = this.warmQueue.then(() => this.ensureWarmWorker().runBatch("inline", [input]));
    this.warmQueue = task.catch(() => undefined);
    const results = await task;
    return (
      results[0] ?? {
        relativePath: input.relativePath,
        language: input.language,
        sizeBytes: Buffer.byteLength(input.content, "utf8"),
        mtimeMs: 0,
        sha256: "",
        unchanged: false,
        skipped: true,
        symbols: [],
      }
    );
  }

  async extractBatchFromWorkspace(input: {
    readonly realRoot: string;
    readonly alreadyConfined?: boolean;
    readonly entries: ReadonlyArray<{
      readonly relativePath: string;
      readonly language: CodeIndexLanguage;
      readonly previous?: FileFingerprintHint | undefined;
    }>;
  }): Promise<ReadonlyArray<ParsedWorkspaceFile>> {
    const tasks: Array<WorkerFileTask> = [];
    const skipConfineCheck = input.alreadyConfined === true;
    for (const entry of input.entries) {
      if (!skipConfineCheck && !isSafeConfinedFile(input.realRoot, entry.relativePath)) {
        continue;
      }
      tasks.push({
        relativePath: entry.relativePath,
        absolutePath: NodePath.join(input.realRoot, ...entry.relativePath.split("/")),
        language: entry.language,
        previous: entry.previous,
      });
    }
    if (tasks.length === 0) return [];

    if (tasks.length < PARALLEL_WORKER_THRESHOLD) {
      const queued = this.warmQueue.then(() => this.ensureWarmWorker().runBatch("files", tasks));
      this.warmQueue = queued.catch(() => undefined);
      return await queued;
    }

    const poolSize = Math.min(6, Math.max(2, NodeOS.availableParallelism() - 2), tasks.length);
    const workers = Array.from({ length: poolSize }, () => spawnSymbolWorker(this.paths));
    const chunkSize = Math.ceil(tasks.length / poolSize);
    const chunks: Array<Array<WorkerFileTask>> = [];
    for (let idx = 0; idx < tasks.length; idx += chunkSize) {
      chunks.push(tasks.slice(idx, idx + chunkSize));
    }
    try {
      const workerOutputs = await Promise.all(
        chunks.map((chunk, index) => workers[index % workers.length]!.runBatch("files", chunk)),
      );
      return workerOutputs.flat();
    } finally {
      await Promise.allSettled(workers.map((w) => w.terminate()));
    }
  }

  async dispose(): Promise<void> {
    if (this.warmWorker) {
      const current = this.warmWorker;
      this.warmWorker = null;
      await current.terminate();
    }
  }
}
