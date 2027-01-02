import {
  webhookFilterDraftsChanged,
  type WebhookDedupeDraft,
  type WebhookFilterDraft,
} from "./scheduledTaskWebhook.ts";

type FieldGroup<T> = ReadonlyArray<keyof T>;

/**
 * `base` holds, per field, what the server last sent while the draft still matched it. `kept`
 * names the fields both sides changed: such a field equal to `base` again is still the user's.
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
 * `movedElsewhere` tells whether the server changed a field the user edited: that field is kept.
 */
function rebaseFields<T extends object>(
  groups: ReadonlyArray<FieldGroup<T>>,
  session: RebasedDraft<T>,
  remote: T,
  movedElsewhere: (key: keyof T) => boolean,
): RebasedDraft<T> {
  let rebased = session;
  const contested: Array<PropertyKey> = [];
  for (const keys of groups) {
    const kept = keys.some((key) => session.kept?.has(key));
    const edited = kept
      ? []
      : keys.filter((key) => !sameValue(session.base[key], session.draft[key]));
    if (kept || edited.length > 0) {
      // A webhook's `saved*` field decides what the save sends, so it still follows the server.
      // `savedRunAt` holds the edited time's UTC offset for an hour that repeats, so it stays.
      const baseline = keys.find((key) => String(key).startsWith("saved"));
      if (baseline !== undefined && baseline !== "savedRunAt") {
        rebased = {
          base: rebased.base,
          draft: { ...rebased.draft, [baseline]: remote[baseline] },
        };
      }
      contested.push(...edited.filter(movedElsewhere));
      continue;
    }
    if (keys.every((key) => sameValue(session.base[key], remote[key]))) continue;
    rebased = takeRemote(rebased, keys, remote);
  }
  return contested.length > 0
    ? keep({ ...rebased, kept: session.kept }, contested)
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
  // A draft in another project holds that project's thread and checkout, not edits of this one's.
  const ownProject = session.draft.projectId === session.base.projectId;
  return rebaseFields(
    [...groups.fields, ...destinationGroups],
    session,
    remote,
    (key) =>
      (ownProject || key === "projectId" || groups.fields.some((keys) => keys.includes(key))) &&
      !sameValue(session.base[key], remote[key]),
  );
}

function belongsToScheduleType(key: PropertyKey, type: unknown) {
  switch (key) {
    case "timeOfDay":
      return type === "fixed" || type === "fixed_time";
    case "weekdays":
      return type === "fixed" || type === "fixed_time" || type === "interval";
    case "runAt":
    case "savedRunAt":
      return type === "once";
    case "intervalMinutes":
    case "intervalWindowEnabled":
    case "intervalWindowStart":
    case "intervalWindowEnd":
      return type === "interval";
    default:
      return type === "webhook";
  }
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
  const filtersChanged = webhookFilterDraftsChanged(base.savedFilters, task.savedFilters);
  const remote = filtersChanged
    ? task
    : { ...task, filters: base.filters, savedFilters: base.savedFilters };
  // The filters were compared above; the rest is short.
  const movedElsewhere = (key: keyof T) =>
    key === "filters" || key === "savedFilters"
      ? filtersChanged
      : !sameValue(base[key], remote[key]);
  // While another type is selected here, the saved type's fields still follow for a switch back.
  // The rest stay: a saved mobile draft keeps values typed for other types, which `remote` lacks.
  if (base[mode] === remote[mode]) {
    const fields =
      draft[mode] === base[mode]
        ? groups
        : groups.filter((keys) => keys.some((key) => belongsToScheduleType(key, base[mode])));
    return rebaseFields(fields, session, remote, movedElsewhere);
  }
  // Fields of different schedule types do not combine, so a type change moves the schedule whole.
  const keys = [mode, ...groups.flat()];
  // Opening "once" fills in a suggested run time that outlives the switch back, so it is no edit.
  const unused: ReadonlyArray<PropertyKey> = draft[mode] === "once" ? [] : ["runAt", "savedRunAt"];
  if (keys.some((key) => session.kept?.has(key))) return session;
  if (keys.every((key) => unused.includes(key) || sameValue(base[key], draft[key]))) {
    return takeRemote(session, keys, remote);
  }
  // A type changed elsewhere contests the whole edited schedule, whichever field was edited.
  return keep(session, [mode]);
}

type MobileScheduleDraft = WebhookDedupeDraft & {
  readonly mode: unknown;
  readonly timeOfDay: unknown;
  readonly runAt: unknown;
  readonly weekdays: unknown;
  readonly intervalMinutes: unknown;
  readonly intervalWindowEnabled: unknown;
  readonly intervalWindowStart: unknown;
  readonly intervalWindowEnd: unknown;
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
      ["weekdays", "intervalWindowEnabled", "intervalWindowStart", "intervalWindowEnd"],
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
