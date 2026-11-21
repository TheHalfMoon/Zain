import {
  ZAIN_PROJECT_FILE_NAME,
  type EnvironmentId,
  type ZainProjectFile,
  type ZainProjectFileScript,
} from "@thehalfmoon/contracts";
import { parseZainProjectFile } from "@thehalfmoon/shared/zainProjectFile";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<ZainProjectFileScript> = [];

export interface ZainProjectFileState {
  status: "loading" | "missing" | "invalid" | "valid";
  file: ZainProjectFile | null;
  scripts: ReadonlyArray<ZainProjectFileScript>;
}

export function useZainProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): ZainProjectFileState {
  const query = useProjectFileQuery(environmentId, cwd ?? "", ZAIN_PROJECT_FILE_NAME, cwd !== null);
  const contents = query.data && !query.data.truncated ? query.data.contents : null;
  const isPending = query.isPending;
  if (contents === null) {
    return {
      status: isPending ? "loading" : "missing",
      file: null,
      scripts: NO_SCRIPTS,
    } as const;
  }
  const file = parseZainProjectFile(contents);
  if (file === null) {
    return { status: "invalid", file: null, scripts: NO_SCRIPTS } as const;
  }
  return { status: "valid", file, scripts: file.scripts ?? NO_SCRIPTS } as const;
}

export function useZainProjectFileScripts(
  environmentId: EnvironmentId,
  cwd: string | null,
): ReadonlyArray<ZainProjectFileScript> {
  return useZainProjectFileState(environmentId, cwd).scripts;
}
