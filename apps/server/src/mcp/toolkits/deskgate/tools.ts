import { makeDeskGateToolkit } from "@thehalfmoon/deskgate";

import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const ServerDeskGateToolkit = makeDeskGateToolkit(McpInvocationContext.McpInvocationContext);
