import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

import { packColumns, unpackColumns } from "./orchestrationV2Columns.ts";

import type { OrchestrationProjectShell } from "./orchestrationProject.ts";
import type {
  OrchestrationV2AppThreadLineage,
  OrchestrationV2ThreadShell,
} from "./orchestrationV2.ts";

/**
 * Opt-in v1 shell wire compaction: omits documented default/derived fields and interns repeated
 * strings in `ids`. Changing an existing field's rule needs a new opt-in (`compactShell=2` / WS flag).
 */
type JsonObject = { [key: string]: unknown };

type ThreadShellEncoded = typeof OrchestrationV2ThreadShell.Encoded;
type ProjectShellEncoded = typeof OrchestrationProjectShell.Encoded;
type ThreadLineageEncoded = typeof OrchestrationV2AppThreadLineage.Encoded;

type ScalarDefault = string | number | boolean;
type ThreadShellDerivedKey = "providerInstanceId" | "visibleItemCount" | "updatedAt" | "lineage";
type ProjectShellDerivedKey = "updatedAt";

type ShellFieldPolicy<V, Derived extends boolean> =
  | "keep"
  | (null extends V ? "null" : never)
  | (readonly [] extends V ? "empty-array" : never)
  | (Extract<V, ScalarDefault> extends never
      ? never
      : { readonly default: Extract<V, ScalarDefault> })
  | (Derived extends true ? "derived" : never);

type ShellWirePolicy<T, DerivedKeys extends keyof T> = {
  readonly [K in keyof T]-?: ShellFieldPolicy<T[K], K extends DerivedKeys ? true : false>;
};

type StringFieldKey<T> = {
  readonly [K in keyof T]-?: string extends Extract<T[K], string> ? K : never;
}[keyof T];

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

// Exhaustive against OrchestrationV2ThreadShell.Encoded; matches ProjectionStore.shellFromState defaults.
export const THREAD_SHELL_WIRE_POLICY = {
  createdBy: { default: "user" },
  creationSource: { default: "web" },
  id: "keep",
  projectId: "keep",
  title: "keep",
  providerInstanceId: "derived",
  modelSelection: "keep",
  runtimeMode: { default: "full-access" },
  interactionMode: { default: "default" },
  branch: "null",
  worktreePath: "null",
  linkedPullRequest: "keep",
  pullRequests: "keep",
  branchPullRequest: "keep",
  issues: "keep",
  lineage: "derived",
  forkedFrom: "null",
  activeProviderThreadId: "null",
  historyOrigin: "keep",
  linkOrigin: "keep",
  delegatedFrom: "keep",
  workflowRun: "keep",
  handoff: "keep",
  latestRunId: "null",
  latestRunRequestedAt: "null",
  latestRunStartedAt: "null",
  latestRunCompletedAt: "null",
  latestRunStopRequested: { default: false },
  latestRunBackgroundWake: { default: false },
  latestRunQuiet: { default: false },
  activeRunId: "null",
  activityRunStartedAt: "null",
  activityRunStatus: "null",
  blockedOnThreadWait: { default: false },
  handoffBlocked: "keep",
  status: { default: "idle" },
  lastError: "null",
  lastErrorClass: "null",
  lastErrorCode: "null",
  usageLimitResetAt: "null",
  pendingRuntimeRequest: "null",
  pendingGuestMessageCount: { default: 0 },
  latestVisibleMessage: "null",
  latestUserMessageAt: "null",
  latestUserAuthoredMessageAt: "null",
  hasActionableProposedPlan: { default: false },
  pendingBackgroundTasks: "empty-array",
  runningSubagentCount: "keep",
  providerInstanceHistory: "empty-array",
  goal: "null",
  itemCount: { default: 0 },
  visibleItemCount: "derived",
  createdAt: "keep",
  updatedAt: "derived",
  archivedAt: "null",
  settledOverride: "null",
  settledAt: "null",
  unsettledAt: "null",
  snoozedUntil: "null",
  snoozedAt: "null",
  limitRecovery: "null",
  pinnedAt: "null",
  autoSettleDisabledAt: "null",
  pinOrderKey: "null",
  activeOrderKey: "keep",
  activeOrderAt: "keep",
  tags: "keep",
  group: "keep",
  toolOverrides: "keep",
  lastVisitedAt: "null",
  opens: "null",
  titleRegeneration: "null",
  lastTitleRegeneration: "null",
  deletedAt: "null",
} as const satisfies ShellWirePolicy<ThreadShellEncoded, ThreadShellDerivedKey>;

export const PROJECT_SHELL_WIRE_POLICY = {
  id: "keep",
  title: "keep",
  hasCustomTitle: "keep",
  workspaceRoot: "keep",
  repositoryIdentity: "keep",
  defaultModelSelection: "null",
  defaultThreadEnvMode: "keep",
  autoPull: "keep",
  faviconPath: "keep",
  projectIcon: "keep",
  scripts: "empty-array",
  trackedFolders: "keep",
  pinnedAt: "keep",
  archivedAt: "keep",
  createdAt: "keep",
  updatedAt: "derived",
} as const satisfies ShellWirePolicy<ProjectShellEncoded, ProjectShellDerivedKey>;

type PolicyEntry =
  | "keep"
  | "null"
  | "empty-array"
  | "derived"
  | { readonly default: ScalarDefault };

interface CompiledShellDefaults {
  readonly nullKeys: ReadonlyArray<string>;
  readonly valueDefaults: ReadonlyArray<readonly [string, ScalarDefault]>;
  readonly emptyArrayKeys: ReadonlyArray<string>;
  readonly policyByKey: ReadonlyMap<string, PolicyEntry>;
}

function compilePolicyDefaults(
  policy: Readonly<Record<string, PolicyEntry>>,
): CompiledShellDefaults {
  const nullKeys: Array<string> = [];
  const valueDefaults: Array<readonly [string, ScalarDefault]> = [];
  const emptyArrayKeys: Array<string> = [];
  const policyByKey = new Map<string, PolicyEntry>();
  for (const [key, entry] of Object.entries(policy)) {
    policyByKey.set(key, entry);
    if (entry === "null") {
      nullKeys.push(key);
    } else if (entry === "empty-array") {
      emptyArrayKeys.push(key);
    } else if (typeof entry === "object") {
      valueDefaults.push([key, entry.default]);
    }
  }
  return { nullKeys, valueDefaults, emptyArrayKeys, policyByKey };
}

const THREAD_SHELL_DEFAULTS = compilePolicyDefaults(THREAD_SHELL_WIRE_POLICY);
const PROJECT_SHELL_DEFAULTS = compilePolicyDefaults(PROJECT_SHELL_WIRE_POLICY);
const LINEAGE_NULL_KEYS: ReadonlyArray<keyof ThreadLineageEncoded> = [
  "parentThreadId",
  "relationshipToParent",
];
const LINEAGE_NULL_KEY_SET: ReadonlySet<string> = new Set(LINEAGE_NULL_KEYS);

function isDefaultCompactedValue(
  key: string,
  value: unknown,
  policyByKey: ReadonlyMap<string, PolicyEntry>,
): boolean {
  const entry = policyByKey.get(key);
  if (entry === undefined || entry === "keep" || entry === "derived") return false;
  if (entry === "null") return value === null;
  if (entry === "empty-array") return Array.isArray(value) && value.length === 0;
  return value === entry.default;
}

function expandByDefaults(row: JsonObject, defaults: CompiledShellDefaults): void {
  for (const key of defaults.nullKeys) {
    if (!(key in row)) row[key] = null;
  }
  for (const [key, fallback] of defaults.valueDefaults) {
    if (!(key in row)) row[key] = fallback;
  }
  for (const key of defaults.emptyArrayKeys) {
    if (!(key in row)) row[key] = [];
  }
}

function compactThreadShell(row: JsonObject): JsonObject {
  const itemCount = typeof row.itemCount === "number" ? row.itemCount : 0;
  const updatedAtBaseline = typeof row.settledAt === "string" ? row.settledAt : row.createdAt;
  const modelSelection = row.modelSelection;
  const omitProviderInstanceId =
    isObject(modelSelection) &&
    typeof modelSelection.instanceId === "string" &&
    row.providerInstanceId === modelSelection.instanceId;
  const omitVisibleItemCount = row.visibleItemCount === itemCount;
  const omitUpdatedAt =
    typeof updatedAtBaseline === "string" && row.updatedAt === updatedAtBaseline;

  const out: JsonObject = {};
  const policyByKey = THREAD_SHELL_DEFAULTS.policyByKey;
  for (const key in row) {
    if (!Object.hasOwn(row, key)) continue;
    const value = row[key];
    if (isDefaultCompactedValue(key, value, policyByKey)) continue;
    if (key === "providerInstanceId" && omitProviderInstanceId) continue;
    if (key === "visibleItemCount" && omitVisibleItemCount) continue;
    if (key === "updatedAt" && omitUpdatedAt) continue;
    if (key === "lineage" && isObject(value)) {
      let lineage: JsonObject | undefined;
      for (const lineageKey in value) {
        if (!Object.hasOwn(value, lineageKey)) continue;
        const lineageValue = value[lineageKey];
        if (lineageValue === undefined) continue;
        if (lineageValue === null && LINEAGE_NULL_KEY_SET.has(lineageKey)) continue;
        if (lineageKey === "rootThreadId" && lineageValue === row.id) continue;
        lineage ??= {};
        lineage[lineageKey] = lineageValue;
      }
      if (lineage !== undefined) out.lineage = lineage;
      continue;
    }
    out[key] = value;
  }
  return out;
}

function expandThreadShell(row: JsonObject): void {
  expandByDefaults(row, THREAD_SHELL_DEFAULTS);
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
    for (const key of LINEAGE_NULL_KEYS) {
      if (!(key in row.lineage)) row.lineage[key] = null;
    }
    if (!("rootThreadId" in row.lineage) && typeof row.id === "string") {
      row.lineage.rootThreadId = row.id;
    }
  }
}

function compactProjectShell(row: JsonObject): JsonObject {
  const omitUpdatedAt = typeof row.createdAt === "string" && row.updatedAt === row.createdAt;
  const out: JsonObject = {};
  const policyByKey = PROJECT_SHELL_DEFAULTS.policyByKey;
  for (const key in row) {
    if (!Object.hasOwn(row, key)) continue;
    const value = row[key];
    if (isDefaultCompactedValue(key, value, policyByKey)) continue;
    if (key === "updatedAt" && omitUpdatedAt) continue;
    out[key] = value;
  }
  return out;
}

function expandProjectShell(row: JsonObject): void {
  expandByDefaults(row, PROJECT_SHELL_DEFAULTS);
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

const PROJECT_INTERN_KEYS: ReadonlyArray<StringFieldKey<ProjectShellEncoded>> = [
  "id",
  "workspaceRoot",
];
const THREAD_INTERN_KEYS: ReadonlyArray<StringFieldKey<ThreadShellEncoded>> = [
  "id",
  "projectId",
  "providerInstanceId",
  "branch",
  "worktreePath",
  "activeProviderThreadId",
  "latestRunId",
  "activeRunId",
];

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
        unpackColumns(raw);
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
        const wantColumns = encoded.columns === true;
        if (!wantCompact && !wantIds && !wantColumns) return encoded;
        const {
          compactShell: _compactShell,
          idTable: _idTable,
          columns: _columns,
          ...rest
        } = encoded;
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

        return wantColumns ? packColumns(out) : out;
      }),
    }),
  );
};
