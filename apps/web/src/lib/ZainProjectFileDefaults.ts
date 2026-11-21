import {
  ZAIN_PROJECT_FILE_NAME,
  type EnvironmentId,
  type ZainProjectFile,
} from "@thehalfmoon/contracts";
import { parseZainProjectFile } from "@thehalfmoon/shared/zainProjectFile";
import { executeAtomQuery } from "@thehalfmoon/client-runtime/state/runtime";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

export async function readZainProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): Promise<ZainProjectFile | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    getProjectFileQueryAtom(environmentId, workspaceRoot, ZAIN_PROJECT_FILE_NAME),
    { reportDefect: false, reportFailure: false },
  );
  const data = resolveProjectFileQueryData(
    environmentId,
    workspaceRoot,
    ZAIN_PROJECT_FILE_NAME,
    result._tag === "Success" ? result.value : null,
  );
  if (data === null || data.exists === false || data.truncated) return null;
  return parseZainProjectFile(data.contents);
}
