import {
  DesktopApprovalCeremonyRequestSchema,
  DesktopApprovalCeremonyResultSchema,
} from "@thehalfmoon/contracts";
import * as Effect from "effect/Effect";

import * as DesktopApprovalSurface from "../../approval/DesktopApprovalSurface.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const openCoreApprovalCeremony = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CORE_APPROVAL_CEREMONY_CHANNEL,
  payload: DesktopApprovalCeremonyRequestSchema,
  result: DesktopApprovalCeremonyResultSchema,
  handler: Effect.fn("desktop.ipc.approval.openCoreApprovalCeremony")(function* (request) {
    const surface = yield* DesktopApprovalSurface.DesktopApprovalSurface;
    return yield* surface.openCeremony(request);
  }),
});
