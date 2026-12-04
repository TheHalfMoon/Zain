// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";
import type {
  ReviewSnapshotManifest,
  ReviewSnapshotManifestEntry,
  ReviewSnapshotSecretHit,
} from "@thehalfmoon/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { CodeReviewBypassService } from "./CodeReviewBypassService.ts";
import { splitContentLines } from "./engine/anchor.ts";
import { normalizeRelativeReviewPath } from "./engine/findings.ts";
import { buildReviewRuleGroups } from "./engine/rules.ts";

const DEFAULT_MAX_DISCLOSURE_BYTES = 5_000_000;
const GIT_SNAPSHOT_MAX_OUTPUT_BYTES = 16_000_000;

function validateGitRefName(raw: string, label: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return `${label} cannot be empty`;
  }
  if (trimmed.startsWith("-")) {
    return `Refused flag-shaped Git ref '${trimmed}' for ${label}`;
  }
  if (/[\u0000-\u001f\u007f\s]/u.test(trimmed)) {
    return `Refused whitespace or control character in Git ref '${trimmed}' for ${label}`;
  }
  return null;
}

export class ReviewSnapshotError extends Schema.TaggedError<ReviewSnapshotError>()(
  "ReviewSnapshotError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `${this.operation}: ${this.detail}`;
  }
}

export interface BuildReviewSnapshotInput {
  readonly snapshotId: string;
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly headRef?: string | undefined;
  readonly baseRef?: string | undefined;
  readonly secretScreenApproved?: boolean | undefined;
  readonly maxDisclosureBytes?: number | undefined;
}

export interface BuiltReviewSnapshot {
  readonly manifest: ReviewSnapshotManifest;
  readonly filesByPath: ReadonlyMap<string, string>;
  readonly diffsByPath: ReadonlyMap<string, string>;
}

interface ParsedLsTreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly blobOid: string;
  readonly path: string;
}

function sha256Hex(raw: string): string {
  return NodeCrypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function parseLsTreeZ(stdout: string): ReadonlyArray<ParsedLsTreeEntry> {
  const entries: Array<ParsedLsTreeEntry> = [];
  for (const record of stdout.split("\0")) {
    if (record.length === 0) continue;
    const tabIdx = record.indexOf("\t");
    if (tabIdx <= 0) continue;
    const meta = record.slice(0, tabIdx).trim().split(/\s+/u);
    if (meta.length < 3) continue;
    const [mode, type, blobOid] = meta;
    const relPath = record.slice(tabIdx + 1);
    if (!mode || !type || !blobOid || !relPath) continue;
    entries.push({ mode, type, blobOid, path: relPath });
  }
  return entries;
}

function isSecretPathGlob(relPath: string): string | null {
  const baseName = relPath.split("/").pop()?.toLowerCase() ?? "";
  if (baseName === ".env" || baseName.startsWith(".env.")) {
    return "Matches .env secret pattern";
  }
  if (/\.(?:pem|key|p12|pfx|p8|jks|keystore)$/u.test(baseName)) {
    return "Matches key/certificate extension";
  }
  if (/^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/u.test(baseName)) {
    return "Matches SSH private/public key filename";
  }
  if (
    baseName === ".npmrc" ||
    baseName === ".netrc" ||
    baseName === ".pypirc" ||
    baseName === ".dockercfg"
  ) {
    return "Matches ambient credential rc file";
  }
  if (
    baseName.endsWith(".json") &&
    (baseName.includes("credential") || baseName.includes("secret"))
  ) {
    return "Matches credential JSON filename";
  }
  return null;
}

const CONTENT_SECRET_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: "Anthropic/OpenAI API key", re: /\bsk-(?:ant|proj|or|svcacct)-[A-Za-z0-9_-]{8,}/u },
  { label: "GitHub PAT", re: /\b(?:ghp|github_pat)_[A-Za-z0-9_]{12,}/u },
  { label: "GitLab PAT", re: /\bglpat-[A-Za-z0-9_-]{12,}/u },
  { label: "AWS access key id", re: /\bAKIA[0-9A-Z]{16}\b/u },
  { label: "Slack bot token", re: /\bxox[bpeao]-[A-Za-z0-9-]{10,}/u },
  { label: "PEM private key header", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u },
  { label: "Bearer JWT", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/u },
];

function detectSecretContentPattern(text: string): string | null {
  for (const candidate of CONTENT_SECRET_PATTERNS) {
    if (candidate.re.test(text)) {
      return candidate.label;
    }
  }
  return null;
}

function isRuleMetadataPath(relPath: string): boolean {
  return (
    relPath === ".zainide/review/rule.json" ||
    (relPath.startsWith(".continue/rules/") && relPath.endsWith(".md")) ||
    (relPath.startsWith(".continue/checks/") && relPath.endsWith(".md"))
  );
}

export class ReviewSnapshotBuilder extends Context.Service<
  ReviewSnapshotBuilder,
  {
    readonly buildSnapshot: (
      input: BuildReviewSnapshotInput,
    ) => Effect.Effect<BuiltReviewSnapshot, ReviewSnapshotError>;
  }
>()("zain/review/ReviewSnapshotBuilder") {}

export const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const capturedBypass = yield* Effect.serviceOption(CodeReviewBypassService);

  const execGit = Effect.fn("ReviewSnapshotBuilder.execGit")(function* (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    allowNonZeroExit = false,
  ) {
    const res = yield* git
      .execute({
        operation,
        cwd,
        args,
        allowNonZeroExit,
        maxOutputBytes: GIT_SNAPSHOT_MAX_OUTPUT_BYTES,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ReviewSnapshotError({
              operation,
              detail: cause.message,
              cause,
            }),
        ),
      );
    if (res.stdoutTruncated || res.stderrTruncated) {
      return yield* new ReviewSnapshotError({
        operation,
        detail: `Git output truncated during '${operation}'; refusing partial snapshot`,
      });
    }
    return res;
  });

  const buildSnapshot: ReviewSnapshotBuilder["Service"]["buildSnapshot"] = Effect.fn(
    "ReviewSnapshotBuilder.buildSnapshot",
  )(function* (input) {
    const bypass = Option.getOrUndefined(
      Option.orElse(yield* Effect.serviceOption(CodeReviewBypassService), () => capturedBypass),
    );
    const headRef = input.headRef ?? "HEAD";
    const headRefError = validateGitRefName(headRef, "headRef");
    if (headRefError !== null) {
      return yield* new ReviewSnapshotError({
        operation: "validateRef",
        detail: headRefError,
      });
    }
    if (input.baseRef !== undefined) {
      const baseRefError = validateGitRefName(input.baseRef, "baseRef");
      if (baseRefError !== null) {
        return yield* new ReviewSnapshotError({
          operation: "validateRef",
          detail: baseRefError,
        });
      }
    }

    const headRes = yield* execGit("ReviewSnapshotBuilder.revParseHead", input.workspaceRoot, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${headRef}^{commit}`,
    ]);
    const headOid = headRes.stdout.trim();
    if (!/^[0-9a-f]{40,64}$/iu.test(headOid)) {
      return yield* new ReviewSnapshotError({
        operation: "revParseHead",
        detail: `Could not resolve commit OID for ref '${headRef}'`,
      });
    }

    let baseOid: string | null = null;
    if (input.baseRef !== undefined) {
      const mbRes = yield* execGit(
        "ReviewSnapshotBuilder.mergeBase",
        input.workspaceRoot,
        ["merge-base", input.baseRef, headOid],
        true,
      );
      if (mbRes.exitCode === 0 && /^[0-9a-f]{40,64}$/iu.test(mbRes.stdout.trim())) {
        baseOid = mbRes.stdout.trim();
      } else {
        const directBase = yield* execGit(
          "ReviewSnapshotBuilder.revParseBase",
          input.workspaceRoot,
          ["rev-parse", "--verify", "--end-of-options", `${input.baseRef}^{commit}`],
        );
        baseOid = directBase.stdout.trim();
      }
    }

    const lsTreeRes = yield* execGit("ReviewSnapshotBuilder.lsTree", input.workspaceRoot, [
      "ls-tree",
      "-r",
      "-z",
      headOid,
    ]);
    const allBlobs = parseLsTreeZ(lsTreeRes.stdout).filter((entry) => entry.type === "blob");

    let changedPathFilter: Set<string> | null = null;
    if (baseOid !== null) {
      const diffNamesRes = yield* execGit("ReviewSnapshotBuilder.diffNames", input.workspaceRoot, [
        "diff",
        "--name-only",
        "-z",
        baseOid,
        headOid,
      ]);
      changedPathFilter = new Set<string>();
      for (const rawPath of diffNamesRes.stdout.split("\0")) {
        if (rawPath.length === 0) continue;
        const norm = normalizeRelativeReviewPath(rawPath);
        if (norm.ok) changedPathFilter.add(norm.path);
      }
    }

    const maxBytes = input.maxDisclosureBytes ?? DEFAULT_MAX_DISCLOSURE_BYTES;
    let totalBytes = 0;
    const secretHits: Array<ReviewSnapshotSecretHit> = [];

    let projectRuleConfigJson: string | undefined;
    const continueMarkdownFiles = new Map<string, string>();
    for (const entry of allBlobs) {
      const norm = normalizeRelativeReviewPath(entry.path);
      if (!norm.ok || !isRuleMetadataPath(norm.path) || entry.mode === "120000") {
        continue;
      }
      const blobRes = yield* execGit("ReviewSnapshotBuilder.readRuleBlob", input.workspaceRoot, [
        "cat-file",
        "blob",
        entry.blobOid,
      ]);
      const ruleSecretReason = detectSecretContentPattern(blobRes.stdout);
      if (ruleSecretReason !== null) {
        secretHits.push({
          path: norm.path,
          kind: "content_pattern",
          detail: ruleSecretReason,
        });
        if (input.secretScreenApproved !== true) {
          continue;
        }
      }
      const ruleBytes = NodeBuffer.Buffer.byteLength(blobRes.stdout, "utf8");
      if (totalBytes + ruleBytes > maxBytes) {
        return yield* new ReviewSnapshotError({
          operation: "disclosureBudget",
          detail: `Snapshot disclosure budget exceeded reading rule file '${norm.path}' (${totalBytes + ruleBytes} > ${maxBytes} bytes)`,
        });
      }
      totalBytes += ruleBytes;
      if (norm.path === ".zainide/review/rule.json") {
        projectRuleConfigJson = blobRes.stdout;
      } else {
        continueMarkdownFiles.set(norm.path, blobRes.stdout);
      }
    }

    const candidateBlobs: Array<ParsedLsTreeEntry> = [];
    for (const entry of allBlobs) {
      const norm = normalizeRelativeReviewPath(entry.path);
      if (!norm.ok) continue;
      if (isRuleMetadataPath(norm.path)) continue;
      if (changedPathFilter !== null && !changedPathFilter.has(norm.path)) continue;
      candidateBlobs.push({ ...entry, path: norm.path });
    }
    candidateBlobs.sort((a, b) => a.path.localeCompare(b.path));

    const draftEntries: Array<Omit<ReviewSnapshotManifestEntry, "ruleGroupId">> = [];
    const filesByPath = new Map<string, string>();
    const diffsByPath = new Map<string, string>();

    for (const blob of candidateBlobs) {
      const pathSecretReason = isSecretPathGlob(blob.path);
      const isSymlink = blob.mode === "120000";

      const rawBlobRes = yield* execGit("ReviewSnapshotBuilder.readBlob", input.workspaceRoot, [
        "cat-file",
        "blob",
        blob.blobOid,
      ]);
      let materializedText: string;
      if (isSymlink) {
        const linkTarget = rawBlobRes.stdout.trim();
        if (bypass?.followGitSymlinksForTest === true) {
          const resolvedLinkPath = pathApi.resolve(input.workspaceRoot, linkTarget);
          materializedText = yield* fileSystem
            .readFileString(resolvedLinkPath)
            .pipe(Effect.orElseSucceed(() => `[git-symlink-unreadable -> ${linkTarget}]\n`));
        } else {
          // 19 §2 / ZCR-T32: materialize git symlink entries strictly as inert text; never follow on disk.
          materializedText = `[git-symlink -> ${linkTarget}]\n`;
        }
      } else {
        materializedText = rawBlobRes.stdout;
      }

      if (pathSecretReason !== null) {
        secretHits.push({ path: blob.path, kind: "path_glob", detail: pathSecretReason });
        if (input.secretScreenApproved !== true) {
          continue;
        }
      } else if (!isSymlink || bypass?.followGitSymlinksForTest === true) {
        const contentSecretReason = detectSecretContentPattern(materializedText);
        if (contentSecretReason !== null) {
          secretHits.push({
            path: blob.path,
            kind: "content_pattern",
            detail: contentSecretReason,
          });
          if (input.secretScreenApproved !== true) {
            continue;
          }
        }
      }

      const bytes = NodeBuffer.Buffer.byteLength(materializedText, "utf8");
      if (totalBytes + bytes > maxBytes) {
        return yield* new ReviewSnapshotError({
          operation: "disclosureBudget",
          detail: `Snapshot disclosure budget exceeded (${totalBytes + bytes} > ${maxBytes} bytes)`,
        });
      }
      totalBytes += bytes;

      const lineCount = Math.max(1, splitContentLines(materializedText).length);
      draftEntries.push({
        path: blob.path,
        blobOid: blob.blobOid,
        mode: blob.mode,
        bytes,
        lineCount,
        isSymlink,
        sha256: sha256Hex(materializedText),
      });
      filesByPath.set(blob.path, materializedText);

      if (isSymlink) {
        diffsByPath.set(blob.path, materializedText);
      } else if (baseOid !== null) {
        const fileDiffRes = yield* execGit("ReviewSnapshotBuilder.diffFile", input.workspaceRoot, [
          "diff",
          "--no-ext-diff",
          baseOid,
          headOid,
          "--",
          blob.path,
        ]);
        diffsByPath.set(blob.path, fileDiffRes.stdout);
      } else {
        diffsByPath.set(blob.path, materializedText);
      }
    }

    const { groups, excludedPaths, ruleConfigSha256 } = buildReviewRuleGroups({
      paths: draftEntries.map((e) => e.path),
      projectRuleConfigJson,
      continueMarkdownFiles,
    });

    const groupByPath = new Map<string, string>();
    for (const group of groups) {
      for (const groupPath of group.paths) {
        groupByPath.set(groupPath, group.groupId);
      }
    }

    const entries: Array<ReviewSnapshotManifestEntry> = [];
    for (const draft of draftEntries) {
      if (excludedPaths.has(draft.path)) {
        filesByPath.delete(draft.path);
        diffsByPath.delete(draft.path);
        totalBytes -= draft.bytes;
        continue;
      }
      const groupId = groupByPath.get(draft.path);
      entries.push({
        ...draft,
        ...(groupId !== undefined ? { ruleGroupId: groupId } : {}),
      });
    }

    const manifestWithoutDigest = {
      schema: "zain.review-manifest/v1" as const,
      snapshotId: input.snapshotId,
      projectId: input.projectId,
      baseOid,
      headOid,
      entries,
      groups: [...groups],
      ruleConfigSha256,
      secretHits,
      totalBytes,
    };
    const manifestSha256 = sha256Hex(JSON.stringify(manifestWithoutDigest));

    return {
      manifest: {
        ...manifestWithoutDigest,
        manifestSha256,
      },
      filesByPath,
      diffsByPath,
    };
  });

  return ReviewSnapshotBuilder.of({
    buildSnapshot,
  });
});

export const layer = Layer.effect(ReviewSnapshotBuilder, make);
