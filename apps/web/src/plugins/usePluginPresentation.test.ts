import { PluginId, type PluginSnapshot } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { filterCommandPaletteGroups } from "../components/CommandPalette.logic";
import { installedPluginSnapshot } from "./usePluginPresentation";

it("finds the documented command while its live plugin subscription stays open", () => {
  const snapshot: PluginSnapshot = {
    installed: [
      {
        enabled: true,
        source: "local",
        manifest: {
          apiVersion: 1,
          id: PluginId.make("draft-review"),
          name: "Draft review",
          version: "1.0.0",
          contributes: {
            commands: [
              {
                id: "review",
                name: "Review current changes",
                prompt: "Review the current changes.",
              },
            ],
          },
        },
      },
    ],
    catalog: [],
  };
  const items = installedPluginSnapshot(AsyncResult.success(snapshot, { waiting: true }))
    .filter(({ enabled }) => enabled)
    .flatMap(({ manifest }) =>
      (manifest.contributes?.commands ?? []).map((command) => ({
        kind: "action" as const,
        value: command.id,
        title: command.name,
        searchTerms: [manifest.name],
        icon: null,
        run: async () => {},
      })),
    );
  const groups = filterCommandPaletteGroups({
    activeGroups: [{ value: "actions", label: "Actions", items }],
    query: "Review current changes",
    isInSubmenu: false,
    projectSearchItems: [],
    threadSearchItems: [],
  });
  expect(groups[0]?.items[0]?.title).toBe("Review current changes");
  expect(installedPluginSnapshot(AsyncResult.initial(true))).toEqual([]);
});
