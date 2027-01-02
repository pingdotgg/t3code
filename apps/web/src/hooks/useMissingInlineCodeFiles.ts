import { useAtomValue } from "@effect/atom-react";
import { withoutChangedFiles } from "@t3tools/client-runtime/state/thread-checkpoints";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { use } from "react";

import { useThreadCheckpointSummaries } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentScope } from "../state/session";
import { FileMetadataThreadContext } from "./FileMetadataThreadProvider";

function parseMissingFiles(key: string): ReadonlySet<string> {
  return new Set(JSON.parse(key) as string[]);
}

/**
 * The inline code that names files the environment does not have. It takes ChatMarkdown's file link
 * key, not the maps made from it: a hook reading those stops React Compiler from caching them.
 */
export function useMissingInlineCodeFiles(input: {
  readonly fileLinksKey: string;
  readonly environmentId: EnvironmentId | null;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly cwd: string | undefined;
  readonly homeDirectory: string | undefined;
  readonly windowsDrivePaths: boolean | undefined;
}): ReadonlySet<string> {
  const { fileLinksKey, environmentId, threadRef, cwd, homeDirectory, windowsDrivePaths } = input;
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const metadataThread = use(FileMetadataThreadContext);
  const threadId =
    metadataThread?.environmentId === environmentId ? metadataThread.threadId : undefined;
  const missing = useAtomValue(
    projectEnvironment.missingInlineCodeFiles(
      environmentId !== null && canRead
        ? {
            environmentId,
            threadId,
            cwd,
            homeDirectory,
            windowsDrivePaths,
            spans: (JSON.parse(fileLinksKey) as [string[], string[]])[1],
          }
        : null,
    ),
  );
  const checkpoints = useThreadCheckpointSummaries(missing.size > 0 ? (threadRef ?? null) : null);
  // A template literal marks the key as a string, so React Compiler keeps one set while it is equal.
  // Without it, each path a streamed reply adds would render every block again.
  // oxlint-disable-next-line typescript/no-unnecessary-template-expression -- Keep the key a primitive for React Compiler.
  const key = `${JSON.stringify([...withoutChangedFiles(missing, checkpoints, { cwd, homeDirectory, windowsDrivePaths })])}`;
  return parseMissingFiles(key);
}
