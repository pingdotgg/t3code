import type { EnvironmentId } from "@dume/contracts/baseSchemas";
import {
  DUME_PROJECT_FILE_NAME,
  type DumeProjectFile,
  type DumeProjectFileScript,
} from "@dume/contracts/dumeProjectFile";
import { parseDumeProjectFile } from "@dume/shared/dumeProjectFile";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<DumeProjectFileScript> = [];

export interface DumeProjectFileState {
  status: "loading" | "missing" | "invalid" | "valid";
  file: DumeProjectFile | null;
  scripts: ReadonlyArray<DumeProjectFileScript>;
  refresh: () => void;
}

export function useDumeProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): DumeProjectFileState {
  const query = useProjectFileQuery(environmentId, cwd ?? "", DUME_PROJECT_FILE_NAME, cwd !== null);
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
  const file = parseDumeProjectFile(contents);
  if (file === null) {
    return { status: "invalid", file: null, scripts: NO_SCRIPTS, refresh } as const;
  }
  return { status: "valid", file, scripts: file.scripts ?? NO_SCRIPTS, refresh } as const;
}
