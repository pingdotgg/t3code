import { useAtomValue } from "@effect/atom-react";
import {
  applyPendingModelPicks,
  pendingModelPicksAtom,
  saveModelPick,
} from "@t3tools/client-runtime/pending-model-picks";

import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";

/** The targets with the models just picked for them. */
export const useModelPickTargets = (targets: readonly ScopedMobileSettingsTarget[]) =>
  applyPendingModelPicks(targets, useAtomValue(pendingModelPicksAtom));

/** Shows a picked model at once, and takes it back if the save fails. */
export const savePickedModel = (
  input: Omit<Parameters<typeof saveModelPick>[0], "registry" | "readSettings">,
) =>
  saveModelPick({
    ...input,
    registry: appAtomRegistry,
    readSettings: (environmentId) =>
      appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
  });
