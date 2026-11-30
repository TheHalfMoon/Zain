// @effect-diagnostics nodeBuiltinImport:off -- process boundary uses node child_process until ProcessHost (C-25).
import * as NodeCrypto from "node:crypto";

import { EffectSpikeClient } from "./EffectSpikeClient.ts";
import { CoreBridgeError } from "./CoreBridge.ts";

export type MediatedAcpFsWriteInput = {
  readonly client: EffectSpikeClient;
  readonly logicalOperationId: string;
  readonly exactTarget: string;
  readonly contents: string | Uint8Array;
  readonly principal: string;
  /** Perform the actual filesystem write after dispatch; throw to report NOT_APPLIED / failed. */
  readonly performWrite: () => Promise<void>;
};

export type MediatedAcpFsWriteResult = {
  readonly grantId: string;
  readonly dispatchId: string;
  readonly outcome: string;
  readonly inputDigest: string;
};

export type MediatedCodexApprovalInput = {
  readonly client: EffectSpikeClient;
  readonly logicalOperationId: string;
  readonly exactTarget: string;
  readonly principal: string;
  /** Human/Core decision already obtained at A2 level for this spike. */
  readonly approved: boolean;
};

/**
 * S3 spike mediation: propose → dispatch → write → report through Trusted Core.
 * Fail-closed if Core refuses or IPC fails. Write runs only after durable dispatch.
 */
export const mediateAcpFsWrite = async (
  input: MediatedAcpFsWriteInput,
): Promise<MediatedAcpFsWriteResult> => {
  const bytes =
    typeof input.contents === "string"
      ? Buffer.from(input.contents, "utf8")
      : Buffer.from(input.contents);
  const inputDigest = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  const proposed = await input.client.proposeAcpFsWrite({
    logicalOperationId: input.logicalOperationId,
    exactTarget: input.exactTarget,
    inputDigest,
    principal: input.principal,
  });
  if (proposed.decision !== "ALLOW" || typeof proposed.grant_id !== "string") {
    throw new CoreBridgeError(
      "unauthorized_operation",
      `Core denied ACP fs/write for ${input.exactTarget}`,
    );
  }
  const dispatched = await input.client.dispatch({
    grantId: proposed.grant_id,
    executionIdentity: `acp-fs-write:${input.logicalOperationId}`,
  });
  if (typeof dispatched.dispatch_id !== "string") {
    throw new CoreBridgeError("malformed_response", "dispatch missing dispatch_id");
  }
  try {
    await input.performWrite();
  } catch (error) {
    await input.client.report({
      dispatchId: dispatched.dispatch_id,
      outcome: "FAILED_WITHOUT_EFFECT_PROVEN",
    });
    throw error;
  }
  const reported = await input.client.report({
    dispatchId: dispatched.dispatch_id,
    outcome: "CONFIRMED_APPLIED",
    postconditionDigest: inputDigest,
  });
  return {
    grantId: proposed.grant_id,
    dispatchId: dispatched.dispatch_id,
    outcome: String(reported.outcome),
    inputDigest,
  };
};

/**
 * S2 spike mediation for Codex exec approval: Core records ALLOW/DENY + dispatch/report.
 * Does not execute the shell command — records the approval decision under Core authority.
 */
export const mediateCodexExecApproval = async (
  input: MediatedCodexApprovalInput,
): Promise<{ readonly grantId: string | null; readonly decision: string }> => {
  const inputDigest = NodeCrypto.createHash("sha256")
    .update(input.exactTarget, "utf8")
    .digest("hex");
  const proposed = await input.client.proposeCodexExecApproval({
    logicalOperationId: input.logicalOperationId,
    exactTarget: input.exactTarget,
    inputDigest,
    principal: input.principal,
    approved: input.approved,
  });
  const decision = String(proposed.decision);
  if (!input.approved || decision !== "ALLOW" || typeof proposed.grant_id !== "string") {
    return { grantId: null, decision: input.approved ? decision : "DENY" };
  }
  const dispatched = await input.client.dispatch({
    grantId: proposed.grant_id,
    executionIdentity: `codex-exec-approval:${input.logicalOperationId}`,
  });
  await input.client.report({
    dispatchId: String(dispatched.dispatch_id),
    outcome: "CONFIRMED_APPLIED",
    postconditionDigest: inputDigest,
  });
  return { grantId: proposed.grant_id, decision: "ALLOW" };
};
