import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";

import { readStoredText, writeStoredText } from "../../lib/storage.ts";

// apps/web's diff panel store (`t3code:diff-panel-state:v1`), which both apps read and write: each
// thread's selection by its scoped key, the branch base and repository it compares, and the
// scope picked last in the menu.
const STORE_KEY = "t3code:diff-panel-state:v1";
const STORE_VERSION = 2;

/** A thread's Diff selection in this panel's terms. */
export interface DiffSelection {
  /** "branch", "unstaged", "turn:<count>", "run:<id>", "commit:<sha>" or "tool-call:<item id>". */
  readonly scope: string;
  /** The branch base; empty compares against the server's default base. */
  readonly baseRef: string;
  /** A turn's repository section. */
  readonly repository?: string;
  /** The repository the Git scopes read, by its tracked path; null is the thread's folder. */
  readonly gitRepository?: string | null;
  /** The file picked inside a turn's diff. */
  readonly file?: string;
}

/** The scope picked last in the panel's menu; threads without their own pick open on it. */
const DiffDefaultScope = Schema.Literals(["branch", "unstaged", "latest-turn"]);
export type DiffDefaultScope = typeof DiffDefaultScope.Type;

/** A turn kept by its run, as apps/web keeps it, until the thread's turns load: `run:<id>`. */
export const RUN_SCOPE_PREFIX = "run:";

/** A turn's scope, by its number or, until the turns load, by its run. */
export const isTurnScope = (scope: string) =>
  scope.startsWith("turn:") || scope.startsWith(RUN_SCOPE_PREFIX);

const SavedSelection = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("branch"), baseRef: Schema.NullOr(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("unstaged") }),
  Schema.Struct({ kind: Schema.Literal("latest-turn") }),
  Schema.Struct({
    kind: Schema.Literal("commit"),
    sha: Schema.String,
    baseRef: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    kind: Schema.Literal("tool-call"),
    threadId: Schema.String,
    itemId: Schema.String,
    revision: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("turn"),
    turnId: Schema.String,
    filePath: Schema.optional(Schema.NullOr(Schema.String)),
    // apps/web names each reveal with a UUID; selections saved by older versions hold a number.
    revealRequestId: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
    repository: Schema.optional(Schema.String),
  }),
]);
type SavedSelection = typeof SavedSelection.Type;

const Records = Schema.optional(Schema.Record(Schema.String, Schema.Unknown));
const decodeState = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      state: Schema.Struct({
        byThreadKey: Records,
        defaultScope: Schema.optional(Schema.Unknown),
        branchBaseRefByThreadKey: Records,
        gitRepositoryPathByThreadKey: Records,
      }),
    }),
  ),
);
const decodeSelection = Schema.decodeUnknownOption(SavedSelection);
const decodeDefaultScope = Schema.decodeUnknownOption(DiffDefaultScope);
const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const readState = () => Option.getOrNull(decodeState(readStoredText(STORE_KEY) ?? ""))?.state;

const stringOr = (value: unknown, fallback: string) =>
  typeof value === "string" ? value : fallback;

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** The scope the panel's menu picked last, as apps/web saves it; the branch when none. */
export const readDiffDefaultScope = (): DiffDefaultScope =>
  Option.getOrElse(decodeDefaultScope(readState()?.defaultScope), () => "branch" as const);

/**
 * The thread's saved Diff selection in this panel's terms, or null when apps/web's store keeps
 * none. A turn names its run, which the panel places among the thread's turns once they load;
 * the latest turn reads as no selection, so the panel opens on its default.
 */
export const readDiffSelection = (thread: ThreadRef): DiffSelection | null => {
  const state = readState();
  if (state === undefined) return null;
  const key = scopedThreadKey(thread);
  const selection = Option.getOrNull(decodeSelection(state.byThreadKey?.[key]));
  const branchBase = stringOr(state.branchBaseRefByThreadKey?.[key], "");
  const repository = state.gitRepositoryPathByThreadKey?.[key];
  const gitRepository = typeof repository === "string" ? repository : null;
  if (selection === null && branchBase === "" && gitRepository === null) return null;
  const chosen = ((): Omit<DiffSelection, "gitRepository"> | null => {
    switch (selection?.kind) {
      case "branch":
        return { scope: "branch", baseRef: selection.baseRef ?? "" };
      case "unstaged":
        return { scope: "unstaged", baseRef: branchBase };
      case "latest-turn":
        return null;
      case "commit":
        return { scope: `commit:${selection.sha}`, baseRef: selection.baseRef ?? branchBase };
      case "tool-call":
        return { scope: `tool-call:${selection.itemId}`, baseRef: branchBase };
      case "turn":
        return {
          scope: `${RUN_SCOPE_PREFIX}${selection.turnId}`,
          baseRef: branchBase,
          ...(selection.repository === undefined ? {} : { repository: selection.repository }),
          ...(selection.filePath == null ? {} : { file: selection.filePath }),
        };
      default:
        return { scope: "branch", baseRef: branchBase };
    }
  })();
  return chosen === null ? null : { ...chosen, gitRepository };
};

/** The selection as apps/web saves it; null where the turn's run isn't known yet. */
const savedSelectionOf = (
  thread: ThreadRef,
  selection: DiffSelection,
  runOf: (count: number) => string | undefined,
): SavedSelection | null => {
  const { scope } = selection;
  const baseRef = selection.baseRef === "" ? null : selection.baseRef;
  if (scope === "branch") return { kind: "branch", baseRef };
  if (scope === "unstaged") return { kind: "unstaged" };
  if (scope.startsWith("commit:")) return { kind: "commit", sha: scope.slice(7), baseRef };
  if (scope.startsWith("tool-call:")) {
    // apps/web refreshes the revision from the thread's items when it reads the selection.
    return { kind: "tool-call", threadId: thread.threadId, itemId: scope.slice(10), revision: "" };
  }
  const turnId = scope.startsWith(RUN_SCOPE_PREFIX)
    ? scope.slice(RUN_SCOPE_PREFIX.length)
    : scope.startsWith("turn:")
      ? runOf(Number(scope.slice(5)))
      : undefined;
  if (turnId === undefined) return null;
  return {
    kind: "turn",
    turnId,
    filePath: selection.file ?? null,
    revealRequestId: 0,
    ...(selection.repository === undefined || selection.repository === ""
      ? {}
      : { repository: selection.repository }),
  };
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordOf = (value: unknown): Readonly<Record<string, unknown>> =>
  isRecord(value) ? value : {};

/** Rewrites apps/web's store with `change` applied to its `state`, keeping every other field. */
const updateStore = (
  change: (state: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>,
) => {
  const file: Readonly<Record<string, unknown>> = Option.getOrElse(
    decodeFile(readStoredText(STORE_KEY) ?? ""),
    () => ({}),
  );
  const state = recordOf(file.state);
  writeStoredText(
    STORE_KEY,
    JSON.stringify({
      ...file,
      state: change({
        byThreadKey: {},
        defaultScope: "branch",
        branchBaseRefByThreadKey: {},
        gitRepositoryPathByThreadKey: {},
        ...state,
      }),
      version: file.version ?? STORE_VERSION,
    }),
  );
};

const without = (record: Readonly<Record<string, unknown>>, key: string) => {
  const { [key]: _removed, ...rest } = record;
  return rest;
};

/** Saves a thread's Diff selection in apps/web's store. */
export const SaveDiffSelection = Command.make(
  "t3/diff/SaveDiffSelection",
  {
    args: {
      environmentId: EnvironmentId,
      threadId: ThreadId,
      scope: Schema.String,
      baseRef: Schema.String,
      repository: Schema.String,
      gitRepository: Schema.NullOr(Schema.String),
      file: Schema.NullOr(Schema.String),
      /** The thread's turns' runs, by turn count, for a turn picked by its number. */
      runs: Schema.Record(Schema.String, Schema.String),
    },
  },
  ({ environmentId, threadId, scope, baseRef, repository, gitRepository, file, runs }) =>
    Effect.sync(() => {
      const thread = { environmentId, threadId };
      const key = scopedThreadKey(thread);
      const saved = savedSelectionOf(
        thread,
        { scope, baseRef, repository, ...(file === null ? {} : { file }) },
        (count) => runs[String(count)],
      );
      updateStore((state) => {
        const repositories = recordOf(state.gitRepositoryPathByThreadKey);
        return {
          ...state,
          byThreadKey:
            saved === null ? state.byThreadKey : { ...recordOf(state.byThreadKey), [key]: saved },
          branchBaseRefByThreadKey: {
            ...recordOf(state.branchBaseRefByThreadKey),
            [key]: baseRef === "" ? null : baseRef,
          },
          gitRepositoryPathByThreadKey:
            gitRepository === null
              ? without(repositories, key)
              : { ...repositories, [key]: gitRepository },
        };
      });
      return Component.noop;
    }),
);

/** Saves the scope the panel's menu picked, which threads without their own pick open on. */
export const SaveDiffDefaultScope = Command.make(
  "t3/diff/SaveDiffDefaultScope",
  { args: { scope: DiffDefaultScope } },
  ({ scope }) =>
    Effect.sync(() => {
      updateStore((state) => ({ ...state, defaultScope: scope }));
      return Component.noop;
    }),
);
