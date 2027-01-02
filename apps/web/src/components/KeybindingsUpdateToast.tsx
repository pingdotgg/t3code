import { KEYBINDING_ISSUES_ANCHOR_ID } from "@t3tools/client-runtime/keybinding-issues";
import type { ServerConfigIssue } from "@t3tools/contracts/server";
import { getMessages, msg } from "gt-react";

import type { AppRouter } from "../router";
import { appAtomRegistry, subscribeAtomChanges } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { primaryServerConfigAtom, primaryServerConfigEventAtom } from "../state/server";
import { KeybindingsConfigWarning } from "./KeybindingsConfigWarning";
import { createKeybindingsUpdateToastController } from "./KeybindingsUpdateToast.logic";
import { stackedThreadToast, toastManager } from "./ui/toast";

export function startKeybindingsUpdateToasts(router: AppRouter): () => void {
  const controller = createKeybindingsUpdateToastController();
  let toastId: string | null = null;
  let latest: ReadonlyArray<ServerConfigIssue> = [];
  const close = () => {
    if (toastId !== null) toastManager.close(toastId);
    toastId = null;
  };

  return subscribeAtomChanges(primaryServerConfigEventAtom, async (event) => {
    const decision = controller.handle(event);
    if (!decision) return;
    if (decision._tag === "Close") {
      latest = [];
      close();
      return;
    }

    const { issues } = decision;
    latest = issues;
    const m = await getMessages();
    if (latest !== issues) return;
    close();
    const serverConfig = appAtomRegistry.get(primaryServerConfigAtom);
    const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
    toastId = toastManager.add(
      stackedThreadToast({
        type: "warning",
        timeout: 0,
        data: { dismissAfterVisibleMs: 15_000 },
        title: issues.some((issue) => issue.kind === "keybindings.malformed-config")
          ? m(msg("Couldn’t read your keybindings"))
          : m(msg("Some keybindings were ignored")),
        description: (
          <KeybindingsConfigWarning
            issues={issues}
            environmentId={environmentId}
            configPath={serverConfig?.keybindingsConfigPath ?? null}
            availableEditors={serverConfig?.availableEditors ?? []}
            onShowInSettings={() => {
              close();
              void router.navigate({
                to: "/settings/keybindings",
                search: environmentId ? { machine: environmentId } : {},
                hash: KEYBINDING_ISSUES_ANCHOR_ID,
              });
            }}
          />
        ),
      }),
    );
  });
}
