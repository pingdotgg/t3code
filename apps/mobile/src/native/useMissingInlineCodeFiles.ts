import { useAtomValue } from "@effect/atom-react";
import { hostPathInlineCodeSpans } from "@t3tools/client-runtime/state/projects";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type ThreadCheckpointSummary,
  withoutChangedFiles,
} from "@t3tools/client-runtime/state/thread-checkpoints";
import * as Atom from "effect/reactivity/Atom";

import { projectEnvironment } from "../state/projects";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { environmentThreadDetails } from "../state/threads";
import type { MarkdownFileThread } from "./SelectableMarkdownText.types";

const NO_CHECKPOINTS_ATOM = Atom.make<ReadonlyArray<ThreadCheckpointSummary>>([]).pipe(
  Atom.withLabel("mobile:missing-inline-code-files:no-checkpoints"),
);

/** The inline code in `markdown` that names files `environmentId` does not have. */
export function useMissingInlineCodeFiles(
  environmentId: EnvironmentId | null,
  markdown: string,
  thread?: MarkdownFileThread,
): ReadonlySet<string> {
  return useMissingSpans(environmentId, hostPathInlineCodeSpans(markdown), thread);
}

/** Apart from the scan above, which React Compiler does not cache across the hooks here. */
function useMissingSpans(
  environmentId: EnvironmentId | null,
  spans: ReadonlyArray<string>,
  thread: MarkdownFileThread | undefined,
): ReadonlySet<string> {
  const target = spans.length > 0 ? environmentId : null;
  const canRead = useEnvironmentScope(target, AuthFilesystemReadScope);
  const homeDirectory = useAtomValue(
    serverEnvironment.configValueAtom(target),
    (config) => config?.homeDirectory,
  );
  const windowsDrivePaths = useAtomValue(
    serverEnvironment.configValueAtom(target),
    (config) => config?.environment.capabilities.windowsDrivePaths,
  );
  const missing = useAtomValue(
    projectEnvironment.missingInlineCodeFiles(
      target !== null && canRead
        ? {
            environmentId: target,
            threadId: thread?.ref.threadId,
            homeDirectory,
            windowsDrivePaths,
            spans,
          }
        : null,
    ),
  );
  const checkpoints = useAtomValue(
    missing.size > 0 && thread
      ? environmentThreadDetails.checkpointSummariesAtom(thread.ref)
      : NO_CHECKPOINTS_ATOM,
  );
  return withoutChangedFiles(missing, checkpoints, {
    cwd: thread?.workspaceRoot ?? undefined,
    homeDirectory,
    windowsDrivePaths,
  });
}
