import { useAtomValue } from "@effect/atom-react";
import {
  assetUrlStateFromResult,
  createAssetEnvironmentAtoms,
  createProjectFaviconUrlAtomFamily,
} from "@t3tools/client-runtime/state/assets";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentSession } from "./server.ts";

/** Signed URLs for a host's files and message attachments, as apps/mobile mints them. */
export const assetEnvironment = createAssetEnvironmentAtoms(connectionAtomRuntime);

/** A project's favicon URL, shared by every row that shows the project. */
export const projectFaviconUrlAtom = createProjectFaviconUrlAtomFamily({
  createUrl: assetEnvironment.createUrl,
  preparedConnection: environmentSession.preparedConnectionValueAtom,
});

/** A signed URL for `resource` on the environment, or null while it is minted or refused. */
export function useAssetUrl(environmentId: EnvironmentId, resource: AssetResource): string | null {
  const result = useAtomValue(assetEnvironment.createUrl({ environmentId, input: { resource } }));
  const connection = useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId));
  const state = assetUrlStateFromResult(
    result,
    connection._tag === "Some" ? connection.value.httpBaseUrl : null,
  );
  return state._tag === "Success" ? state.url : null;
}
