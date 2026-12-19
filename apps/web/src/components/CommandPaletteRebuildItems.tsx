import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { HammerIcon } from "lucide-react";

import { requestConfirmDialog } from "../confirmDialog";
import { useEnvironments } from "../state/environments";
import { environmentAtomList, environmentIdsKey } from "../state/environmentAtomList";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { toastManager } from "./ui/toast";

export const SOURCE_REBUILD_GROUP = "source-rebuild-environments";

const rebuildPermissions = environmentAtomList(
  "web-source-rebuild-permissions",
  serverEnvironment.rebuildSource.permissionAtom,
);

export function useCommandPaletteRebuildItem(): CommandPaletteSubmenuItem {
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const permissions = useAtomValue(
    rebuildPermissions(environmentIdsKey(environments.map(({ environmentId }) => environmentId))),
  );
  const rebuild = useAtomCommand(serverEnvironment.rebuildSource, { reportFailure: false });

  return {
    kind: "submenu",
    value: "action:rebuild-server",
    title: gt`Rebuild and restart server`,
    searchTerms: ["rebuild", "restart", "server", "source", "build", "machine", "environment"],
    icon: <HammerIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <HammerIcon className={ADDON_ICON_CLASS} />,
    groups: [
      {
        value: SOURCE_REBUILD_GROUP,
        label: gt`Choose a machine`,
        items: environments.map((environment, index) => {
          const { environmentId, label: machine } = environment;
          const unavailable =
            environment.connection.phase !== "connected"
              ? gt`Not connected`
              : !permissions[index]
                ? gt`Insufficient permissions`
                : environment.serverConfig?.environment.capabilities.serverSourceRebuild !== true
                  ? gt`Source rebuilds are unavailable on this server. Update it or use a source installation on Linux or WSL with systemd.`
                  : null;
          return {
            kind: "action",
            value: `source-rebuild:${environmentId}`,
            title: machine,
            description:
              unavailable ?? gt`Builds the current checkout without pulling Git changes.`,
            searchTerms: [machine, environmentId],
            icon: <HammerIcon className={ITEM_ICON_CLASS} />,
            disabled: unavailable !== null,
            run: async () => {
              const confirmed = await requestConfirmDialog(
                gt`Rebuild and restart T3 Code on ${{ machine }}? This builds its current checkout without pulling Git changes. A failed build leaves the server running. A successful build restarts it and briefly disconnects its clients.`,
              );
              if (!confirmed) return;
              const toastId = toastManager.add({
                type: "loading",
                title: gt`Building T3 Code on ${{ machine }}…`,
                timeout: 0,
              });
              const result = await rebuild({ environmentId, input: {} });
              toastManager.close(toastId);
              if (result._tag === "Failure") {
                toastManager.add({
                  type: "error",
                  title: gt`Rebuild request failed on ${{ machine }}`,
                  description: errorDisplayMessage(squashAtomCommandFailure(result), m),
                  data: { fullDescription: true },
                  timeout: 0,
                });
                return;
              }
              toastManager.add({
                type: "success",
                title: gt`Build succeeded on ${{ machine }}. Restarting server…`,
              });
            },
          };
        }),
      },
    ],
  };
}
