import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { ModelSettingKey } from "./settingsModels.ts";
import type { SourceControlModelSetting } from "./sourceControlWriting.ts";

type ModelSetting = ModelSettingKey | SourceControlModelSetting;

interface PickTarget {
  readonly environment: {
    readonly environmentId: EnvironmentId;
    readonly serverConfig: { readonly settings: ServerSettings };
  };
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
}

/** A model picked in Settings that the environment's settings do not show yet. */
export interface PendingModelPick {
  readonly save: object;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly setting: ModelSetting;
  readonly selection: ModelSelection | null;
  /** The settings when the save was answered; newer ones replace the pick. Absent while saving. */
  readonly settledOver?: ServerSettings;
}

/** Outlives the picker screen, which closes on a pick, so its row and a reopened picker show it. */
export const pendingModelPicksAtom = Atom.make<ReadonlyArray<PendingModelPick>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("settings:pending-model-picks"),
);

/** Whether a pick for `setting` is still being saved. */
export const isSavingModelPick = (picks: ReadonlyArray<PendingModelPick>, setting: ModelSetting) =>
  picks.some((pick) => pick.setting === setting && pick.settledOver === undefined);

/** The targets with the models picked for them; `targets` itself when nothing is pending. */
export function applyPendingModelPicks<Target extends PickTarget>(
  targets: ReadonlyArray<Target>,
  picks: ReadonlyArray<PendingModelPick>,
): ReadonlyArray<Target> {
  if (picks.length === 0) return targets;
  return targets.map((target) => {
    const { environmentId, serverConfig } = target.environment;
    const own = picks.filter(
      (pick) =>
        pick.environmentId === environmentId &&
        pick.projectId === target.projectId &&
        (pick.settledOver === undefined || pick.settledOver === serverConfig.settings),
    );
    if (own.length === 0) return target;
    const picked = Object.fromEntries(own.map(({ setting, selection }) => [setting, selection]));
    return { ...target, settings: { ...target.settings, ...picked } };
  });
}

/** Shows `selection` on `targets` while `save` runs and until their settings catch up. */
export async function saveModelPick(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly readSettings: (environmentId: EnvironmentId) => ServerSettings | null;
  readonly targets: ReadonlyArray<PickTarget>;
  readonly setting: ModelSetting;
  readonly selection: ModelSelection | null;
  /** Resolves whether every target took it. */
  readonly save: () => Promise<boolean>;
}): Promise<void> {
  const { readSettings, registry, selection, setting } = input;
  const save = {};
  registry.update(pendingModelPicksAtom, (picks) => [
    ...picks.filter(
      ({ environmentId, settledOver }) =>
        settledOver === undefined || settledOver === readSettings(environmentId),
    ),
    ...input.targets.map(({ environment, projectId }) => ({
      save,
      environmentId: environment.environmentId,
      projectId,
      setting,
      selection,
    })),
  ]);
  const saved = await input.save().catch(() => false);
  registry.update(pendingModelPicksAtom, (picks) =>
    picks.flatMap((pick, index) => {
      if (pick.save !== save) {
        // This save replaced the earlier picks for the same setting, so they must not show again.
        const replaced =
          saved &&
          picks.some(
            (later, laterIndex) =>
              laterIndex > index &&
              later.save === save &&
              later.setting === pick.setting &&
              later.environmentId === pick.environmentId &&
              later.projectId === pick.projectId,
          );
        return replaced ? [] : [pick];
      }
      const current = saved ? readSettings(pick.environmentId) : null;
      return current === null ||
        Equal.equals(resolveProjectSettings(current, pick.projectId).settings[setting], selection)
        ? []
        : [{ ...pick, settledOver: current }];
    }),
  );
}
