import { offerToReplaceEnvironment as offerReplacement } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts";
import { getMessages } from "gt-react";

import { requestConfirmDialog } from "../confirmDialog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentCatalog } from "./catalog";

/** Asks whether the environment just paired replaces the old install at its address. */
export async function offerToReplaceEnvironment(environmentId: EnvironmentId): Promise<void> {
  await offerReplacement(
    appAtomRegistry,
    environmentCatalog,
    environmentId,
    async ({ title, message }) =>
      (await requestConfirmDialog(`${title}\n${message}`, { variant: "destructive" })) ?? false,
    await getMessages(),
  );
}
