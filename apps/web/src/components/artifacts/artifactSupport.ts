import { AuthFilesystemReadScope, AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useServerConfigs } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";

/** A machine on an older version has no artifacts, and one shared read-only may not list them. */
export function useArtifactAccess(environmentId: EnvironmentId) {
  const supported =
    useServerConfigs().get(environmentId)?.environment.capabilities.artifacts === true;
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  return { supported, canRead: supported && canRead, canEdit: supported && canRead && canWrite };
}
