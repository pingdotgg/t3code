import {
  L3_PROJECT_FILE_NAME,
  type EnvironmentId,
  type L3ProjectFile,
  type L3ProjectFileScript,
} from "@l3tools/contracts";
import { parseL3ProjectFile } from "@l3tools/shared/l3ProjectFile";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<L3ProjectFileScript> = [];

export interface L3ProjectFileState {
  status: "loading" | "missing" | "invalid" | "valid";
  file: L3ProjectFile | null;
  scripts: ReadonlyArray<L3ProjectFileScript>;
  refresh: () => void;
}

export function useL3ProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): L3ProjectFileState {
  const query = useProjectFileQuery(environmentId, cwd ?? "", L3_PROJECT_FILE_NAME, cwd !== null);
  const contents = query.data && !query.data.truncated ? query.data.contents : null;
  const isPending = query.isPending;
  const refresh = query.refresh;
  if (contents === null) {
    return {
      status: isPending ? "loading" : "missing",
      file: null,
      scripts: NO_SCRIPTS,
      refresh,
    } as const;
  }
  const file = parseL3ProjectFile(contents);
  if (file === null) {
    return { status: "invalid", file: null, scripts: NO_SCRIPTS, refresh } as const;
  }
  return { status: "valid", file, scripts: file.scripts ?? NO_SCRIPTS, refresh } as const;
}
