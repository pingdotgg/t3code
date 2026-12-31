import {
  webhookFilterDraftsChanged,
  type WebhookDedupeDraft,
  type WebhookFilterDraft,
} from "./scheduledTaskWebhook.ts";

type FieldGroup<T> = ReadonlyArray<keyof T>;

/** `base` holds, per field, what the server last sent while the draft still matched it. */
export type RebasedDraft<T> = {
  readonly base: T;
  readonly draft: T;
  /** Fields that stay the user's even when typed back to `base`: the server changed them mid-edit. */
  readonly kept?: ReadonlySet<PropertyKey> | undefined;
};

const sortedSets = (_key: string, value: unknown) =>
  value instanceof Set ? [...value].sort() : value;
const isObject = (value: unknown) => typeof value === "object" && value !== null;
const sameValue = (left: unknown, right: unknown) =>
  left === right ||
  (isObject(left) &&
    isObject(right) &&
    JSON.stringify(left, sortedSets) === JSON.stringify(right, sortedSets));

const isUsers = <T>({ base, draft, kept }: RebasedDraft<T>, key: keyof T) =>
  kept?.has(key) === true || !sameValue(base[key], draft[key]);

/** Keeps the fields both sides changed, or with `whole` all the user changed. */
function keepEdited<T>(
  session: RebasedDraft<T>,
  keys: FieldGroup<T>,
  remote: T,
  whole = false,
): RebasedDraft<T> {
  const edited = keys.filter(
    (key) => isUsers(session, key) && (whole || !sameValue(session.base[key], remote[key])),
  );
  if (edited.length === 0) return session;
  return { ...session, kept: new Set<PropertyKey>([...(session.kept ?? []), ...edited]) };
}

function takeRemote<T extends object>(
  session: RebasedDraft<T>,
  keys: FieldGroup<T>,
  remote: T,
): RebasedDraft<T> {
  const values: Partial<T> = {};
  for (const key of keys) values[key] = remote[key];
  return {
    ...session,
    base: { ...session.base, ...values },
    draft: { ...session.draft, ...values },
  };
}

/**
 * A group follows the server until the user changes one of its fields. Its base stays behind from
 * then on, so a later server value that happens to match the user's does not release the group.
 * A kept group's `saved*` field still follows the server: it decides what the save sends.
 */
function rebaseFields<T extends object>(
  groups: ReadonlyArray<FieldGroup<T>>,
  session: RebasedDraft<T>,
  remote: T,
): RebasedDraft<T> {
  let rebased = session;
  for (const keys of groups) {
    if (keys.some((key) => isUsers(session, key))) {
      const baseline = keys.find((key) => String(key).startsWith("saved"));
      if (baseline !== undefined) {
        rebased = {
          base: rebased.base,
          draft: { ...rebased.draft, [baseline]: remote[baseline] },
          kept: rebased.kept,
        };
      }
      continue;
    }
    if (keys.every((key) => sameValue(session.base[key], remote[key]))) continue;
    rebased = takeRemote(rebased, keys, remote);
  }
  return rebased;
}

/** Merges a live task update into a draft: what the user changed stays, the rest follows. */
export function rebaseScheduledTaskFields<T extends { readonly projectId: unknown }>(
  groups: {
    readonly fields: ReadonlyArray<FieldGroup<T>>;
    readonly destination: FieldGroup<T>;
    readonly workspace: FieldGroup<T>;
  },
  session: RebasedDraft<T>,
  remote: T,
): RebasedDraft<T> {
  // A workspace belongs to its project, so a project changed on either side takes it along.
  const destinationGroups =
    remote.projectId === session.base.projectId &&
    session.draft.projectId === session.base.projectId
      ? [groups.destination, groups.workspace]
      : [[...groups.destination, ...groups.workspace]];
  // Switching projects resets and restores the destination and workspace, so only the other fields
  // can tell a value the user chose again from one they never touched.
  const edited = keepEdited(session, groups.fields.flat(), remote);
  return rebaseFields([...groups.fields, ...destinationGroups], edited, remote);
}

/** `rebaseScheduledTaskFields` for the schedule, whose fields only combine within one type. */
export function rebaseScheduledTaskSchedule<
  T extends {
    readonly filters: ReadonlyArray<WebhookFilterDraft>;
    readonly savedFilters: ReadonlyArray<WebhookFilterDraft>;
  },
>(
  mode: keyof T,
  groups: ReadonlyArray<FieldGroup<T>>,
  session: RebasedDraft<T>,
  task: T,
): RebasedDraft<T> {
  const { base, draft } = session;
  // Unchanged filters keep their rows, so their ids and inputs survive the update.
  const remote = webhookFilterDraftsChanged(base.savedFilters, task.savedFilters)
    ? task
    : { ...task, filters: base.filters, savedFilters: base.savedFilters };
  if (base[mode] === draft[mode] && draft[mode] === remote[mode]) {
    return rebaseFields(groups, keepEdited(session, groups.flat(), remote), remote);
  }
  // Fields of different schedule types do not combine, so a type change moves the schedule whole.
  const keys = [mode, ...groups.flat()];
  // Opening "once" fills in a suggested run time that outlives the switch back, so it is no edit.
  const unused: ReadonlyArray<PropertyKey> = draft[mode] === "once" ? [] : ["runAt", "savedRunAt"];
  const used = keys.filter((key) => !unused.includes(key));
  if (!used.some((key) => isUsers(session, key))) return takeRemote(session, keys, remote);
  // A type changed on the server would replace every field, also those it did not change itself.
  return keepEdited(session, used, remote, base[mode] !== remote[mode]);
}

type MobileScheduleDraft = WebhookDedupeDraft & {
  readonly mode: unknown;
  readonly timeOfDay: unknown;
  readonly runAt: unknown;
  readonly weekdays: unknown;
  readonly intervalMinutes: unknown;
  readonly signature: unknown;
  readonly maxDeliveryAgeMinutes: unknown;
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  readonly savedFilters: ReadonlyArray<WebhookFilterDraft>;
};

type MobileTaskDraft = {
  readonly task: unknown;
  readonly title: unknown;
  readonly prompt: unknown;
  readonly enabled: unknown;
  readonly runtimeMode: unknown;
  readonly sendMode: unknown;
  readonly gateScript: unknown;
  readonly modelSelection: unknown;
  readonly modelSelectionIsExplicit: unknown;
  readonly projectId: unknown;
  readonly threadId: unknown;
  readonly threadMode: unknown;
  readonly workspace: unknown;
  readonly baseRef: unknown;
  readonly checkoutPath: unknown;
  readonly startFromOrigin: unknown;
  readonly schedule: MobileScheduleDraft;
};

/** The merge for the draft both mobile clients edit. `remote` is the draft of the updated task. */
export function rebaseMobileScheduledTaskDraft<T extends MobileTaskDraft>(
  session: RebasedDraft<T>,
  remote: T,
): RebasedDraft<T> {
  const { base, draft, kept } = rebaseScheduledTaskFields<T>(
    {
      fields: [
        ["title"],
        ["prompt"],
        ["enabled"],
        ["runtimeMode"],
        ["sendMode"],
        ["gateScript"],
        ["modelSelection", "modelSelectionIsExplicit"],
      ],
      destination: ["projectId", "threadId", "threadMode"],
      workspace: ["workspace", "baseRef", "checkoutPath", "startFromOrigin"],
    },
    session,
    remote,
  );
  const schedule = rebaseScheduledTaskSchedule<T["schedule"]>(
    "mode",
    [
      ["timeOfDay"],
      ["runAt"],
      ["weekdays"],
      ["intervalMinutes"],
      ["signature"],
      ["maxDeliveryAgeMinutes"],
      ["replayKey", "savedReplayKey"],
      ["coalesceKey", "savedCoalesceKey"],
      ["coalesceWindowSeconds", "savedCoalesceWindowSeconds"],
      ["filters", "savedFilters"],
    ],
    { base: session.base.schedule, draft: session.draft.schedule, kept },
    remote.schedule,
  );
  return {
    base: { ...base, task: remote.task, schedule: schedule.base },
    draft: { ...draft, task: remote.task, schedule: schedule.draft },
    kept: schedule.kept,
  };
}
