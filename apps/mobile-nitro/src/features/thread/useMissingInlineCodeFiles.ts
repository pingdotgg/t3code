import { useAtomValue } from "@effect/atom-react";
import { hostPathInlineCodeSpans } from "@t3tools/client-runtime/state/projects";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import { withoutChangedFiles } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useMemo } from "react";

import { projectEnvironment } from "../../state/projects.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";

/** The inline code in `markdown` that names files the host of `threadRef` does not have. */
export function useMissingInlineCodeFiles(
  threadRef: ScopedThreadRef,
  markdown: string,
  workspaceRoot: string | null,
): ReadonlySet<string> {
  const spans = useMemo(() => hostPathInlineCodeSpans(markdown), [markdown]);
  const target = spans.length > 0 ? threadRef.environmentId : null;
  const canRead = useEnvironmentScope(target, AuthFilesystemReadScope);
  const homeDirectory = useAtomValue(
    serverEnvironment.configValueAtom(target),
    (config) => config?.homeDirectory,
  );
  const windowsDrivePaths = useAtomValue(
    serverEnvironment.configValueAtom(target),
    (config) => config?.environment.capabilities.windowsDrivePaths,
  );
  const missingAtom = useMemo(
    () =>
      projectEnvironment.missingInlineCodeFiles(
        target !== null && canRead
          ? {
              environmentId: target,
              threadId: threadRef.threadId,
              homeDirectory,
              windowsDrivePaths,
              spans,
            }
          : null,
      ),
    [target, canRead, threadRef.threadId, homeDirectory, windowsDrivePaths, spans],
  );
  const missing = useAtomValue(missingAtom);
  const checkpoints = useOptionalAtomValue(
    missing.size > 0 ? environmentThreadDetails.checkpointSummariesAtom(threadRef) : null,
  );
  return useMemo(
    () =>
      withoutChangedFiles(missing, checkpoints ?? [], {
        cwd: workspaceRoot ?? undefined,
        homeDirectory,
        windowsDrivePaths,
      }),
    [missing, checkpoints, workspaceRoot, homeDirectory, windowsDrivePaths],
  );
}
