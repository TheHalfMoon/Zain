// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import type {
  CodeReviewCategory,
  CodeReviewFinding,
  CodeReviewFindingInput,
  CodeReviewMode,
  CodeReviewNormalizationWarning,
  CodeReviewRuleSource,
  ReviewSnapshotManifest,
} from "@thehalfmoon/contracts";

import { buildFindingAnchor, splitContentLines } from "./anchor.ts";

export function normalizeRelativeReviewPath(
  raw: string,
):
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly code: string; readonly detail: string } {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return { ok: false, code: "INVALID_PATH", detail: "Finding path must be non-empty" };
  }
  if (raw.includes("\0")) {
    return { ok: false, code: "INVALID_PATH", detail: "Finding path must not contain NUL bytes" };
  }
  if (raw.includes("\\") || raw.includes(":")) {
    return {
      ok: false,
      code: "INVALID_PATH",
      detail: `Finding path must be a normalized relative POSIX path: '${raw}'`,
    };
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("/")) {
    return {
      ok: false,
      code: "INVALID_PATH",
      detail: `Absolute paths are rejected: '${raw}'`,
    };
  }
  const segments = trimmed.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return {
      ok: false,
      code: "INVALID_PATH",
      detail: `Path traversal or empty/dot segments rejected: '${raw}'`,
    };
  }
  return { ok: true, path: segments.join("/") };
}

export function collapseExistingCode(raw: string | undefined): string {
  return raw ? raw.replace(/\s+/g, " ").trim() : "";
}

export function computeFindingFingerprint(input: {
  readonly path: string;
  readonly category: CodeReviewCategory;
  readonly existingCode?: string | undefined;
  readonly ruleSource: CodeReviewRuleSource;
}): string {
  const norm = normalizeRelativeReviewPath(input.path);
  const pathKey = norm.ok ? norm.path : input.path.trim();
  const payload = `${pathKey}\0${input.category}\0${collapseExistingCode(input.existingCode)}\0${input.ruleSource}`;
  return NodeCrypto.createHash("sha256").update(payload, "utf8").digest("hex");
}

export interface NormalizeFindingContext {
  readonly runId: string;
  readonly projectId: string;
  readonly mode: CodeReviewMode;
  readonly routeId: string;
  readonly modelId: string;
  readonly manifest: ReviewSnapshotManifest;
  readonly fileContentsByPath: ReadonlyMap<string, string>;
  readonly createdAt: string;
  readonly findingId?: string | undefined;
}

export interface NormalizeFindingControls {
  readonly skipPathAndRangeValidation?: boolean | undefined;
}

export type NormalizeFindingOutcome =
  | { readonly ok: true; readonly finding: CodeReviewFinding }
  | { readonly ok: false; readonly warning: CodeReviewNormalizationWarning };

export function normalizeReviewFindingInput(
  raw: CodeReviewFindingInput,
  ctx: NormalizeFindingContext,
  controls?: NormalizeFindingControls,
): NormalizeFindingOutcome {
  const skipValidation = controls?.skipPathAndRangeValidation === true;
  const pathCheck = normalizeRelativeReviewPath(raw.path);
  if (!skipValidation && !pathCheck.ok) {
    return {
      ok: false,
      warning: {
        code: pathCheck.code,
        path: raw.path,
        detail: pathCheck.detail,
      },
    };
  }

  const normalizedPath = pathCheck.ok ? pathCheck.path : raw.path.trim() || "invalid";
  const manifestEntry = ctx.manifest.entries.find((entry) => entry.path === normalizedPath);
  if (!skipValidation && manifestEntry === undefined) {
    return {
      ok: false,
      warning: {
        code: "UNMANIFESTED_PATH",
        path: normalizedPath,
        detail: `Path '${normalizedPath}' is not in the approved snapshot manifest`,
      },
    };
  }

  const fileContent = ctx.fileContentsByPath.get(normalizedPath) ?? "";
  const totalLines = manifestEntry?.lineCount ?? splitContentLines(fileContent).length;
  if (
    !skipValidation &&
    (!Number.isInteger(raw.startLine) ||
      !Number.isInteger(raw.endLine) ||
      raw.startLine < 1 ||
      raw.endLine < raw.startLine ||
      raw.endLine > totalLines)
  ) {
    return {
      ok: false,
      warning: {
        code: "LINE_RANGE_OUT_OF_BOUNDS",
        path: normalizedPath,
        detail: `Line range ${raw.startLine}..${raw.endLine} exceeds file bounds (1..${totalLines})`,
      },
    };
  }

  const startLine = Number.isInteger(raw.startLine) && raw.startLine >= 1 ? raw.startLine : 1;
  const endLine =
    Number.isInteger(raw.endLine) && raw.endLine >= startLine ? raw.endLine : startLine;
  const ruleSource: CodeReviewRuleSource = raw.ruleSource ?? "system";
  const rulePattern = raw.rulePattern ?? "**/*";
  const blobOid = manifestEntry?.blobOid ?? ctx.manifest.headOid;
  const anchor = buildFindingAnchor(blobOid, fileContent, startLine, endLine);
  const fingerprint = computeFindingFingerprint({
    path: normalizedPath,
    category: raw.category,
    existingCode: raw.existingCode,
    ruleSource,
  });

  const findingId = ctx.findingId ?? `fnd-${NodeCrypto.randomUUID()}`;
  const groupId = raw.groupId ?? manifestEntry?.ruleGroupId ?? "default";

  return {
    ok: true,
    finding: {
      findingId,
      runId: ctx.runId,
      projectId: ctx.projectId,
      fingerprint,
      path: normalizedPath,
      startLine,
      endLine,
      category: raw.category,
      severity: raw.severity,
      confidence: raw.confidence ?? null,
      content: raw.content,
      ...(raw.existingCode !== undefined ? { existingCode: raw.existingCode } : {}),
      ...(raw.suggestionCode !== undefined ? { suggestionCode: raw.suggestionCode } : {}),
      anchor,
      rule: {
        source: ruleSource,
        pattern: rulePattern,
      },
      producer: {
        mode: ctx.mode,
        routeId: ctx.routeId,
        modelId: ctx.modelId,
        groupId,
      },
      state: "OPEN",
      previouslyDismissedId: null,
      createdAt: ctx.createdAt,
    },
  };
}
