import type { EnvironmentId, L3ProjectFile, ProjectReadFileResult } from "@l3tools/contracts";
import { parseL3ProjectFile, PROJECT_FILE_READ_NAMES } from "@l3tools/shared/l3ProjectFile";
import { executeAtomQuery } from "@l3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

function toL3ProjectFile(data: ProjectReadFileResult | null): L3ProjectFile | null {
  if (data === null || data.exists === false || data.truncated) return null;
  return parseL3ProjectFile(data.contents);
}

// Matches the destination read bound used when a draft changes project or machine.
const REFRESH_WAIT_MS = 5_000;

export async function readL3ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<L3ProjectFile | null> {
  const refreshWait = AbortSignal.timeout(REFRESH_WAIT_MS);
  for (const name of PROJECT_FILE_READ_NAMES) {
    const query = getProjectFileQueryAtom(environmentId, workspaceRoot, name);
    // A refresh that fails, or stalls on a reconnecting host, keeps the last file read.
    const lastRead = Option.getOrNull(AsyncResult.value(appAtomRegistry.get(query)));
    const result = await executeAtomQuery(appAtomRegistry, query, {
      reportDefect: false,
      reportFailure: false,
      signal:
        lastRead === null
          ? signal
          : AbortSignal.any(signal ? [signal, refreshWait] : [refreshWait]),
    });
    const data = resolveProjectFileQueryData(
      environmentId,
      workspaceRoot,
      name,
      result._tag === "Success" ? result.value : lastRead,
    );
    if (data?.exists !== false) return toL3ProjectFile(data);
  }
  return null;
}

/** The settled project file, or `undefined` while it loads or refreshes. */
export function peekL3ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): L3ProjectFile | null | undefined {
  for (const name of PROJECT_FILE_READ_NAMES) {
    const result = appAtomRegistry.get(getProjectFileQueryAtom(environmentId, workspaceRoot, name));
    if (!AsyncResult.isSuccess(result) || result.waiting) return undefined;
    const data = resolveProjectFileQueryData(environmentId, workspaceRoot, name, result.value);
    if (data?.exists !== false) return toL3ProjectFile(data);
  }
  return null;
}
