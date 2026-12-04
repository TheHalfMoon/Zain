// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import type { CodeReviewRuleSource, ReviewSnapshotGroup } from "@thehalfmoon/contracts";
import * as Yaml from "yaml";

export interface ParsedReviewRule {
  readonly source: CodeReviewRuleSource;
  readonly pattern: string;
  readonly ruleText: string;
  readonly title: string;
  readonly mergeSystemRule?: boolean | undefined;
}

function isSafeRulePattern(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return false;
  if (trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes(":")) return false;
  const segs = trimmed.split("/");
  return !segs.some((seg) => seg === "..");
}

function matchesSimpleGlob(globPattern: string, filePath: string): boolean {
  const normGlob = globPattern.trim();
  if (!isSafeRulePattern(normGlob)) return false;
  if (normGlob === "**/*" || normGlob === "*") return true;

  // Bounded linear-time segment conversion (avoids nested-quantifier ReDoS).
  const globSegs = normGlob.split("/").filter((s) => s.length > 0);
  const pathSegs = filePath.split("/").filter((s) => s.length > 0);

  const matchOneSeg = (pat: string, seg: string): boolean => {
    const parts = pat.split("*");
    if (parts.length === 1) return pat === seg;
    if (parts.length > 4) return false;
    let cursor = 0;
    for (let i = 0; i < parts.length; i++) {
      const piece = parts[i] ?? "";
      if (i === 0 && !seg.startsWith(piece)) return false;
      if (i === parts.length - 1 && !seg.endsWith(piece)) return false;
      const found = seg.indexOf(piece, cursor);
      if (found < 0) return false;
      cursor = found + piece.length;
    }
    return true;
  };

  const dpMatch = (gi: number, pi: number): boolean => {
    if (gi === globSegs.length && pi === pathSegs.length) return true;
    if (gi === globSegs.length) return false;
    const gSeg = globSegs[gi]!;
    if (gSeg === "**") {
      for (let skip = pi; skip <= pathSegs.length; skip++) {
        if (dpMatch(gi + 1, skip)) return true;
      }
      return false;
    }
    if (pi >= pathSegs.length) return false;
    return matchOneSeg(gSeg, pathSegs[pi]!) && dpMatch(gi + 1, pi + 1);
  };

  return dpMatch(0, 0);
}

export function parseZainReviewRuleConfig(rawJson: string | undefined): {
  readonly rules: ReadonlyArray<ParsedReviewRule>;
  readonly exclude: ReadonlyArray<string>;
} {
  if (!rawJson || rawJson.trim().length === 0) {
    return { rules: [], exclude: [] };
  }
  const parsed = JSON.parse(rawJson) as {
    rules?: ReadonlyArray<{
      path?: unknown;
      rule?: unknown;
      title?: unknown;
      mergeSystemRule?: unknown;
      merge_system_rule?: unknown;
    }>;
    exclude?: ReadonlyArray<unknown>;
  };
  const rules: Array<ParsedReviewRule> = [];
  for (const item of parsed.rules ?? []) {
    if (typeof item.path !== "string" || typeof item.rule !== "string") continue;
    if (!isSafeRulePattern(item.path)) {
      throw new Error(`Unsafe review rule path pattern rejected: '${item.path}'`);
    }
    const trimmedRule = item.rule.trim();
    if (trimmedRule.length === 0) continue;
    rules.push({
      source: "project",
      pattern: item.path.trim(),
      ruleText: trimmedRule,
      title:
        typeof item.title === "string" && item.title.trim().length > 0
          ? item.title.trim()
          : item.path.trim(),
      mergeSystemRule:
        typeof item.mergeSystemRule === "boolean"
          ? item.mergeSystemRule
          : typeof item.merge_system_rule === "boolean"
            ? item.merge_system_rule
            : undefined,
    });
  }
  const exclude = (parsed.exclude ?? []).filter(
    (entry): entry is string => typeof entry === "string" && isSafeRulePattern(entry),
  );
  return { rules, exclude };
}

export function parseContinueMarkdownRule(
  filePath: string,
  rawMarkdown: string,
): ParsedReviewRule | null {
  const normalized = rawMarkdown.replaceAll("\r\n", "\n");
  let body = normalized.trim();
  let frontmatter: Record<string, unknown> = {};
  if (normalized.startsWith("---\n")) {
    const endIdx = normalized.indexOf("\n---\n", 4);
    if (endIdx > 4) {
      const yamlBlock = normalized.slice(4, endIdx);
      body = normalized.slice(endIdx + 5).trim();
      const decoded = Yaml.parse(yamlBlock);
      if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
        frontmatter = decoded as Record<string, unknown>;
      }
    }
  }
  if (body.length === 0) return null;

  let pattern = "**/*";
  const rawGlobs = frontmatter.globs;
  if (typeof rawGlobs === "string" && isSafeRulePattern(rawGlobs)) {
    pattern = rawGlobs.trim();
  } else if (Array.isArray(rawGlobs)) {
    const firstSafe = rawGlobs.find(
      (g): g is string => typeof g === "string" && isSafeRulePattern(g),
    );
    if (firstSafe) pattern = firstSafe.trim();
  } else if (frontmatter.alwaysApply !== true && typeof rawGlobs === "string") {
    throw new Error(`Unsafe imported rule glob rejected in '${filePath}': '${rawGlobs}'`);
  }

  const description =
    typeof frontmatter.description === "string" && frontmatter.description.trim().length > 0
      ? frontmatter.description.trim()
      : filePath;

  return {
    source: "continue-import",
    pattern,
    ruleText: body,
    title: description,
  };
}

export function buildReviewRuleGroups(input: {
  readonly paths: ReadonlyArray<string>;
  readonly projectRuleConfigJson?: string | undefined;
  readonly continueMarkdownFiles?: ReadonlyMap<string, string> | undefined;
}): {
  readonly groups: ReadonlyArray<ReviewSnapshotGroup>;
  readonly excludedPaths: ReadonlySet<string>;
  readonly ruleConfigSha256: string;
} {
  const { rules: projectRules, exclude } = parseZainReviewRuleConfig(input.projectRuleConfigJson);
  const importedRules: Array<ParsedReviewRule> = [];
  if (input.continueMarkdownFiles) {
    for (const [filePath, md] of [...input.continueMarkdownFiles.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      const parsed = parseContinueMarkdownRule(filePath, md);
      if (parsed) importedRules.push(parsed);
    }
  }

  const allRules: ReadonlyArray<ParsedReviewRule> = [...projectRules, ...importedRules];
  const excludedPaths = new Set<string>();
  const keptPaths: Array<string> = [];
  for (const filePath of input.paths) {
    if (exclude.some((ex) => matchesSimpleGlob(ex, filePath))) {
      excludedPaths.add(filePath);
    } else {
      keptPaths.push(filePath);
    }
  }

  const buckets = new Map<
    string,
    {
      readonly source: CodeReviewRuleSource;
      readonly pattern: string;
      readonly ruleText: string;
      readonly title: string;
      readonly paths: Array<string>;
    }
  >();

  for (const filePath of keptPaths) {
    const matched = allRules.find((rule) => matchesSimpleGlob(rule.pattern, filePath));
    const source: CodeReviewRuleSource = matched?.source ?? "system";
    const pattern = matched?.pattern ?? "**/*";
    const ruleText =
      matched?.ruleText ??
      "Inspect changes for correctness bugs, security vulnerabilities, boundary violations, and missing regression handling.";
    const title = matched?.title ?? "Default Zain System Review Rules";
    const key = `${source}\0${pattern}\0${ruleText}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.paths.push(filePath);
    } else {
      buckets.set(key, { source, pattern, ruleText, title, paths: [filePath] });
    }
  }

  const groups: Array<ReviewSnapshotGroup> = [];
  let idx = 1;
  for (const bucket of buckets.values()) {
    const hashPrefix = NodeCrypto.createHash("sha256")
      .update(`${bucket.source}\0${bucket.pattern}\0${bucket.ruleText}`, "utf8")
      .digest("hex")
      .slice(0, 8);
    groups.push({
      groupId: `grp-${idx}-${hashPrefix}`,
      title: bucket.title,
      paths: [...bucket.paths].sort((a, b) => a.localeCompare(b)),
      ruleSource: bucket.source,
      rulePattern: bucket.pattern,
      ruleText: bucket.ruleText,
    });
    idx += 1;
  }

  const configCanonical = JSON.stringify({
    projectRuleConfigJson: input.projectRuleConfigJson ?? "",
    continueFiles: [...(input.continueMarkdownFiles?.entries() ?? [])].sort((a, b) =>
      a[0].localeCompare(b[0]),
    ),
  });
  const ruleConfigSha256 = NodeCrypto.createHash("sha256")
    .update(configCanonical, "utf8")
    .digest("hex");

  return { groups, excludedPaths, ruleConfigSha256 };
}
