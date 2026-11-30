import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import type { NavigationFilter } from "../../ui/NavigationBar.tsx";
import { ChoiceRow } from "./controls.tsx";

export interface SettingsTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverConfig: EnvironmentServerConfig;
}

/** Connected environments whose server config has arrived, the ones server settings can show. */
export const settingsTargetsAtom = Atom.make((get): ReadonlyArray<SettingsTarget> => {
  const targets: SettingsTarget[] = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    if (presentation.connection.phase !== "connected" || presentation.serverConfig === null) {
      continue;
    }
    targets.push({
      environmentId,
      label: presentation.entry.target.label,
      serverConfig: presentation.serverConfig,
    });
  }
  return targets;
}).pipe(Atom.withLabel("nitro:settings-targets"));

const chosenEnvironmentAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:settings-environment"),
);

/** The environment server-backed pages edit: the one picked last, else the first connected. */
export function useSettingsTarget(): {
  readonly targets: ReadonlyArray<SettingsTarget>;
  readonly target: SettingsTarget | null;
} {
  const targets = useAtomValue(settingsTargetsAtom);
  const chosen = useAtomValue(chosenEnvironmentAtom);
  const target = targets.find((entry) => entry.environmentId === chosen) ?? targets[0] ?? null;
  return { targets, target };
}

/**
 * The Settings list's header filter, like apps/mobile's environment menu: which connected
 * environment the server pages edit. The trial's pages edit one environment at a time, so the
 * choice is exclusive; `filters` is null until there is more than one to pick from.
 */
export function useSettingsEnvironmentMenu(): {
  readonly filters: {
    readonly items: ReadonlyArray<NavigationFilter>;
    readonly onSelect: (id: string) => void;
  } | null;
  readonly noServerTargets: boolean;
} {
  const m = useMessages();
  const { targets, target } = useSettingsTarget();
  return {
    noServerTargets: targets.length === 0,
    filters:
      targets.length < 2
        ? null
        : {
            items: targets.map((entry) => ({
              id: entry.environmentId,
              title: entry.label,
              group: m(msg("Environment", { $context: "filter menu heading" })),
              on: entry.environmentId === target?.environmentId,
            })),
            onSelect: (id) => {
              const chosen = targets.find((entry) => entry.environmentId === id);
              if (chosen !== undefined)
                appAtomRegistry.set(chosenEnvironmentAtom, chosen.environmentId);
            },
          },
  };
}

/** Lists the connected environments when there is more than one to pick from. */
export function EnvironmentPicker(props: {
  readonly targets: ReadonlyArray<SettingsTarget>;
  readonly selected: SettingsTarget | null;
}) {
  const m = useMessages();
  if (props.targets.length < 2) return null;
  return (
    <GroupedSection title={m(msg("Environment"))}>
      {props.targets.map((target) => (
        <ChoiceRow
          key={target.environmentId}
          title={target.label}
          selected={target.environmentId === props.selected?.environmentId}
          onPress={() => appAtomRegistry.set(chosenEnvironmentAtom, target.environmentId)}
        />
      ))}
    </GroupedSection>
  );
}
