import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

type JsonObject = { [key: string]: unknown };

type ShellWireTarget =
  | {
      readonly kind: "snapshot";
      readonly key: string | null;
      readonly emptyArrays: ReadonlyArray<string>;
    }
  | { readonly kind: "thread"; readonly key: string }
  | { readonly kind: "project"; readonly key: string };

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Matches the non-undefined defaults ProjectionStore.shellFromState populates on every row.
const THREAD_SHELL_NULL_DEFAULT_KEYS = [
  "branch",
  "worktreePath",
  "forkedFrom",
  "activeProviderThreadId",
  "latestRunId",
  "latestRunRequestedAt",
  "latestRunStartedAt",
  "latestRunCompletedAt",
  "activeRunId",
  "activityRunStartedAt",
  "activityRunStatus",
  "lastError",
  "lastErrorClass",
  "lastErrorCode",
  "usageLimitResetAt",
  "pendingRuntimeRequest",
  "latestVisibleMessage",
  "latestUserMessageAt",
  "latestUserAuthoredMessageAt",
  "goal",
  "archivedAt",
  "settledOverride",
  "settledAt",
  "unsettledAt",
  "snoozedUntil",
  "snoozedAt",
  "limitRecovery",
  "pinnedAt",
  "autoSettleDisabledAt",
  "pinOrderKey",
  "lastVisitedAt",
  "opens",
  "titleRegeneration",
  "lastTitleRegeneration",
  "deletedAt",
] as const;

const THREAD_SHELL_VALUE_DEFAULTS: ReadonlyArray<readonly [string, string | number | boolean]> = [
  ["createdBy", "user"],
  ["creationSource", "web"],
  ["runtimeMode", "full-access"],
  ["interactionMode", "default"],
  ["status", "idle"],
  ["latestRunStopRequested", false],
  ["latestRunBackgroundWake", false],
  ["blockedOnThreadWait", false],
  ["pendingGuestMessageCount", 0],
  ["hasActionableProposedPlan", false],
  ["itemCount", 0],
];

const THREAD_SHELL_EMPTY_ARRAY_KEYS = [
  "pullRequests",
  "pendingBackgroundTasks",
  "providerInstanceHistory",
] as const;

function compactThreadShell(row: JsonObject): JsonObject {
  const out: JsonObject = { ...row };
  const itemCount = typeof row.itemCount === "number" ? row.itemCount : 0;
  const updatedAtBaseline = typeof row.settledAt === "string" ? row.settledAt : row.createdAt;

  for (const key of THREAD_SHELL_NULL_DEFAULT_KEYS) {
    if (out[key] === null) delete out[key];
  }
  for (const [key, fallback] of THREAD_SHELL_VALUE_DEFAULTS) {
    if (out[key] === fallback) delete out[key];
  }
  for (const key of THREAD_SHELL_EMPTY_ARRAY_KEYS) {
    const value = out[key];
    if (Array.isArray(value) && value.length === 0) delete out[key];
  }
  if (
    isObject(out.modelSelection) &&
    typeof out.modelSelection.instanceId === "string" &&
    out.providerInstanceId === out.modelSelection.instanceId
  ) {
    delete out.providerInstanceId;
  }
  if (out.visibleItemCount === itemCount) {
    delete out.visibleItemCount;
  }
  if (typeof updatedAtBaseline === "string" && out.updatedAt === updatedAtBaseline) {
    delete out.updatedAt;
  }
  if (isObject(out.lineage)) {
    const { parentThreadId, relationshipToParent, rootThreadId, sideChat, workflowStep } =
      out.lineage;
    if (
      parentThreadId === null &&
      relationshipToParent === null &&
      rootThreadId === out.id &&
      sideChat === undefined &&
      workflowStep === undefined
    ) {
      delete out.lineage;
    } else {
      const lineage: JsonObject = { ...out.lineage };
      if (lineage.parentThreadId === null) delete lineage.parentThreadId;
      if (lineage.relationshipToParent === null) delete lineage.relationshipToParent;
      if (lineage.rootThreadId === out.id) delete lineage.rootThreadId;
      out.lineage = lineage;
    }
  }
  return out;
}

function expandThreadShell(row: JsonObject): void {
  for (const key of THREAD_SHELL_NULL_DEFAULT_KEYS) {
    if (!(key in row)) row[key] = null;
  }
  for (const [key, fallback] of THREAD_SHELL_VALUE_DEFAULTS) {
    if (!(key in row)) row[key] = fallback;
  }
  for (const key of THREAD_SHELL_EMPTY_ARRAY_KEYS) {
    if (!(key in row)) row[key] = [];
  }
  if (
    !("providerInstanceId" in row) &&
    isObject(row.modelSelection) &&
    typeof row.modelSelection.instanceId === "string"
  ) {
    row.providerInstanceId = row.modelSelection.instanceId;
  }
  if (!("visibleItemCount" in row) && typeof row.itemCount === "number") {
    row.visibleItemCount = row.itemCount;
  }
  if (!("updatedAt" in row)) {
    const baseline = typeof row.settledAt === "string" ? row.settledAt : row.createdAt;
    if (typeof baseline === "string") row.updatedAt = baseline;
  }
  if (!("lineage" in row)) {
    if (typeof row.id === "string") {
      row.lineage = {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: row.id,
      };
    }
  } else if (isObject(row.lineage)) {
    if (!("parentThreadId" in row.lineage)) row.lineage.parentThreadId = null;
    if (!("relationshipToParent" in row.lineage)) row.lineage.relationshipToParent = null;
    if (!("rootThreadId" in row.lineage) && typeof row.id === "string") {
      row.lineage.rootThreadId = row.id;
    }
  }
}

function compactProjectShell(row: JsonObject): JsonObject {
  const out: JsonObject = { ...row };
  if (out.defaultModelSelection === null) delete out.defaultModelSelection;
  if (Array.isArray(out.scripts) && out.scripts.length === 0) delete out.scripts;
  if (typeof out.createdAt === "string" && out.updatedAt === out.createdAt) {
    delete out.updatedAt;
  }
  return out;
}

function expandProjectShell(row: JsonObject): void {
  if (!("defaultModelSelection" in row)) row.defaultModelSelection = null;
  if (!("scripts" in row)) row.scripts = [];
  if (!("updatedAt" in row) && typeof row.createdAt === "string") {
    row.updatedAt = row.createdAt;
  }
}

function compactSnapshotContainer(
  container: JsonObject,
  emptyArrays: ReadonlyArray<string>,
): JsonObject {
  const out: JsonObject = { ...container };
  if (Array.isArray(out.projects)) {
    out.projects = out.projects.map((project) =>
      isObject(project) ? compactProjectShell(project) : project,
    );
  }
  if (Array.isArray(out.threads)) {
    out.threads = out.threads.map((thread) =>
      isObject(thread) ? compactThreadShell(thread) : thread,
    );
  }
  if (Array.isArray(out.archivedThreads)) {
    out.archivedThreads = out.archivedThreads.map((thread) =>
      isObject(thread) ? compactThreadShell(thread) : thread,
    );
  }
  for (const key of emptyArrays) {
    const value = out[key];
    if (Array.isArray(value) && value.length === 0) delete out[key];
  }
  return out;
}

function expandSnapshotContainer(container: JsonObject, emptyArrays: ReadonlyArray<string>): void {
  for (const key of emptyArrays) {
    if (!(key in container)) container[key] = [];
  }
  if (Array.isArray(container.projects)) {
    for (const project of container.projects) {
      if (isObject(project)) expandProjectShell(project);
    }
  }
  if (Array.isArray(container.threads)) {
    for (const thread of container.threads) {
      if (isObject(thread)) expandThreadShell(thread);
    }
  }
  if (Array.isArray(container.archivedThreads)) {
    for (const thread of container.archivedThreads) {
      if (isObject(thread)) expandThreadShell(thread);
    }
  }
}

const PROJECT_INTERN_KEYS = ["id", "workspaceRoot"] as const;
const THREAD_INTERN_KEYS = [
  "id",
  "projectId",
  "providerInstanceId",
  "branch",
  "worktreePath",
  "activeProviderThreadId",
  "latestRunId",
  "activeRunId",
] as const;

function collectStrings(container: JsonObject, counts: Map<string, number>): void {
  const observe = (value: unknown) => {
    if (typeof value === "string" && value.length >= 2) {
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
  };
  const observeModelSelection = (selection: unknown) => {
    if (!isObject(selection)) return;
    observe(selection.instanceId);
    observe(selection.model);
  };
  const observeProject = (project: JsonObject) => {
    for (const key of PROJECT_INTERN_KEYS) observe(project[key]);
    observeModelSelection(project.defaultModelSelection);
  };
  const observeThread = (thread: JsonObject) => {
    for (const key of THREAD_INTERN_KEYS) observe(thread[key]);
    observeModelSelection(thread.modelSelection);
    if (isObject(thread.lineage)) {
      observe(thread.lineage.parentThreadId);
      observe(thread.lineage.rootThreadId);
    }
    if (Array.isArray(thread.providerInstanceHistory)) {
      for (const entry of thread.providerInstanceHistory) observe(entry);
    }
  };
  const observeCounts = (entries: unknown) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (isObject(entry)) observe(entry.projectId);
    }
  };

  if (Array.isArray(container.projects)) {
    for (const project of container.projects) if (isObject(project)) observeProject(project);
  }
  if (Array.isArray(container.threads)) {
    for (const thread of container.threads) if (isObject(thread)) observeThread(thread);
  }
  if (Array.isArray(container.archivedThreads)) {
    for (const thread of container.archivedThreads) if (isObject(thread)) observeThread(thread);
  }
  if (isObject(container.olderSettled)) {
    observeCounts(container.olderSettled.counts);
  }
  observeCounts(container.counts);
}

function internSnapshotStrings(container: JsonObject): {
  readonly container: JsonObject;
  readonly ids: Array<string>;
} {
  const counts = new Map<string, number>();
  collectStrings(container, counts);

  const ids: Array<string> = [];
  const index = new Map<string, number>();
  const ref = (value: unknown) => {
    if (typeof value !== "string" || (counts.get(value) ?? 0) < 2) return value;
    let position = index.get(value);
    if (position === undefined) {
      position = ids.length;
      ids.push(value);
      index.set(value, position);
    }
    return position;
  };
  const internModelSelection = (selection: unknown) => {
    if (!isObject(selection)) return selection;
    const instanceId = ref(selection.instanceId);
    const model = ref(selection.model);
    if (instanceId === selection.instanceId && model === selection.model) return selection;
    return { ...selection, instanceId, model };
  };
  const internProject = (project: JsonObject): JsonObject => {
    const out: JsonObject = { ...project };
    for (const key of PROJECT_INTERN_KEYS) {
      if (key in out) out[key] = ref(out[key]);
    }
    if ("defaultModelSelection" in out) {
      out.defaultModelSelection = internModelSelection(out.defaultModelSelection);
    }
    return out;
  };
  const internThread = (thread: JsonObject): JsonObject => {
    const out: JsonObject = { ...thread };
    for (const key of THREAD_INTERN_KEYS) {
      if (key in out) out[key] = ref(out[key]);
    }
    if ("modelSelection" in out) {
      out.modelSelection = internModelSelection(out.modelSelection);
    }
    if (isObject(out.lineage)) {
      const lineage: JsonObject = { ...out.lineage };
      if ("parentThreadId" in lineage) lineage.parentThreadId = ref(lineage.parentThreadId);
      if ("rootThreadId" in lineage) lineage.rootThreadId = ref(lineage.rootThreadId);
      out.lineage = lineage;
    }
    if (Array.isArray(out.providerInstanceHistory)) {
      out.providerInstanceHistory = out.providerInstanceHistory.map(ref);
    }
    return out;
  };
  const internCounts = (entries: ReadonlyArray<unknown>) =>
    entries.map((entry) =>
      isObject(entry) && "projectId" in entry
        ? { ...entry, projectId: ref(entry.projectId) }
        : entry,
    );

  const out: JsonObject = { ...container };
  if (Array.isArray(out.projects)) {
    out.projects = out.projects.map((project) =>
      isObject(project) ? internProject(project) : project,
    );
  }
  if (Array.isArray(out.threads)) {
    out.threads = out.threads.map((thread) => (isObject(thread) ? internThread(thread) : thread));
  }
  if (Array.isArray(out.archivedThreads)) {
    out.archivedThreads = out.archivedThreads.map((thread) =>
      isObject(thread) ? internThread(thread) : thread,
    );
  }
  if (isObject(out.olderSettled) && Array.isArray(out.olderSettled.counts)) {
    out.olderSettled = {
      ...out.olderSettled,
      counts: internCounts(out.olderSettled.counts),
    };
  }
  if (Array.isArray(out.counts)) {
    out.counts = internCounts(out.counts);
  }
  return { container: out, ids };
}

function expandSnapshotStrings(container: JsonObject, ids: ReadonlyArray<unknown>): void {
  const resolve = (value: unknown): unknown => {
    if (typeof value !== "number") return value;
    return Number.isInteger(value) &&
      value >= 0 &&
      value < ids.length &&
      typeof ids[value] === "string"
      ? ids[value]
      : value;
  };
  const expandModelSelection = (selection: unknown) => {
    if (!isObject(selection)) return;
    if ("instanceId" in selection) selection.instanceId = resolve(selection.instanceId);
    if ("model" in selection) selection.model = resolve(selection.model);
  };
  const expandProject = (project: JsonObject) => {
    for (const key of PROJECT_INTERN_KEYS) {
      if (key in project) project[key] = resolve(project[key]);
    }
    expandModelSelection(project.defaultModelSelection);
  };
  const expandThread = (thread: JsonObject) => {
    for (const key of THREAD_INTERN_KEYS) {
      if (key in thread) thread[key] = resolve(thread[key]);
    }
    expandModelSelection(thread.modelSelection);
    if (isObject(thread.lineage)) {
      if ("parentThreadId" in thread.lineage) {
        thread.lineage.parentThreadId = resolve(thread.lineage.parentThreadId);
      }
      if ("rootThreadId" in thread.lineage) {
        thread.lineage.rootThreadId = resolve(thread.lineage.rootThreadId);
      }
    }
    if (Array.isArray(thread.providerInstanceHistory)) {
      for (let i = 0; i < thread.providerInstanceHistory.length; i++) {
        thread.providerInstanceHistory[i] = resolve(thread.providerInstanceHistory[i]);
      }
    }
  };
  const expandCounts = (entries: unknown) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (isObject(entry) && "projectId" in entry) entry.projectId = resolve(entry.projectId);
    }
  };

  if (Array.isArray(container.projects)) {
    for (const project of container.projects) if (isObject(project)) expandProject(project);
  }
  if (Array.isArray(container.threads)) {
    for (const thread of container.threads) if (isObject(thread)) expandThread(thread);
  }
  if (Array.isArray(container.archivedThreads)) {
    for (const thread of container.archivedThreads) if (isObject(thread)) expandThread(thread);
  }
  if (isObject(container.olderSettled)) {
    expandCounts(container.olderSettled.counts);
  }
  expandCounts(container.counts);
}

// `toCodecJson` turns `Schema.Unknown` into a recursive JSON check of the whole
// tree. The input is parsed JSON and the inner codec validates it anyway.
const ParsedJson = Schema.declare((_: unknown): _ is unknown => true, {
  toCodecJson: () => undefined,
});

/**
 * Adds opt-in compact shell row encoding (omitting default/derived fields) and
 * frequency-gated string interning (`ids`) to shell snapshot and stream schemas.
 */
export const withCompactShellWire = <S extends Schema.Top>(
  schema: S,
  target: (value: JsonObject) => ShellWireTarget | undefined,
) => {
  const codec = Schema.toCodecJson(schema);
  type Encoded = typeof codec.Encoded;
  return ParsedJson.pipe(
    Schema.decodeTo(codec, {
      decode: SchemaGetter.transform((raw: unknown): Encoded => {
        if (!isObject(raw)) return raw as Encoded;
        const hasIds = Array.isArray(raw.ids);
        const hasCompact = raw.compactShell === true;
        if (!hasIds && !hasCompact) return raw as Encoded;
        const spec = target(raw);
        if (hasIds) {
          const ids: ReadonlyArray<unknown> = raw.ids as ReadonlyArray<unknown>;
          delete raw.ids;
          if (spec?.kind === "snapshot") {
            const container = spec.key === null ? raw : raw[spec.key];
            if (isObject(container)) expandSnapshotStrings(container, ids);
          }
        }
        if (hasCompact) {
          delete raw.compactShell;
          if (spec?.kind === "snapshot") {
            const container = spec.key === null ? raw : raw[spec.key];
            if (isObject(container)) expandSnapshotContainer(container, spec.emptyArrays);
          } else if (spec?.kind === "thread") {
            const row = raw[spec.key];
            if (isObject(row)) expandThreadShell(row);
          } else if (spec?.kind === "project") {
            const row = raw[spec.key];
            if (isObject(row)) expandProjectShell(row);
          }
        }
        return raw as Encoded;
      }),
      encode: SchemaGetter.transform((encoded: Encoded): unknown => {
        if (!isObject(encoded)) return encoded;
        const wantCompact = encoded.compactShell === true;
        const wantIds = encoded.idTable === true;
        if (!wantCompact && !wantIds) return encoded;
        const { compactShell: _compactShell, idTable: _idTable, ...rest } = encoded;
        const spec = target(rest);
        if (spec === undefined) return rest;

        let out: JsonObject = rest;
        if (wantCompact) {
          if (spec.kind === "snapshot") {
            if (spec.key === null) {
              out = compactSnapshotContainer(out, spec.emptyArrays);
            } else {
              const container = out[spec.key];
              if (isObject(container)) {
                out = {
                  ...out,
                  [spec.key]: compactSnapshotContainer(container, spec.emptyArrays),
                };
              }
            }
          } else if (spec.kind === "thread") {
            const row = out[spec.key];
            if (isObject(row)) out = { ...out, [spec.key]: compactThreadShell(row) };
          } else if (spec.kind === "project") {
            const row = out[spec.key];
            if (isObject(row)) out = { ...out, [spec.key]: compactProjectShell(row) };
          }
          out = { ...out, compactShell: true };
        }

        if (wantIds && spec.kind === "snapshot") {
          const container = spec.key === null ? out : out[spec.key];
          if (isObject(container)) {
            const interned = internSnapshotStrings(container);
            if (interned.ids.length > 0) {
              out =
                spec.key === null
                  ? { ...interned.container, ids: interned.ids }
                  : { ...out, [spec.key]: interned.container, ids: interned.ids };
            }
          }
        }

        return out;
      }),
    }),
  );
};
