import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { spacesEnvironment } from "~/state/spaces";
import type { SpaceBookmarkPreview } from "./bookmarkPreview";

function previewRunner(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): SpaceBookmarkPreview {
  return async (url) => {
    const result = await runAtomCommand(
      registry,
      spacesEnvironment.previewBookmark,
      { environmentId, input: { environmentId, url } },
      { reportFailure: false },
    );
    return result._tag === "Success" ? result.value : null;
  };
}

/** The editor's preview call, or undefined where the server or the viewer's scope rules it out. */
export function useBookmarkPreview(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  supported: boolean,
): SpaceBookmarkPreview | undefined {
  const permitted = useAtomValue(spacesEnvironment.previewBookmark.permissionAtom(environmentId));
  return supported && permitted ? previewRunner(registry, environmentId) : undefined;
}
