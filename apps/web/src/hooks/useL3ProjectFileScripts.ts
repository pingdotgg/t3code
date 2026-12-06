import {
  type EnvironmentId,
  type L3ProjectFile,
  type L3ProjectFileScript,
} from "@l3tools/contracts";
import { parseL3ProjectFile, PROJECT_FILE_READ_NAMES } from "@l3tools/shared/l3ProjectFile";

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
  const [primaryName, legacyName] = PROJECT_FILE_READ_NAMES;
  const primary = useProjectFileQuery(
    environmentId,
    cwd ?? "",
    primaryName,
    cwd !== null,
    undefined,
    { includeMissing: true },
  );
  const useLegacy = primary.data?.exists === false;
  const legacy = useProjectFileQuery(
    environmentId,
    cwd ?? "",
    legacyName,
    cwd !== null && useLegacy,
  );
  const query = useLegacy ? legacy : primary;
  const contents = query.data && !query.data.truncated ? query.data.contents : null;
  const isPending = primary.isPending || legacy.isPending;
  const refresh = () => {
    primary.refresh();
    if (useLegacy) legacy.refresh();
  };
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
