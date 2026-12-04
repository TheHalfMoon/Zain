import type {
  CodeReviewFinding,
  CodeReviewRunRecord,
  CodeReviewSeverity,
} from "@thehalfmoon/contracts";

function toSarifLevel(severity: CodeReviewSeverity): "error" | "warning" | "note" {
  switch (severity) {
    case "critical":
    case "high":
      return "error";
    case "medium":
      return "warning";
    case "low":
      return "note";
  }
}

export interface CodeReviewSarifLog {
  readonly $schema: "https://json.schemastore.org/sarif-2.1.0.json";
  readonly version: "2.1.0";
  readonly runs: ReadonlyArray<{
    readonly tool: {
      readonly driver: {
        readonly name: "zain-code-review";
        readonly informationUri: "https://zain.halfmoon.dev";
        readonly semanticVersion: string;
        readonly rules: ReadonlyArray<{
          readonly id: string;
          readonly name: string;
          readonly shortDescription: { readonly text: string };
        }>;
      };
    };
    readonly invocations: ReadonlyArray<{
      readonly executionSuccessful: boolean;
      readonly properties: {
        readonly runId: string;
        readonly mode: string;
        readonly status: string;
        readonly manifestSha256: string;
      };
    }>;
    readonly results: ReadonlyArray<{
      readonly ruleId: string;
      readonly level: "error" | "warning" | "note";
      readonly message: { readonly text: string };
      readonly partialFingerprints: {
        readonly primaryLocationLineHash: string;
      };
      readonly locations: ReadonlyArray<{
        readonly physicalLocation: {
          readonly artifactLocation: { readonly uri: string };
          readonly region: {
            readonly startLine: number;
            readonly endLine: number;
          };
        };
      }>;
    }>;
  }>;
}

export function toCodeReviewSarifLog(
  run: CodeReviewRunRecord,
  findings: ReadonlyArray<CodeReviewFinding>,
): CodeReviewSarifLog {
  const seenRuleIds = new Set<string>();
  const rules: Array<{
    readonly id: string;
    readonly name: string;
    readonly shortDescription: { readonly text: string };
  }> = [];

  const results = findings.map((finding) => {
    const ruleId = `zain-code-review/${finding.category}`;
    if (!seenRuleIds.has(ruleId)) {
      seenRuleIds.add(ruleId);
      rules.push({
        id: ruleId,
        name: `ZainCodeReview.${finding.category}`,
        shortDescription: { text: `Zain Code Review (${finding.category})` },
      });
    }
    return {
      ruleId,
      level: toSarifLevel(finding.severity),
      message: { text: finding.content },
      partialFingerprints: {
        primaryLocationLineHash: finding.fingerprint,
      },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: finding.path },
            region: {
              startLine: finding.startLine,
              endLine: finding.endLine,
            },
          },
        },
      ],
    };
  });

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "zain-code-review",
            informationUri: "https://zain.halfmoon.dev",
            semanticVersion: "1.0.0",
            rules,
          },
        },
        invocations: [
          {
            executionSuccessful: run.status === "complete" || run.status === "partial",
            properties: {
              runId: run.runId,
              mode: run.mode,
              status: run.status,
              manifestSha256: run.manifest.manifestSha256,
            },
          },
        ],
        results,
      },
    ],
  };
}
