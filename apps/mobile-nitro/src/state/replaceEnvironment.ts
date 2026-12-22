import { offerToReplaceEnvironment as offerReplacement } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import { showAlert } from "../ui/uikit.ts";
import { environmentCatalog } from "./environmentCatalog.ts";
import { appAtomRegistry } from "./registry.ts";

/** Asks whether the environment just paired replaces the old install at its address. */
export function offerToReplaceEnvironment(environmentId: EnvironmentId): Promise<void> {
  return offerReplacement(
    appAtomRegistry,
    environmentCatalog,
    environmentId,
    async ({ title, message }) =>
      (await showAlert(title, message, [
        { title: m(msg("Keep it")), style: "cancel" },
        { title: m(msg("Replace")), style: "destructive" },
      ])) === 1,
    m,
  );
}
