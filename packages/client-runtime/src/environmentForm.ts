import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type M, msg, type Msg } from "gt-i18n";

import {
  type EnvironmentWriteOutcome,
  environmentWriteFailure,
  type MatrixEnvironment,
} from "./environmentMatrix.ts";

/**
 * A form that saves one thing to several environments, each with its own write. Some can fail, and
 * a connection can drop after a write lands. Nothing here knows what is being saved.
 */
export interface EnvironmentFormChoice<Environment extends MatrixEnvironment, Draft> {
  readonly picked: ReadonlySet<EnvironmentId>;
  /** Reached by an earlier try, so a retry leaves them alone. */
  readonly saved: ReadonlySet<EnvironmentId>;
  readonly saving: ReadonlySet<EnvironmentId>;
  /** Not reached as far as anyone knows, though a write whose reply was lost may have landed. */
  readonly doubted: ReadonlySet<EnvironmentId>;
  readonly attempt: {
    readonly draft: Draft;
    readonly outcome: EnvironmentWriteOutcome<Environment>;
  } | null;
}

export const environmentFormChoice = (
  opened: ReadonlyArray<EnvironmentId>,
): EnvironmentFormChoice<never, never> => ({
  picked: new Set(opened),
  saved: new Set(),
  saving: new Set(),
  doubted: new Set(),
  attempt: null,
});

export function toggleFormEnvironment<Environment extends MatrixEnvironment, Draft>(
  choice: EnvironmentFormChoice<Environment, Draft>,
  environmentId: EnvironmentId,
): EnvironmentFormChoice<Environment, Draft> {
  const picked = new Set(choice.picked);
  if (!picked.delete(environmentId)) picked.add(environmentId);
  return { ...choice, picked };
}

export const startFormSave = <Environment extends MatrixEnvironment, Draft>(
  choice: EnvironmentFormChoice<Environment, Draft>,
  environments: ReadonlyArray<Environment>,
): EnvironmentFormChoice<Environment, Draft> => ({
  ...choice,
  saving: new Set(environments.map(({ environmentId }) => environmentId)),
});

/**
 * A form opened again after it was closed during a save, which can no longer tell it how it went.
 * What it was sending to can be tried again, and counts as saved once an environment reports it.
 */
export function resumeForm<Environment extends MatrixEnvironment, Draft>(
  choice: EnvironmentFormChoice<Environment, Draft>,
  draft: Draft,
  environments: ReadonlyArray<Environment>,
): EnvironmentFormChoice<Environment, Draft> {
  if (choice.saving.size === 0) return choice;
  const failed = environments
    .filter(({ environmentId }) => choice.saving.has(environmentId))
    .map((environment) => ({
      environment,
      reason: (resolve: M) => resolve(msg("The form was closed before this finished.")),
    }));
  return settleFormSave(choice, draft, choice.saved, { saved: [], failed }, () => true);
}

/** Records a save. Environments an earlier try left in doubt stay so until they're reached. */
export function settleFormSave<Environment extends MatrixEnvironment, Draft>(
  choice: EnvironmentFormChoice<Environment, Draft>,
  draft: Draft,
  reached: ReadonlySet<EnvironmentId>,
  outcome: EnvironmentWriteOutcome<Environment>,
  sameDraft: (left: Draft, right: Draft) => boolean,
): EnvironmentFormChoice<Environment, Draft> {
  const saved = new Set([...reached, ...outcome.saved.map(({ environmentId }) => environmentId)]);
  const failed = new Set(outcome.failed.map(({ environment }) => environment.environmentId));
  const earlier =
    choice.attempt !== null && sameDraft(draft, choice.attempt.draft)
      ? choice.attempt.outcome.failed.filter(
          ({ environment: { environmentId } }) =>
            !saved.has(environmentId) && !failed.has(environmentId),
        )
      : [];
  return {
    ...choice,
    saved,
    saving: new Set(),
    doubted: new Set(
      [
        ...choice.doubted,
        ...outcome.failed.flatMap(({ environment, refused }) =>
          refused === true ? [] : [environment.environmentId],
        ),
      ].filter((id) => !saved.has(id)),
    ),
    attempt: {
      draft,
      outcome: { saved: outcome.saved, failed: [...outcome.failed, ...earlier] },
    },
  };
}

const NOT_CONNECTED = msg("Not connected");

export interface FormEnvironment<Environment extends MatrixEnvironment> {
  readonly environment: Environment;
  readonly picked: boolean;
  readonly saved: boolean;
  /** Why a save can't go there now. It stays listed, so what's missing is never hidden. */
  readonly blocked: string | Msg | null;
}

/** The environments a form lists, and the ones its next save goes to. */
export function environmentFormTargets<Environment extends MatrixEnvironment, Draft>(input: {
  readonly environments: ReadonlyArray<Environment>;
  readonly choice: EnvironmentFormChoice<Environment, Draft>;
  /** Failed ones that turn out to have it just as it was sent. */
  readonly landed: ReadonlyArray<EnvironmentId>;
  /** Whether its settings are here, which also tell whether a doubted write landed. */
  readonly ready: (environment: Environment) => boolean;
  /** Why nothing can be saved to a ready one. */
  readonly lock: (environment: Environment) => string | Msg | null;
  /** Whether to list one that isn't saved or being saved. */
  readonly lists: (
    environment: Environment,
    state: { readonly usable: boolean; readonly doubted: boolean },
  ) => boolean;
}) {
  const { environments, choice, landed } = input;
  const { picked, saving, attempt } = choice;
  const reached: ReadonlySet<EnvironmentId> = new Set([...choice.saved, ...landed]);
  const inDoubt = (environment: Environment) =>
    !input.ready(environment) && choice.doubted.has(environment.environmentId);
  const blockedBy = (environment: Environment) =>
    input.ready(environment)
      ? input.lock(environment)
      : inDoubt(environment)
        ? msg("Not connected. The last save may have reached it.")
        : NOT_CONNECTED;
  const listed = environments.flatMap((environment): FormEnvironment<Environment>[] => {
    const id = environment.environmentId;
    const saved = reached.has(id);
    const blocked = saved || saving.has(id) ? null : blockedBy(environment);
    return saved ||
      saving.has(id) ||
      input.lists(environment, { usable: blocked === null, doubted: inDoubt(environment) })
      ? [{ environment, picked: picked.has(id), saved, blocked }]
      : [];
  });
  const missing = listed.filter(
    (entry) => entry.picked && !entry.saved && !saving.has(entry.environment.environmentId),
  );
  const chosen = missing.flatMap(({ blocked, environment }) =>
    blocked === null ? [environment] : [],
  );
  const failed = (attempt?.outcome.failed ?? []).filter(
    ({ environment: { environmentId } }) =>
      picked.has(environmentId) && !reached.has(environmentId),
  );
  const doubtful = missing.some(({ environment }) => inDoubt(environment));
  return {
    listed,
    chosen,
    reached,
    doubtful,
    /** Chosen, but nothing can be sent there now. */
    waiting: missing.filter(({ blocked }) => blocked !== null),
    /** An earlier save reached every environment that is still chosen. */
    complete: attempt !== null && saving.size === 0 && missing.length === 0 && reached.size > 0,
    /** The last one arrived without another save, so the form can close by itself. */
    landed: landed.length > 0,
    /** Some environments have this draft, or may, so a changed one would leave them different. */
    fixed: saving.size > 0 || reached.size > 0 || doubtful,
    failure:
      failed.length === 0 || saving.size > 0
        ? null
        : {
            failed,
            saved: listed.flatMap(({ saved, environment }) => (saved ? [environment] : [])),
          },
  };
}

type EnvironmentFormTargets = ReturnType<typeof environmentFormTargets<MatrixEnvironment, unknown>>;

/** Why the form's fields no longer change, once an environment has what they say. */
export const environmentFormFixedNote = ({
  reached,
  listed,
  doubtful,
}: Pick<EnvironmentFormTargets, "reached" | "listed" | "doubtful">): string | null =>
  listed.length < 2
    ? null
    : reached.size > 0
      ? msg(
          "The details stay the same until every chosen environment has them. Edit them afterwards.",
        )
      : doubtful
        ? msg(
            "The last save may have reached an environment that isn't connected. Untick it to change the details.",
          )
        : null;

/** What keeps the form from saving where it was meant to, or what the last save missed. */
export function environmentFormProblem(
  {
    listed,
    chosen,
    waiting,
    complete,
    failure,
  }: Pick<EnvironmentFormTargets, "listed" | "chosen" | "waiting" | "complete" | "failure">,
  attempted: boolean,
  resolve: M,
): string | undefined {
  const several = listed.length > 1;
  if (chosen.length === 0 && waiting.length > 0) {
    return resolve(
      several
        ? msg`Can't save yet on: ${{
            environments: waiting.map(({ environment }) => environment.label).join(", "),
          }}`
        : waiting[0]!.blocked === NOT_CONNECTED
          ? msg("The environment is not connected.")
          : waiting[0]!.blocked!,
    );
  }
  if (failure !== null) {
    const copy = environmentWriteFailure(failure, resolve)!;
    return several ? `${copy.title}\n${copy.message}` : copy.message;
  }
  if (!attempted || chosen.length > 0 || complete) return undefined;
  return resolve(
    several ? msg("Choose at least one environment.") : msg("The environment is not connected."),
  );
}
