import { useAtomValue } from "@effect/atom-react";
import { hostPathInlineCodeSpans } from "@t3tools/client-runtime/state/projects";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { projectEnvironment } from "../state/projects";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";

/** The inline code in `markdown` that names files `environmentId` does not have. */
export function useMissingInlineCodeFiles(
  environmentId: EnvironmentId | null,
  markdown: string,
): ReadonlySet<string> {
  const spans = hostPathInlineCodeSpans(markdown);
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
  return useAtomValue(
    projectEnvironment.missingInlineCodeFiles(
      target !== null && canRead
        ? { environmentId: target, homeDirectory, windowsDrivePaths, spans }
        : null,
    ),
  );
}
