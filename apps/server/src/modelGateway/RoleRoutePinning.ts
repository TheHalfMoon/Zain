import type { RolePinVerifyInput, RolePinVerifyResult } from "@thehalfmoon/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { CoreBridgeError } from "../coreBridge/CoreBridge.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";

export class Pol03ViolationError extends Schema.TaggedError<Pol03ViolationError>()(
  "Pol03ViolationError",
  {
    projectId: Schema.String,
    reasonCode: Schema.String,
    message: Schema.String,
  },
) {}

export const isPol03ViolationError = Schema.is(Pol03ViolationError);

export interface Pol03BypassFlags {
  readonly skipPol03CheckForTest?: boolean | undefined;
}

export class RoleRoutePinningBypassService extends Context.Service<
  RoleRoutePinningBypassService,
  Pol03BypassFlags
>()("zain/modelGateway/RoleRoutePinning/RoleRoutePinningBypassService") {
  static readonly strictLayer = Layer.succeed(RoleRoutePinningBypassService, {});
}

const GEO_PREFIXES = ["us.", "eu.", "ap.", "ca.", "sa.", "me.", "af.", "global."] as const;
const VENDOR_PREFIXES = [
  "anthropic.",
  "amazon.",
  "meta.",
  "mistral.",
  "deepseek.",
  "openai.",
  "google.",
  "cohere.",
  "ai21.",
  "xai.",
  "azure.",
  "qwen.",
  "nvidia.",
  "alibaba.",
] as const;

function stripTrailingDateSuffixTs(s: string): string {
  if (/-[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(s) && s.length > 11) {
    return s.slice(0, -11);
  }
  if (/-(?:19|20)[0-9]{6}$/.test(s) && s.length > 9) {
    return s.slice(0, -9);
  }
  return s;
}

export function canonicalizeModelSlugTs(raw: string): string {
  let s = raw.trim().toLowerCase().replace(/\/+$/, "");
  const slashIdx = s.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx + 1 < s.length) {
    s = s.slice(slashIdx + 1);
  }
  const atIdx = s.lastIndexOf("@");
  if (atIdx > 0) {
    const rev = s.slice(atIdx + 1);
    if (rev === "latest" || /^[0-9-]+$/.test(rev)) {
      s = s.slice(0, atIdx);
    }
  }
  const colonIdx = s.lastIndexOf(":");
  if (colonIdx > 0) {
    const rev = s.slice(colonIdx + 1);
    if (rev === "latest" || /^[0-9]+$/.test(rev)) {
      s = s.slice(0, colonIdx);
    }
  }
  for (const geo of GEO_PREFIXES) {
    if (s.startsWith(geo)) {
      const afterGeo = s.slice(geo.length);
      if (VENDOR_PREFIXES.some((vendor) => afterGeo.startsWith(vendor))) {
        s = afterGeo;
        break;
      }
    }
  }
  for (const vendor of VENDOR_PREFIXES) {
    if (s.startsWith(vendor) && s.length > vendor.length) {
      s = s.slice(vendor.length);
      break;
    }
  }
  s = stripTrailingDateSuffixTs(s);
  const vMatch = /-v([0-9]+)$/.exec(s);
  if (vMatch) {
    const base = s.slice(0, s.length - vMatch[0].length);
    if (base.includes("-")) {
      s = base;
    }
  }
  s = stripTrailingDateSuffixTs(s);
  return s.replace(/(\d)\.(?=\d)/g, "$1-");
}

export interface RoleRouteCandidate {
  readonly routeId: string;
  readonly providerFamily: string;
  readonly modelId: string;
  readonly endpointUrl?: string | undefined;
  readonly accountRef?: string | undefined;
}

export interface EnforceRoleIndependenceInput {
  readonly projectId: string;
  readonly builder?: RoleRouteCandidate | undefined;
  readonly reviewer?: RoleRouteCandidate | undefined;
}

function normalizeOptionalEndpoint(raw?: string | null): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim().replace(/\/+$/, "").toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function inlineCandidateConflictsWithPin(
  candidate: RoleRouteCandidate,
  pin: {
    readonly routeId: string;
    readonly providerFamily: string;
    readonly canonicalModel: string;
    readonly endpointUrl?: string | null | undefined;
    readonly accountRef?: string | null | undefined;
  },
): string | null {
  if (candidate.routeId.trim().toLowerCase() !== pin.routeId.trim().toLowerCase()) {
    return `routeId '${candidate.routeId}' != stored '${pin.routeId}'`;
  }
  if (candidate.providerFamily.trim().toLowerCase() !== pin.providerFamily.trim().toLowerCase()) {
    return `providerFamily '${candidate.providerFamily}' != stored '${pin.providerFamily}'`;
  }
  const candidateCanonical = canonicalizeModelSlugTs(candidate.modelId);
  if (candidateCanonical !== pin.canonicalModel) {
    return `model '${candidateCanonical}' != stored '${pin.canonicalModel}'`;
  }
  const pinEp = normalizeOptionalEndpoint(pin.endpointUrl);
  const candEp = normalizeOptionalEndpoint(candidate.endpointUrl);
  if (pinEp !== null && candEp !== null && candEp !== pinEp) {
    return `endpointUrl '${candEp}' != stored '${pinEp}'`;
  }
  const pinAcct = (pin.accountRef ?? "").trim().toLowerCase();
  const candAcct = (candidate.accountRef ?? "").trim().toLowerCase();
  if (pinAcct.length > 0 && candAcct.length > 0 && candAcct !== pinAcct) {
    return `accountRef '${candAcct}' != stored '${pinAcct}'`;
  }
  return null;
}

export const enforceReviewerBuilderIndependence = Effect.fn(
  "RoleRoutePinning.enforceReviewerBuilderIndependence",
)(function* (
  input: EnforceRoleIndependenceInput,
): Effect.fn.Return<RolePinVerifyResult, Pol03ViolationError | CoreBridgeError, CoreBridgeService> {
  const maybeBypass = yield* Effect.serviceOption(RoleRoutePinningBypassService);
  if (Option.isSome(maybeBypass) && maybeBypass.value.skipPol03CheckForTest === true) {
    return {
      projectId: input.projectId,
      independent: true,
      reasonCode: "POL03_TEST_BYPASS",
      detail: "POL-03 check skipped via explicit RoleRoutePinningBypassService test control",
      fencingEpoch: 0,
    };
  }

  const bridge = yield* CoreBridgeService;
  const pinList = yield* bridge.listRolePins({ projectId: input.projectId });
  const storedBuilder = pinList.pins.find((p) => p.role === "builder");
  const storedReviewer = pinList.pins.find((p) => p.role === "reviewer");

  // [P0]-2: Stored Core role pins must never be shadowed by caller-supplied inline candidates.
  if (storedBuilder !== undefined && input.builder !== undefined) {
    const mismatch = inlineCandidateConflictsWithPin(input.builder, storedBuilder);
    if (mismatch !== null) {
      return yield* new Pol03ViolationError({
        projectId: input.projectId,
        reasonCode: "POL03_ROLE_PIN_MISMATCH",
        message: `Inline builder candidate conflicts with stored Core builder role pin (${mismatch})`,
      });
    }
  }
  if (storedReviewer !== undefined && input.reviewer !== undefined) {
    const mismatch = inlineCandidateConflictsWithPin(input.reviewer, storedReviewer);
    if (mismatch !== null) {
      return yield* new Pol03ViolationError({
        projectId: input.projectId,
        reasonCode: "POL03_ROLE_PIN_MISMATCH",
        message: `Inline reviewer candidate conflicts with stored Core reviewer role pin (${mismatch})`,
      });
    }
  }

  const verifyPayload: RolePinVerifyInput = {
    projectId: input.projectId,
    ...(storedBuilder === undefined && input.builder !== undefined
      ? {
          builderRouteId: input.builder.routeId,
          builderProviderFamily: input.builder.providerFamily,
          builderModelId: input.builder.modelId,
          ...(input.builder.endpointUrl !== undefined
            ? { builderEndpointUrl: input.builder.endpointUrl }
            : {}),
          ...(input.builder.accountRef !== undefined
            ? { builderAccountRef: input.builder.accountRef }
            : {}),
        }
      : {}),
    ...(storedReviewer === undefined && input.reviewer !== undefined
      ? {
          reviewerRouteId: input.reviewer.routeId,
          reviewerProviderFamily: input.reviewer.providerFamily,
          reviewerModelId: input.reviewer.modelId,
          ...(input.reviewer.endpointUrl !== undefined
            ? { reviewerEndpointUrl: input.reviewer.endpointUrl }
            : {}),
          ...(input.reviewer.accountRef !== undefined
            ? { reviewerAccountRef: input.reviewer.accountRef }
            : {}),
        }
      : {}),
  };

  const result = yield* bridge.verifyRoleIndependence(verifyPayload);
  if (!result.independent) {
    return yield* new Pol03ViolationError({
      projectId: input.projectId,
      reasonCode: result.reasonCode,
      message: result.detail,
    });
  }

  if (result.builderPin !== undefined && result.reviewerPin !== undefined) {
    const bRoute = result.builderPin.routeId.trim().toLowerCase();
    const rRoute = result.reviewerPin.routeId.trim().toLowerCase();
    if (bRoute === rRoute) {
      return yield* new Pol03ViolationError({
        projectId: input.projectId,
        reasonCode: "POL03_SAME_ROUTE_ID",
        message: `Reviewer route \`${result.reviewerPin.routeId}\` matches builder route \`${result.builderPin.routeId}\``,
      });
    }
    const bCanon = canonicalizeModelSlugTs(result.builderPin.modelId);
    const rCanon = canonicalizeModelSlugTs(result.reviewerPin.modelId);
    if (bCanon === rCanon) {
      return yield* new Pol03ViolationError({
        projectId: input.projectId,
        reasonCode: "POL03_SAME_MODEL_ACROSS_ACCOUNTS",
        message: `Reviewer model \`${rCanon}\` matches builder model \`${bCanon}\``,
      });
    }
  }

  return result;
});
