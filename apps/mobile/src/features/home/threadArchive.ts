import {
  threadRuntimeCanArchive,
  type ThreadRuntimeSummary,
} from "@l3tools/client-runtime/state/models";

export function threadCanArchive(runtime: ThreadRuntimeSummary | null | undefined): boolean {
  return threadRuntimeCanArchive(runtime);
}
