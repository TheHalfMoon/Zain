import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

/**
 * Deterministic test-only mutation controls for Zain Code Review (`K-04` / `K-08` / `ZCR-*`).
 * Zero production layers override these flags.
 */
export interface CodeReviewBypassFlags {
  readonly skipReviewerRouteCheckForTest?: boolean | undefined;
  readonly skipPathAndRangeValidationForTest?: boolean | undefined;
  readonly autoConfirmAgentDismissalsForTest?: boolean | undefined;
  readonly allowUnmanifestedRepoReadsForTest?: boolean | undefined;
  readonly allowBuiltinToolsInReviewerForTest?: boolean | undefined;
  readonly passAmbientHomeToReviewerForTest?: boolean | undefined;
  readonly followGitSymlinksForTest?: boolean | undefined;
  readonly allowDirectCloudReviewWithoutProxyForTest?: boolean | undefined;
}

export class CodeReviewBypassService extends Context.Service<
  CodeReviewBypassService,
  CodeReviewBypassFlags
>()("zain/review/CodeReviewBypassService") {
  static readonly strictLayer = Layer.succeed(CodeReviewBypassService, {});

  static readonly layerTest = (
    flags: CodeReviewBypassFlags,
  ): Layer.Layer<CodeReviewBypassService> => Layer.succeed(CodeReviewBypassService, flags);
}
