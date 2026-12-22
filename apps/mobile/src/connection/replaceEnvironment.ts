import { offerToReplaceEnvironment as offerReplacement } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentCatalog } from "./catalog";

/** Asks whether the environment just paired replaces the old install at its address. */
export async function offerToReplaceEnvironment(environmentId: EnvironmentId): Promise<void> {
  const m = await getMessages();
  await offerReplacement(
    appAtomRegistry,
    environmentCatalog,
    environmentId,
    ({ title, message }) =>
      new Promise((resolve) => {
        void Dialog.confirm({
          title,
          message,
          cancelText: m(msg("Keep it")),
          confirmText: m(msg("Replace")),
          destructive: true,
          onConfirm: () => resolve(true),
          onCancel: () => resolve(false),
        });
      }),
    m,
  );
}
