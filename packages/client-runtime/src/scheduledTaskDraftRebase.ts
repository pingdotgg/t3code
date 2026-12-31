import {
  webhookFilterDraftsChanged,
  type WebhookDedupeDraft,
  type WebhookFilterDraft,
} from "./scheduledTaskWebhook.ts";

type FieldGroup<T> = ReadonlyArray<keyof T>;

/**
 * `base` holds, per field, what the server last sent while the draft still matched it. `kept`
 * names the fields the server changed under a user's edit: equal to `base` again is still an edit.
 */
export type RebasedDraft<T> = {
  readonly base: T;
  readonly draft: T;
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

function keep<T>(session: RebasedDraft<T>, keys: ReadonlyArray<PropertyKey>): RebasedDraft<T> {
  return { ...session, kept: new Set([...(session.kept ?? []), ...keys]) };
}

function takeRemote<T extends object>(
  session: RebasedDraft<T>,
  keys: FieldGroup<T>,
  remote: T,
): RebasedDraft<T> {
  const values: Partial<T> = {};
  for (const key of keys) values[key] = remote[key];
  return {
    base: { ...session.base, ...values },
    draft: { ...session.draft, ...values },
    kept: session.kept,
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
  const edited: Array<PropertyKey> = [];
  for (const keys of groups) {
    const kept = keys.some((key) => session.kept?.has(key));
    if (kept || keys.some((key) => !sameValue(session.base[key], session.draft[key]))) {
      const baseline = keys.find((key) => String(key).startsWith("saved"));
      if (baseline !== undefined) {
        rebased = {
          base: rebased.base,
          draft: { ...rebased.draft, [baseline]: remote[baseline] },
        };
      }
      if (!kept && keys.some((key) => !sameValue(session.base[key], remote[key]))) {
        edited.push(...keys);
      }
      continue;
    }
    if (keys.every((key) => sameValue(session.base[key], remote[key]))) continue;
    rebased = takeRemote(rebased, keys, remote);
  }
  return edited.length > 0
    ? keep({ ...rebased, kept: session.kept }, edited)
    : { ...rebased, kept: session.kept };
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
  return rebaseFields([...groups.fields, ...destinationGroups], session, remote);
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
    return rebaseFields(groups, session, remote);
  }
  // Fields of different schedule types do not combine, so a type change moves the schedule whole.
  const keys = [mode, ...groups.flat()];
  // Opening "once" fills in a suggested run time that outlives the switch back, so it is no edit.
  const unused: ReadonlyArray<PropertyKey> = draft[mode] === "once" ? [] : ["runAt", "savedRunAt"];
  if (keys.some((key) => session.kept?.has(key))) return session;
  const edited = keys.filter((key) => !unused.includes(key) && !sameValue(base[key], draft[key]));
  if (edited.length === 0) return takeRemote(session, keys, remote);
  return keys.every((key) => sameValue(base[key], remote[key])) ? session : keep(session, edited);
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
