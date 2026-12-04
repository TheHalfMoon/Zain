import { CoreApprovalStatusSchema, type ProviderApprovalDecision } from "@thehalfmoon/contracts";
import type { ThreadPendingApproval } from "@thehalfmoon/client-runtime/state/thread-requests";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";

import * as PrimaryEnvironmentHttpLayer from "../../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";
import { refreshCoreInbox } from "../inbox/coreInboxStore";
import { refreshPersistentCoreGrants } from "../settings/coreGrantsClient";

const decodeApprovalStatus = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CoreApprovalStatusSchema),
);

async function checkCoreApprovalStatus(): Promise<{
  readonly enrolled: boolean;
  readonly activeLevel?: string;
}> {
  try {
    const status = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.get(
          resolvePrimaryEnvironmentHttpUrl("/api/core/approval/status"),
        );
        if (response.status < 200 || response.status >= 300) {
          return null;
        }
        const body = yield* response.text;
        return yield* decodeApprovalStatus(body);
      }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin())),
    );
    return {
      enrolled: status?.enrolled ?? true,
      ...(status?.activeLevel !== undefined ? { activeLevel: status.activeLevel } : {}),
    };
  } catch {
    // Fail closed if enrollment status cannot be confirmed cleanly.
    return { enrolled: true };
  }
}

export type CoreCeremonyResolution =
  | {
      readonly ok: true;
      readonly approvedGrantId?: string;
      readonly approvedScopedGrantId?: string;
    }
  | {
      readonly ok: false;
      readonly errorMessage: string;
    };

export async function runCoreApprovalCeremonyIfNeeded(input: {
  readonly approval: Pick<
    ThreadPendingApproval,
    "coreProposalId" | "coreLogicalOperationId" | "coreProjectId"
  >;
  readonly decision: ProviderApprovalDecision;
}): Promise<CoreCeremonyResolution> {
  const { approval, decision } = input;
  const isGrantingDecision =
    decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways";
  if (
    !isGrantingDecision ||
    approval.coreProposalId === undefined ||
    typeof window === "undefined" ||
    window.desktopBridge?.openCoreApprovalCeremony === undefined
  ) {
    return { ok: true };
  }

  // Only invoke the Desktop WebAuthn/TOTP ceremony when Core approvals are enrolled; unenrolled
  // dev compatibility falls through to Server/Core mediation, which independently enforces `T3`.
  const approvalStatus = await checkCoreApprovalStatus();
  if (!approvalStatus.enrolled) {
    return { ok: true };
  }

  const ceremonyScope =
    decision === "accept"
      ? ("once" as const)
      : decision === "acceptAlways" &&
          (approvalStatus.activeLevel === "A1" || approvalStatus.activeLevel === "A2")
        ? ("persistent" as const)
        : ("session" as const);

  try {
    const ceremony = await window.desktopBridge.openCoreApprovalCeremony({
      opKind: "approve",
      ...(approval.coreProjectId ? { projectId: approval.coreProjectId } : {}),
      proposalId: approval.coreProposalId,
      ...(approval.coreLogicalOperationId
        ? { logicalOperationId: approval.coreLogicalOperationId }
        : {}),
      decision: "ALLOW",
      scope: ceremonyScope,
    });
    const approvedGrantId = ceremony.status?.grantId;
    const approvedScopedGrantId = ceremony.status?.scopedGrantId;
    if (
      ceremony.cancelled ||
      ceremony.error ||
      (approvedGrantId === undefined && approvedScopedGrantId === undefined)
    ) {
      return {
        ok: false,
        errorMessage: ceremony.error ?? "Trusted Core approval ceremony was cancelled.",
      };
    }
    if (ceremonyScope === "persistent") {
      void refreshPersistentCoreGrants();
    }
    return {
      ok: true,
      ...(approvedGrantId === undefined ? {} : { approvedGrantId }),
      ...(approvedScopedGrantId === undefined ? {} : { approvedScopedGrantId }),
    };
  } catch (error) {
    return {
      ok: false,
      errorMessage:
        error instanceof Error ? error.message : "Trusted Core approval ceremony failed.",
    };
  }
}

export function notifyCoreInboxAfterApprovalResolution(): void {
  void refreshCoreInbox();
}
