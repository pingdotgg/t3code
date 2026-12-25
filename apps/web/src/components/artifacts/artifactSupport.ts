import { useAtomValue } from "@effect/atom-react";
import { AuthFilesystemReadScope, AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { artifactEnvironment } from "~/state/artifacts";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";

/** A machine on an older version has no artifacts, and one shared read-only may not list them. */
export function useArtifactAccess(environmentId: EnvironmentId) {
  const capabilities = useServerConfigs().get(environmentId)?.environment.capabilities;
  const supported = capabilities?.artifacts === true;
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const mayShare = useAtomValue(artifactEnvironment.share.permissionAtom(environmentId));
  return {
    supported,
    canRead: supported && canRead,
    canEdit: supported && canRead && canWrite,
    canShare: supported && capabilities.artifactSharing === true && mayShare,
  };
}
