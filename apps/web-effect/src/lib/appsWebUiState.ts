import { normalizeProjectPathForComparison } from "@t3tools/client-runtime/state/projects";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PullRequestMergeMethod } from "@t3tools/contracts/pullRequest";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { readStoredText, writeStoredText } from "./storage.ts";

// apps/web's uiStateStore, which both apps read and write under its key: the sidebar's folders,
// filter and manual order, the default pairing endpoint and the last merge method.
const UI_STATE_KEY = "t3code:ui-state:v1";
// apps/web's per-tab copy of the project filter, so a reload keeps this tab's own filter.
const TAB_PROJECT_SCOPE_KEY = "t3code:sidebar-project-scope:v1";
const LEGACY_UI_STATE_KEYS = [
  "t3code:renderer-state:v8",
  "t3code:renderer-state:v7",
  "t3code:renderer-state:v6",
  "t3code:renderer-state:v5",
  "t3code:renderer-state:v4",
  "t3code:renderer-state:v3",
  "codething:renderer-state:v4",
  "codething:renderer-state:v3",
  "codething:renderer-state:v2",
  "codething:renderer-state:v1",
];

const LEGACY_PROJECT_CWD_PREFIX = "legacy-project-cwd:";
export const LEGACY_PROJECT_EXPANSION_DEFAULT_KEY = "legacy-project-expansion-default";

/** apps/web's legacyProjectCwdPreferenceKey. */
export const legacyProjectCwdPreferenceKey = (cwd: string) =>
  `${LEGACY_PROJECT_CWD_PREFIX}${normalizeProjectPathForComparison(cwd)}`;

export interface UiState {
  readonly projectExpandedById: Readonly<Record<string, boolean>>;
  readonly projectOrder: ReadonlyArray<string>;
  readonly sidebarProjectScopeKeys: ReadonlyArray<string>;
  /** The machines whose projects and threads the sidebar hides. */
  readonly sidebarExcludedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly threadLastVisitedAtById: Readonly<Record<string, string>>;
  readonly defaultAdvertisedEndpointKey: string | null;
  readonly pullRequestMergeMethod: PullRequestMergeMethod;
}

const INITIAL_UI_STATE: UiState = {
  projectExpandedById: {},
  projectOrder: [],
  sidebarProjectScopeKeys: [],
  sidebarExcludedEnvironmentIds: [],
  threadLastVisitedAtById: {},
  defaultAdvertisedEndpointKey: null,
  pullRequestMergeMethod: "merge",
};

const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const isMergeMethod = Schema.is(PullRequestMergeMethod);
const isEnvironmentId = Schema.is(EnvironmentId);

const stringsOf = (value: unknown): Array<string> =>
  Array.isArray(value)
    ? [
        ...new Set(
          value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
        ),
      ]
    : [];

const recordOf = <A>(value: unknown, keep: (entry: unknown) => entry is A): Record<string, A> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, A] => entry[0].length > 0 && keep(entry[1]),
        ),
      )
    : {};
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isTimestamp = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));

/** apps/web's parsePersistedState. */
export const parseUiState = (raw: string): UiState =>
  Option.match(decodeFile(raw), {
    onNone: () => INITIAL_UI_STATE,
    onSome: (parsed) => {
      const projectExpandedById: Record<string, boolean> =
        parsed.projectExpandedById === undefined
          ? {}
          : recordOf(parsed.projectExpandedById, isBoolean);
      if (parsed.projectExpandedById === undefined) {
        for (const cwd of stringsOf(parsed.collapsedProjectCwds)) {
          projectExpandedById[legacyProjectCwdPreferenceKey(cwd)] = false;
        }
        const expanded = stringsOf(parsed.expandedProjectCwds);
        for (const cwd of expanded) projectExpandedById[legacyProjectCwdPreferenceKey(cwd)] = true;
        if (!Array.isArray(parsed.collapsedProjectCwds) && expanded.length > 0) {
          projectExpandedById[LEGACY_PROJECT_EXPANSION_DEFAULT_KEY] = false;
        }
      }
      const key = parsed.defaultAdvertisedEndpointKey;
      return {
        projectExpandedById,
        projectOrder:
          parsed.projectOrder === undefined
            ? stringsOf(parsed.projectOrderCwds).map(legacyProjectCwdPreferenceKey)
            : stringsOf(parsed.projectOrder),
        threadLastVisitedAtById: recordOf(parsed.threadLastVisitedAtById, isTimestamp),
        defaultAdvertisedEndpointKey: typeof key === "string" && key.length > 0 ? key : null,
        sidebarProjectScopeKeys: stringsOf(
          parsed.sidebarProjectScopeKeys ?? [parsed.sidebarProjectScopeKey],
        ),
        sidebarExcludedEnvironmentIds: stringsOf(parsed.sidebarExcludedEnvironmentIds).filter(
          isEnvironmentId,
        ),
        pullRequestMergeMethod: isMergeMethod(parsed.pullRequestMergeMethod)
          ? parsed.pullRequestMergeMethod
          : INITIAL_UI_STATE.pullRequestMergeMethod,
      };
    },
  });

/** apps/web's UI state file: its current key, else the first older file it finds, or null. */
const readUiStateText = (): string | null => {
  for (const key of [UI_STATE_KEY, ...LEGACY_UI_STATE_KEYS]) {
    const raw = readStoredText(key);
    if (raw !== null && raw.length > 0) return raw;
  }
  return null;
};

let lastRead: { readonly raw: string; readonly state: UiState } | null = null;

/** apps/web's readPersistedState; parsed again only when the saved text changed. */
export const readUiState = (): UiState => {
  const raw = readUiStateText();
  if (raw === null) return INITIAL_UI_STATE;
  if (lastRead?.raw !== raw) lastRead = { raw, state: parseUiState(raw) };
  return lastRead.state;
};

const decodeStrings = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);
const writeTabProjectScope = (keys: ReadonlyArray<string>) =>
  writeStoredText(TAB_PROJECT_SCOPE_KEY, JSON.stringify(keys), "session");

/**
 * apps/web's readInitialState project filter: this tab's own copy, which a reload keeps. A new tab
 * or app launch starts from the shared copy and seeds its own from it.
 */
export const readTabProjectScopeKeys = (): ReadonlyArray<string> => {
  const raw = readStoredText(TAB_PROJECT_SCOPE_KEY, "session");
  const own = raw === null ? Option.none() : decodeStrings(raw);
  if (Option.isSome(own)) return stringsOf(own.value);
  const shared = readUiState().sidebarProjectScopeKeys;
  writeTabProjectScope(shared);
  return shared;
};

/** apps/web's persistState file. */
const serializeUiState = (state: UiState) =>
  JSON.stringify({
    projectExpandedById: state.projectExpandedById,
    projectOrder: state.projectOrder,
    threadLastVisitedAtById: state.threadLastVisitedAtById,
    defaultAdvertisedEndpointKey: state.defaultAdvertisedEndpointKey,
    sidebarProjectScopeKeys: state.sidebarProjectScopeKeys,
    sidebarExcludedEnvironmentIds: state.sidebarExcludedEnvironmentIds,
    // Older clients read only this field.
    sidebarProjectScopeKey:
      state.sidebarProjectScopeKeys.length === 1
        ? (state.sidebarProjectScopeKeys[0] ?? null)
        : null,
    pullRequestMergeMethod: state.pullRequestMergeMethod,
  });

const Strings = Schema.Array(Schema.String);
export const UiStateChange = Schema.Union([
  Schema.TaggedStruct("SetDefaultEndpoint", { key: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct("SetMergeMethod", { method: PullRequestMergeMethod }),
  Schema.TaggedStruct("SetProjectExpanded", { ids: Strings, expanded: Schema.Boolean }),
  Schema.TaggedStruct("SetProjectScopeKeys", { keys: Strings }),
  /** apps/web's environment filter change: the hidden machines and the filter it leaves. */
  Schema.TaggedStruct("SetEnvironmentFilter", {
    excluded: Schema.Array(EnvironmentId),
    keys: Strings,
  }),
  Schema.TaggedStruct("SetProjectOrder", { order: Strings }),
]);
export type UiStateChange = typeof UiStateChange.Type;

const sameStrings = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

/** apps/web's uiStateStore setters; the state itself when nothing changes. */
function applyUiStateChange(state: UiState, change: UiStateChange): UiState {
  switch (change._tag) {
    case "SetDefaultEndpoint": {
      const key = change.key !== null && change.key.length > 0 ? change.key : null;
      return state.defaultAdvertisedEndpointKey === key
        ? state
        : { ...state, defaultAdvertisedEndpointKey: key };
    }
    case "SetMergeMethod":
      return state.pullRequestMergeMethod === change.method
        ? state
        : { ...state, pullRequestMergeMethod: change.method };
    case "SetProjectExpanded": {
      const changed = change.ids.filter((id) => state.projectExpandedById[id] !== change.expanded);
      if (changed.length === 0) return state;
      const projectExpandedById = { ...state.projectExpandedById };
      for (const id of changed) projectExpandedById[id] = change.expanded;
      return { ...state, projectExpandedById };
    }
    case "SetProjectOrder":
      return sameStrings(change.order, state.projectOrder)
        ? state
        : { ...state, projectOrder: change.order };
    case "SetProjectScopeKeys": {
      const keys = stringsOf(change.keys);
      return sameStrings(keys, state.sidebarProjectScopeKeys)
        ? state
        : { ...state, sidebarProjectScopeKeys: keys };
    }
    case "SetEnvironmentFilter": {
      const keys = stringsOf(change.keys);
      const excluded = stringsOf(change.excluded).filter(isEnvironmentId);
      return sameStrings(keys, state.sidebarProjectScopeKeys) &&
        sameStrings(excluded, state.sidebarExcludedEnvironmentIds)
        ? state
        : { ...state, sidebarProjectScopeKeys: keys, sidebarExcludedEnvironmentIds: excluded };
    }
  }
}

/**
 * Applies `change` to apps/web's UI state as it is saved now and saves it as apps/web does: the
 * whole file under its key, the older renderer-state files it replaces cleared.
 */
export const UpdateUiState = Command.make(
  "t3/UpdateUiState",
  { args: { change: UiStateChange } },
  ({ change }) =>
    Effect.sync(() => {
      const before = readUiState();
      const after = applyUiStateChange(before, change);
      if (change._tag === "SetProjectScopeKeys" || change._tag === "SetEnvironmentFilter") {
        writeTabProjectScope(stringsOf(change.keys));
      }
      if (after !== before && writeStoredText(UI_STATE_KEY, serializeUiState(after))) {
        for (const key of LEGACY_UI_STATE_KEYS) writeStoredText(key, null);
      }
      return Component.noop;
    }),
);

/**
 * apps/web's reorderProjects: `projectOrder` with the group at `from` moved to `to`. Each group's
 * `order` keys come in pairs, a member's physical key then its pre-v1 path key; a saved path key
 * is upgraded to its physical key, and a project that isn't loaded keeps its saved slot.
 */
export function reorderedProjectOrder(
  projectOrder: ReadonlyArray<string>,
  groups: ReadonlyArray<ReadonlyArray<string>>,
  from: number,
  to: number,
): ReadonlyArray<string> {
  const dragged = groups[from];
  if (from === to || dragged === undefined || groups[to] === undefined) return projectOrder;
  const pairs = groups
    .toSpliced(from, 1)
    .toSpliced(to, 0, dragged)
    .flatMap((keys) =>
      keys.flatMap((key, index) =>
        index % 2 === 0 ? [[key, keys[index + 1] ?? key] as const] : [],
      ),
    );
  const ordered = pairs.map(([physical]) => physical);
  const byPath = new Map(pairs.map(([physical, path]) => [path, physical]));
  const saved = new Set(projectOrder.map((key) => byPath.get(key) ?? key));
  const loaded = new Set(ordered);
  let index = 0;
  const kept = Array.from(saved, (key) => (loaded.has(key) ? (ordered[index++] ?? key) : key));
  return kept.concat(ordered.slice(index));
}
