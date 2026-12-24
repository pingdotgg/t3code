import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import { mSource, msg, type M } from "gt-i18n";

interface ProjectModelTarget {
  readonly label: string;
  readonly settings: Pick<ServerSettings, "defaultModelSelection">;
  /** Where the value comes from: the project's own, or its environment's. */
  readonly source: "project" | "environment";
  /** The model's name there, also when it can't run. */
  readonly modelLabel: (selection: ModelSelection) => string | null;
  readonly canRun: (selection: ModelSelection) => boolean;
}

/** What a project's checkouts start new threads with, for one row about all of them. */
export function projectModelState(
  targets: ReadonlyArray<ProjectModelTarget>,
  resolve: M = mSource,
): {
  readonly label: string;
  readonly selection: ModelSelection | null;
  /** Some checkout has its own model, so there is something to reset. */
  readonly overridden: boolean;
} {
  const [first] = targets;
  const overridden = targets.some((target) => target.source === "project");
  if (first === undefined) return { label: "", selection: null, overridden };
  const selection = first.settings.defaultModelSelection;
  if (targets.some((target) => !Equal.equals(target.settings.defaultModelSelection, selection))) {
    return {
      label: resolve(msg({ context: "values differ across targets" })`Mixed`),
      selection: null,
      overridden,
    };
  }
  const name =
    selection === null
      ? resolve(msg("Automatic"))
      : (first.modelLabel(selection) ?? selection.model);
  return {
    label: overridden ? name : resolve(msg`Default (${{ mode: name }})`),
    selection,
    overridden,
  };
}

/** The first environment that can't run `selection`, which a write to every checkout would break. */
export function environmentWithoutModel(
  targets: ReadonlyArray<ProjectModelTarget>,
  selection: ModelSelection,
): string | null {
  return targets.find((target) => !target.canRun(selection))?.label ?? null;
}
