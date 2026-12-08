import type {
  CodeIndexImpactNode,
  CodeIndexImpactReason,
  CodeIndexImpactResult,
  CodeIndexLanguage,
  CodeIndexRepoMapEntry,
  CodeIndexRepoMapResult,
  CodeIndexRepoMapSymbolSummary,
  CodeIndexSymbol,
} from "@thehalfmoon/contracts";

export interface IndexedFileRecord {
  readonly relativePath: string;
  readonly language: CodeIndexLanguage | null;
}

export interface IndexedSymbolNameRecord {
  readonly relativePath: string;
  readonly name: string;
}

export interface IndexedEdgeRecord {
  readonly sourcePath: string;
  readonly targetSpec: string;
  readonly edgeKind: "import" | "ref";
}

interface WeightedEdge {
  readonly target: string;
  readonly weight: number;
  readonly kind: "import" | "ref";
  readonly specs: Set<string>;
  readonly specsLower: Set<string>;
}

export interface ResolvedDependencyGraph {
  readonly indexedPaths: ReadonlySet<string>;
  readonly fileByPath: ReadonlyMap<string, IndexedFileRecord>;
  readonly symbolNamesByPath: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly outgoing: ReadonlyMap<string, ReadonlyArray<WeightedEdge>>;
  readonly incomingCount: ReadonlyMap<string, number>;
  readonly outgoingCount: ReadonlyMap<string, number>;
  readonly resolvedEdgeCount: number;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const safe = value !== undefined && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(min, Math.min(max, safe));
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const STOP_SYMBOL_NAMES = new Set([
  "new",
  "get",
  "set",
  "run",
  "map",
  "log",
  "len",
  "pop",
  "push",
  "from",
  "into",
  "next",
  "find",
  "trim",
  "join",
  "split",
  "slice",
  "clone",
  "default",
  "unwrap",
  "expect",
  "to_string",
  "toString",
  "is_empty",
  "valueOf",
  "Error",
  "String",
  "Number",
  "Boolean",
  "Object",
  "Array",
  "Promise",
  "Effect",
]);

const TS_EXT_CANDIDATES = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.mts",
  "/index.js",
  "/index.jsx",
];

function normalizePosix(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/^\.\//, "");
}

function posixIsAbsolute(p: string): boolean {
  return p.startsWith("/");
}

function posixDirname(p: string): string {
  const idx = p.lastIndexOf("/");
  if (idx === -1) return ".";
  if (idx === 0) return "/";
  return p.slice(0, idx);
}

function posixNormalize(raw: string): string {
  const parts = raw.replaceAll("\\", "/").split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }
  return stack.join("/");
}

function findRustCrateRoot(sourceDir: string, indexedPaths: ReadonlySet<string>): string {
  let cur = sourceDir;
  while (true) {
    const libCandidate = cur ? `${cur}/lib.rs` : "lib.rs";
    const mainCandidate = cur ? `${cur}/main.rs` : "main.rs";
    if (indexedPaths.has(libCandidate) || indexedPaths.has(mainCandidate)) {
      return cur;
    }
    if (!cur || cur === ".") break;
    const parent = posixDirname(cur);
    if (parent === cur) break;
    cur = parent === "." ? "" : parent;
  }
  return sourceDir;
}

function probeRustModule(
  baseDir: string,
  segments: ReadonlyArray<string>,
  indexedPaths: ReadonlySet<string>,
): string | null {
  if (segments.length === 0) return null;
  for (let take = segments.length; take >= 1; take -= 1) {
    const joined = segments.slice(0, take).join("/");
    const prefix = baseDir ? `${baseDir}/${joined}` : joined;
    for (const candidate of [`${prefix}.rs`, `${prefix}/mod.rs`]) {
      if (indexedPaths.has(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Resolve an extracted import specifier to an indexed workspace-relative path.
 * Never escapes workspace confinement; unresolvable external packages return `null`.
 */
export function resolveImportTarget(
  sourceRelPath: string,
  spec: string,
  indexedPaths: ReadonlySet<string>,
): string | null {
  const sourceNorm = normalizePosix(sourceRelPath);
  const sourceDir = posixDirname(sourceNorm);
  const cleanSpec = spec.trim();
  if (cleanSpec.length === 0) return null;

  // Relative JS/TS import: ./foo, ../bar/baz.js
  if (cleanSpec.startsWith("./") || cleanSpec.startsWith("../")) {
    const joined = posixNormalize(sourceDir === "." ? cleanSpec : `${sourceDir}/${cleanSpec}`);
    if (joined.startsWith("..") || posixIsAbsolute(joined)) {
      return null;
    }
    const strippedJs = joined.replace(/\.(mjs|cjs|jsx|js)$/u, "");
    const bases = strippedJs !== joined ? [joined, strippedJs] : [joined];
    for (const base of bases) {
      for (const suffix of TS_EXT_CANDIDATES) {
        const candidate = suffix === "" ? base : `${base}${suffix}`;
        if (indexedPaths.has(candidate)) {
          return candidate;
        }
      }
    }
    return null;
  }

  // Rust explicit `mod foo;`
  if (cleanSpec.startsWith("mod:")) {
    const modName = cleanSpec.slice(4).trim();
    const dir = sourceDir === "." ? "" : sourceDir;
    return probeRustModule(dir, [modName], indexedPaths);
  }

  // Rust path imports (`crate::...`, `super::...`, `self::...`)
  if (sourceNorm.endsWith(".rs")) {
    const dir = sourceDir === "." ? "" : sourceDir;
    if (cleanSpec.startsWith("crate::")) {
      const crateRoot = findRustCrateRoot(dir, indexedPaths);
      const segs = cleanSpec
        .slice("crate::".length)
        .split("::")
        .filter((s) => s.length > 0);
      return probeRustModule(crateRoot, segs, indexedPaths);
    }
    if (cleanSpec.startsWith("self::")) {
      const segs = cleanSpec
        .slice("self::".length)
        .split("::")
        .filter((s) => s.length > 0);
      return probeRustModule(dir, segs, indexedPaths);
    }
    if (cleanSpec.startsWith("super::")) {
      let curDir = dir;
      let rest = cleanSpec;
      while (rest.startsWith("super::")) {
        rest = rest.slice("super::".length);
        curDir = curDir.includes("/") ? curDir.slice(0, curDir.lastIndexOf("/")) : "";
      }
      const segs = rest.split("::").filter((s) => s.length > 0);
      return probeRustModule(curDir, segs, indexedPaths);
    }
  }

  // Python module imports (`foo.bar` or `.helper`)
  if (sourceNorm.endsWith(".py") || sourceNorm.endsWith(".pyi")) {
    let baseDir = sourceDir === "." ? "" : sourceDir;
    let modSpec = cleanSpec;
    if (modSpec.startsWith(".")) {
      let dots = 0;
      while (modSpec[dots] === ".") dots += 1;
      modSpec = modSpec.slice(dots);
      for (let i = 1; i < dots; i += 1) {
        baseDir = baseDir.includes("/") ? baseDir.slice(0, baseDir.lastIndexOf("/")) : "";
      }
    } else {
      baseDir = "";
    }
    const segs = modSpec.split(".").filter((s) => s.length > 0);
    for (let take = segs.length; take >= 1; take -= 1) {
      const joined = segs.slice(0, take).join("/");
      const prefix = baseDir ? `${baseDir}/${joined}` : joined;
      for (const candidate of [`${prefix}.py`, `${prefix}/__init__.py`]) {
        if (indexedPaths.has(candidate)) return candidate;
      }
    }
  }

  return null;
}

export function buildResolvedDependencyGraph(
  files: ReadonlyArray<IndexedFileRecord>,
  symbols: ReadonlyArray<IndexedSymbolNameRecord>,
  edges: ReadonlyArray<IndexedEdgeRecord>,
): ResolvedDependencyGraph {
  const indexedPaths = new Set<string>();
  const fileByPath = new Map<string, IndexedFileRecord>();
  for (const file of files) {
    indexedPaths.add(file.relativePath);
    fileByPath.set(file.relativePath, file);
  }

  const symbolNamesByPath = new Map<string, Array<string>>();
  const defFilesBySymbol = new Map<string, Set<string>>();
  for (const sym of symbols) {
    let list = symbolNamesByPath.get(sym.relativePath);
    if (!list) {
      list = [];
      symbolNamesByPath.set(sym.relativePath, list);
    }
    list.push(sym.name);

    if (sym.name.length >= 3 && !STOP_SYMBOL_NAMES.has(sym.name)) {
      let defs = defFilesBySymbol.get(sym.name);
      if (!defs) {
        defs = new Set();
        defFilesBySymbol.set(sym.name, defs);
      }
      defs.add(sym.relativePath);
    }
  }

  const outgoing = new Map<string, Array<WeightedEdge>>();
  const incomingDistinct = new Map<string, Set<string>>();
  const outgoingDistinct = new Map<string, Set<string>>();
  const seenEdges = new Map<string, WeightedEdge>();
  let resolvedEdgeCount = 0;

  const pushDirectedEdge = (
    source: string,
    target: string,
    kind: "import" | "ref",
    weight: number,
    spec: string,
  ): void => {
    if (source === target || !indexedPaths.has(source) || !indexedPaths.has(target)) return;
    const dedup = `${source}->${target}:${kind}`;
    const existing = seenEdges.get(dedup);
    if (existing) {
      existing.specs.add(spec);
      existing.specsLower.add(spec.toLowerCase());
      return;
    }
    const edge: WeightedEdge = {
      target,
      weight,
      kind,
      specs: new Set([spec]),
      specsLower: new Set([spec.toLowerCase()]),
    };
    seenEdges.set(dedup, edge);
    resolvedEdgeCount += 1;

    let outList = outgoing.get(source);
    if (!outList) {
      outList = [];
      outgoing.set(source, outList);
    }
    outList.push(edge);

    let incSet = incomingDistinct.get(target);
    if (!incSet) {
      incSet = new Set();
      incomingDistinct.set(target, incSet);
    }
    incSet.add(source);

    let outSet = outgoingDistinct.get(source);
    if (!outSet) {
      outSet = new Set();
      outgoingDistinct.set(source, outSet);
    }
    outSet.add(target);
  };

  for (const edge of edges) {
    if (edge.edgeKind === "import") {
      const target = resolveImportTarget(edge.sourcePath, edge.targetSpec, indexedPaths);
      if (target !== null) {
        pushDirectedEdge(edge.sourcePath, target, "import", 3.0, edge.targetSpec);
      }
    } else if (edge.edgeKind === "ref") {
      const definers = defFilesBySymbol.get(edge.targetSpec);
      if (definers && definers.size > 0 && definers.size <= 4) {
        for (const defFile of definers) {
          pushDirectedEdge(edge.sourcePath, defFile, "ref", 1.0, edge.targetSpec);
        }
      }
    }
  }

  const incomingCount = new Map<string, number>();
  const outgoingCount = new Map<string, number>();
  for (const p of indexedPaths) {
    incomingCount.set(p, incomingDistinct.get(p)?.size ?? 0);
    outgoingCount.set(p, outgoingDistinct.get(p)?.size ?? 0);
  }

  return {
    indexedPaths,
    fileByPath,
    symbolNamesByPath,
    outgoing,
    incomingCount,
    outgoingCount,
    resolvedEdgeCount,
  };
}

function extractSearchTerms(query?: string): ReadonlyArray<string> {
  if (!query) return [];
  return (query.toLowerCase().match(/[a-z0-9_]{2,64}/gu) ?? []).slice(0, 12);
}

const TOP_SYMBOL_PRIORITY: Readonly<Record<string, number>> = {
  class: 0,
  struct: 0,
  trait: 0,
  interface: 0,
  enum: 1,
  type: 1,
  function: 2,
  impl: 3,
  method: 4,
  module: 5,
  namespace: 5,
  constant: 6,
  variable: 7,
};

export function computeRepoMap(input: {
  readonly rootPath: string;
  readonly files: ReadonlyArray<IndexedFileRecord>;
  readonly symbols: ReadonlyArray<CodeIndexSymbol>;
  readonly edges: ReadonlyArray<IndexedEdgeRecord>;
  readonly query?: string | undefined;
  readonly focusPaths?: ReadonlyArray<string> | undefined;
  readonly maxFiles?: number | undefined;
  readonly maxSymbolsPerFile?: number | undefined;
  readonly maxChars?: number | undefined;
}): CodeIndexRepoMapResult {
  const graph = buildResolvedDependencyGraph(input.files, input.symbols, input.edges);
  const symbolsByPath = new Map<string, Array<CodeIndexSymbol>>();
  for (const sym of input.symbols) {
    let list = symbolsByPath.get(sym.relativePath);
    if (!list) {
      list = [];
      symbolsByPath.set(sym.relativePath, list);
    }
    list.push(sym);
  }
  return computeRepoMapFromGraph({
    rootPath: input.rootPath,
    graph,
    loadSymbolsForPaths: (selectedPaths) => {
      const subset = new Map<string, ReadonlyArray<CodeIndexSymbol>>();
      for (const p of selectedPaths) {
        subset.set(p, symbolsByPath.get(p) ?? []);
      }
      return subset;
    },
    query: input.query,
    focusPaths: input.focusPaths,
    maxFiles: input.maxFiles,
    maxSymbolsPerFile: input.maxSymbolsPerFile,
    maxChars: input.maxChars,
  });
}

export function computeRepoMapFromGraph(input: {
  readonly rootPath: string;
  readonly graph: ResolvedDependencyGraph;
  readonly loadSymbolsForPaths: (
    paths: ReadonlyArray<string>,
  ) => ReadonlyMap<string, ReadonlyArray<CodeIndexSymbol>>;
  readonly query?: string | undefined;
  readonly focusPaths?: ReadonlyArray<string> | undefined;
  readonly maxFiles?: number | undefined;
  readonly maxSymbolsPerFile?: number | undefined;
  readonly maxChars?: number | undefined;
}): CodeIndexRepoMapResult {
  const started = performance.now();
  const maxFiles = clampInt(input.maxFiles, 20, 1, 100);
  const maxSymbolsPerFile = clampInt(input.maxSymbolsPerFile, 10, 1, 30);
  const maxChars = clampInt(input.maxChars, 12_000, 500, 64_000);

  const { graph } = input;
  const paths = Array.from(graph.indexedPaths).sort(compareCodePoint);
  const n = paths.length;
  if (n === 0) {
    return {
      rootPath: input.rootPath,
      totalFilesIndexed: 0,
      totalEdges: 0,
      rankedFiles: [],
      renderedMap: "",
      elapsedMs: Math.round((performance.now() - started) * 10) / 10,
    };
  }

  const indexByPath = new Map<string, number>();
  for (let i = 0; i < n; i += 1) indexByPath.set(paths[i]!, i);

  const focusSet = new Set((input.focusPaths ?? []).map(normalizePosix));
  const queryTerms = extractSearchTerms(input.query);

  // Build normalized personalization weights matching focus paths and query terms.
  const personal = new Float64Array(n);
  let personalSum = 0;
  for (let i = 0; i < n; i += 1) {
    const p = paths[i]!;
    let weight = 1.0;
    if (focusSet.has(p)) {
      weight += 6.0;
    }
    if (queryTerms.length > 0) {
      const lowerPath = p.toLowerCase();
      const fileSymNames = graph.symbolNamesByPath.get(p) ?? [];
      for (const term of queryTerms) {
        if (lowerPath.includes(term)) weight += 2.5;
        if (fileSymNames.some((symName) => symName.toLowerCase().includes(term))) weight += 3.0;
      }
    }
    personal[i] = weight;
    personalSum += weight;
  }
  for (let i = 0; i < n; i += 1) {
    personal[i] = personal[i]! / personalSum;
  }

  // Adjacency in index form + outgoing weight sum for power iteration.
  const outLinks: Array<ReadonlyArray<{ readonly targetIdx: number; readonly weight: number }>> =
    new Array(n);
  const outWeightSum = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const edges = graph.outgoing.get(paths[i]!) ?? [];
    const list: Array<{ targetIdx: number; weight: number }> = [];
    let total = 0;
    for (const e of edges) {
      const idx = indexByPath.get(e.target);
      if (idx === undefined) continue;
      list.push({ targetIdx: idx, weight: e.weight });
      total += e.weight;
    }
    outLinks[i] = list;
    outWeightSum[i] = total;
  }

  // Damped Personalized PageRank (20 iterations).
  const damping = 0.85;
  let ranks = Float64Array.from(personal);
  for (let iter = 0; iter < 20; iter += 1) {
    const next = new Float64Array(n);
    let danglingMass = 0;
    for (let i = 0; i < n; i += 1) {
      if ((outWeightSum[i] ?? 0) === 0) {
        danglingMass += ranks[i]!;
      }
    }
    const baseMass = 1.0 - damping + damping * danglingMass;
    for (let i = 0; i < n; i += 1) {
      next[i] = baseMass * personal[i]!;
    }
    for (let i = 0; i < n; i += 1) {
      const wSum = outWeightSum[i]!;
      if (wSum === 0) continue;
      const contribBase = (damping * ranks[i]!) / wSum;
      for (const link of outLinks[i]!) {
        next[link.targetIdx] = next[link.targetIdx]! + contribBase * link.weight;
      }
    }
    ranks = next;
  }

  const orderedIndices = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
    const diff = ranks[b]! - ranks[a]!;
    if (Math.abs(diff) > 1e-12) return diff;
    const inDiff =
      (graph.incomingCount.get(paths[b]!) ?? 0) - (graph.incomingCount.get(paths[a]!) ?? 0);
    if (inDiff !== 0) return inDiff;
    return compareCodePoint(paths[a]!, paths[b]!);
  });

  const topIndices = orderedIndices.slice(0, maxFiles);
  const topPaths = topIndices.map((idx) => paths[idx]!);
  const fullSymbolsByPath = input.loadSymbolsForPaths(topPaths);

  const rankedFiles: Array<CodeIndexRepoMapEntry> = [];
  const lines: Array<string> = [];
  let charBudgetRemaining = maxChars;

  for (const idx of topIndices) {
    const relPath = paths[idx]!;
    const fileRec = graph.fileByPath.get(relPath);
    const rawSyms = fullSymbolsByPath.get(relPath) ?? [];
    const sortedSyms = [...rawSyms].sort((a, b) => {
      if (queryTerms.length > 0) {
        const aHit = queryTerms.some((t) => a.name.toLowerCase().includes(t)) ? 0 : 1;
        const bHit = queryTerms.some((t) => b.name.toLowerCase().includes(t)) ? 0 : 1;
        if (aHit !== bHit) return aHit - bHit;
      }
      const pA = TOP_SYMBOL_PRIORITY[a.kind] ?? 8;
      const pB = TOP_SYMBOL_PRIORITY[b.kind] ?? 8;
      if (pA !== pB) return pA - pB;
      return a.startLine - b.startLine;
    });

    const pickedSyms: Array<CodeIndexRepoMapSymbolSummary> = sortedSyms
      .slice(0, maxSymbolsPerFile)
      .map((s) => ({
        name: s.name,
        kind: s.kind,
        startLine: s.startLine,
        signature: s.signature,
      }));

    const rankScore = Math.round(ranks[idx]! * 1_000_000) / 1_000_000;
    const incomingEdges = graph.incomingCount.get(relPath) ?? 0;
    const outgoingEdges = graph.outgoingCount.get(relPath) ?? 0;
    rankedFiles.push({
      relativePath: relPath,
      language: fileRec?.language ?? null,
      rankScore,
      incomingEdges,
      outgoingEdges,
      symbols: pickedSyms,
    });

    const header = `${relPath} [rank=${rankScore.toFixed(4)}, in=${incomingEdges}, out=${outgoingEdges}]`;
    if (charBudgetRemaining >= header.length + 1) {
      lines.push(header);
      charBudgetRemaining -= header.length + 1;
      for (const sym of pickedSyms) {
        const symLine = `  L${sym.startLine} ${sym.signature}`;
        if (charBudgetRemaining < symLine.length + 1) break;
        lines.push(symLine);
        charBudgetRemaining -= symLine.length + 1;
      }
    }
  }

  let renderedMap = lines.join("\n");
  if (renderedMap.length > maxChars) {
    renderedMap = renderedMap.slice(0, maxChars);
  }

  return {
    rootPath: input.rootPath,
    totalFilesIndexed: n,
    totalEdges: graph.resolvedEdgeCount,
    rankedFiles,
    renderedMap,
    elapsedMs: Math.round((performance.now() - started) * 10) / 10,
  };
}

export function computeImpactGraph(input: {
  readonly rootPath: string;
  readonly files: ReadonlyArray<IndexedFileRecord>;
  readonly symbols: ReadonlyArray<CodeIndexSymbol>;
  readonly edges: ReadonlyArray<IndexedEdgeRecord>;
  readonly targetPath?: string | undefined;
  readonly symbolName?: string | undefined;
  readonly maxDepth?: number | undefined;
  readonly limit?: number | undefined;
}): CodeIndexImpactResult {
  const graph = buildResolvedDependencyGraph(input.files, input.symbols, input.edges);
  const normalizedTargetPath =
    input.targetPath !== undefined ? normalizePosix(input.targetPath) : null;
  const trimmedSymbol = input.symbolName?.trim() || null;

  const definitions: Array<CodeIndexSymbol> = [];
  if (normalizedTargetPath !== null && graph.indexedPaths.has(normalizedTargetPath)) {
    if (trimmedSymbol === null) {
      for (const sym of input.symbols) {
        if (sym.relativePath === normalizedTargetPath) {
          definitions.push(sym);
          if (definitions.length >= 25) break;
        }
      }
    }
  }
  if (trimmedSymbol !== null) {
    const symLower = trimmedSymbol.toLowerCase();
    for (const sym of input.symbols) {
      if (normalizedTargetPath !== null && sym.relativePath !== normalizedTargetPath) continue;
      if (sym.name === trimmedSymbol || sym.name.toLowerCase() === symLower) {
        definitions.push(sym);
      }
    }
  }

  return computeImpactGraphFromGraph({
    rootPath: input.rootPath,
    graph,
    definitions,
    targetPath: input.targetPath,
    symbolName: input.symbolName,
    maxDepth: input.maxDepth,
    limit: input.limit,
  });
}

export function computeImpactGraphFromGraph(input: {
  readonly rootPath: string;
  readonly graph: ResolvedDependencyGraph;
  readonly definitions: ReadonlyArray<CodeIndexSymbol>;
  readonly targetPath?: string | undefined;
  readonly symbolName?: string | undefined;
  readonly maxDepth?: number | undefined;
  readonly limit?: number | undefined;
}): CodeIndexImpactResult {
  const started = performance.now();
  const maxDepth = clampInt(input.maxDepth, 2, 1, 4);
  const limit = clampInt(input.limit, 30, 1, 100);
  const normalizedTargetPath =
    input.targetPath !== undefined ? normalizePosix(input.targetPath) : null;
  const trimmedSymbol = input.symbolName?.trim() || null;
  const symLower = trimmedSymbol !== null ? trimmedSymbol.toLowerCase() : null;
  const { graph, definitions } = input;

  const seedFiles = new Set<string>();
  if (normalizedTargetPath !== null && graph.indexedPaths.has(normalizedTargetPath)) {
    seedFiles.add(normalizedTargetPath);
  }
  for (const sym of definitions) {
    if (graph.indexedPaths.has(sym.relativePath)) {
      seedFiles.add(sym.relativePath);
    }
  }

  // Reverse index: target -> callers
  const reverse = new Map<
    string,
    Array<{
      readonly caller: string;
      readonly kind: "import" | "ref";
      readonly matchedSpecs: ReadonlyArray<string>;
    }>
  >();
  for (const [source, list] of graph.outgoing.entries()) {
    for (const edge of list) {
      if (symLower !== null && edge.kind === "ref" && !edge.specsLower.has(symLower)) {
        continue;
      }
      const matchedSpecs =
        symLower !== null && edge.kind === "ref"
          ? Array.from(edge.specs).filter((spec) => spec.toLowerCase() === symLower)
          : Array.from(edge.specs);
      let callers = reverse.get(edge.target);
      if (!callers) {
        callers = [];
        reverse.set(edge.target, callers);
      }
      callers.push({ caller: source, kind: edge.kind, matchedSpecs });
    }
  }

  const visitedDepth = new Map<string, number>();
  const matchedByFile = new Map<string, { reason: CodeIndexImpactReason; edges: Set<string> }>();
  const queue: Array<{ readonly file: string; readonly depth: number }> = [];
  for (const seed of seedFiles) {
    visitedDepth.set(seed, 0);
    queue.push({ file: seed, depth: 0 });
  }

  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]!;
    if (cur.depth >= maxDepth) continue;
    const callers = reverse.get(cur.file) ?? [];
    for (const edge of callers) {
      const nextDepth = cur.depth + 1;
      const reason: CodeIndexImpactReason =
        nextDepth === 1
          ? edge.kind === "import"
            ? "direct_import"
            : "symbol_reference"
          : "transitive_import";

      let entry = matchedByFile.get(edge.caller);
      if (!entry) {
        entry = { reason, edges: new Set(edge.matchedSpecs) };
        matchedByFile.set(edge.caller, entry);
      } else {
        for (const spec of edge.matchedSpecs) {
          entry.edges.add(spec);
        }
        if (nextDepth === 1 && entry.reason === "transitive_import") {
          entry.reason = reason;
        }
      }

      if (!visitedDepth.has(edge.caller)) {
        visitedDepth.set(edge.caller, nextDepth);
        queue.push({ file: edge.caller, depth: nextDepth });
      }
    }
  }

  const impactedFiles: Array<CodeIndexImpactNode> = [];
  for (const [file, info] of matchedByFile.entries()) {
    const depth = visitedDepth.get(file) ?? 1;
    if (depth === 0) continue;
    impactedFiles.push({
      relativePath: file,
      depth,
      reason: info.reason,
      matchedEdges: Array.from(info.edges).sort(compareCodePoint),
    });
  }

  impactedFiles.sort((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth;
    if (a.matchedEdges.length !== b.matchedEdges.length) {
      return b.matchedEdges.length - a.matchedEdges.length;
    }
    return compareCodePoint(a.relativePath, b.relativePath);
  });

  return {
    rootPath: input.rootPath,
    targetPath: normalizedTargetPath,
    symbolName: trimmedSymbol,
    definitions: definitions.slice(0, 50),
    impactedFiles: impactedFiles.slice(0, limit),
    elapsedMs: Math.round((performance.now() - started) * 10) / 10,
  };
}
