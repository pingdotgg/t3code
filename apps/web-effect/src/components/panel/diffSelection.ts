import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { readStoredText, storedJson, storedString } from "../../lib/storage.ts";
import { appsWebPersistedState } from "./appsWebPanels.ts";

const DiffSelection = Schema.Struct({
  scope: Schema.String,
  baseRef: Schema.String,
  /** A turn's repository section, as apps/web keeps it on the turn's selection. */
  repository: Schema.optional(Schema.String),
  /** The repository the Git scopes read, by its tracked path; null is the thread's folder. */
  gitRepository: Schema.optional(Schema.NullOr(Schema.String)),
  /** The file picked inside a turn's diff, as apps/web's turn selection keeps its `filePath`. */
  file: Schema.optional(Schema.String),
});
export type DiffSelection = typeof DiffSelection.Type;

/**
 * A thread's Diff selection, kept across sessions as apps/web's diff panel store keeps it. An
 * empty `baseRef` compares against the server's default base; the thread's Changes totals read
 * the same base.
 */
export const storedDiffSelection = (threadKey: string) =>
  storedJson(`t3code.effect.diffPanel.selection.${threadKey}`, DiffSelection);

const APPS_WEB_DIFF_PANEL_KEY = "t3code:diff-panel-state:v1";

/** The scope picked last in the panel's menu, as apps/web's `defaultScope`; threads without their own pick open on it. */
const DiffDefaultScope = Schema.Literals(["branch", "unstaged", "latest-turn"]);
export type DiffDefaultScope = typeof DiffDefaultScope.Type;

export const storedDiffDefaultScope = storedString(
  "t3code.effect.diffPanel.defaultScope",
  DiffDefaultScope,
);

const decodeDefaultScope = Schema.decodeUnknownOption(
  Schema.Struct({ defaultScope: DiffDefaultScope }),
);

/** This app's default scope, else apps/web's, else the branch. */
export const readDiffDefaultScope = (): DiffDefaultScope =>
  Option.match(storedDiffDefaultScope.read(), {
    onSome: (scope) => scope,
    onNone: () =>
      Option.match(
        decodeDefaultScope(appsWebPersistedState(readStoredText(APPS_WEB_DIFF_PANEL_KEY))),
        { onNone: () => "branch", onSome: (state) => state.defaultScope },
      ),
  });

/** A turn kept by its run, as apps/web keeps it, until the thread's turns load: `run:<id>`. */
export const RUN_SCOPE_PREFIX = "run:";

/** A turn's scope, by its number or, until the turns load, by its run. */
export const isTurnScope = (scope: string) =>
  scope.startsWith("turn:") || scope.startsWith(RUN_SCOPE_PREFIX);

const AppsWebSelection = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("branch"), baseRef: Schema.NullOr(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("unstaged") }),
  Schema.Struct({
    kind: Schema.Literal("commit"),
    sha: Schema.String,
    baseRef: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({ kind: Schema.Literal("tool-call"), itemId: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("turn"),
    turnId: Schema.String,
    repository: Schema.optional(Schema.String),
  }),
]);
const AppsWebDiffPanels = Schema.Struct({
  byThreadKey: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  branchBaseRefByThreadKey: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  gitRepositoryPathByThreadKey: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const decodePanels = Schema.decodeUnknownOption(AppsWebDiffPanels);
const decodeSelection = Schema.decodeUnknownOption(AppsWebSelection);
const stringOr = (value: unknown, fallback: string) =>
  typeof value === "string" ? value : fallback;

/**
 * apps/web's Diff selection for the thread `threadKey` (its scoped key) in this panel's shape, or
 * null when it kept none. A turn's selection names its run, which the panel places among the
 * thread's turns once they load.
 */
export const diffSelectionFromAppsWeb = (
  state: Readonly<Record<string, unknown>> | null,
  threadKey: string,
): DiffSelection | null =>
  Option.match(decodePanels(state), {
    onNone: () => null,
    onSome: (panels) => {
      const selection = Option.getOrNull(decodeSelection(panels.byThreadKey?.[threadKey]));
      const branchBase = stringOr(panels.branchBaseRefByThreadKey?.[threadKey], "");
      const repository = panels.gitRepositoryPathByThreadKey?.[threadKey];
      const gitRepository = typeof repository === "string" ? repository : null;
      if (selection === null && branchBase === "" && gitRepository === null) return null;
      const chosen = (() => {
        switch (selection?.kind) {
          case "branch":
            return { scope: "branch", baseRef: selection.baseRef ?? "" };
          case "unstaged":
            return { scope: "unstaged", baseRef: branchBase };
          case "commit":
            return { scope: `commit:${selection.sha}`, baseRef: selection.baseRef ?? branchBase };
          case "tool-call":
            return { scope: `tool-call:${selection.itemId}`, baseRef: branchBase };
          case "turn":
            return {
              scope: `${RUN_SCOPE_PREFIX}${selection.turnId}`,
              baseRef: branchBase,
              ...(selection.repository === undefined ? {} : { repository: selection.repository }),
            };
          default:
            return { scope: "branch", baseRef: branchBase };
        }
      })();
      return { ...chosen, gitRepository };
    },
  });

/** What this app saved for the thread's Diff, else what apps/web kept for it. */
export const readDiffSelection = (
  threadKey: string,
  thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
): { readonly selection: DiffSelection | null; readonly fromAppsWeb: boolean } =>
  Option.match(storedDiffSelection(threadKey).read(), {
    onSome: (selection) => ({ selection, fromAppsWeb: false }),
    onNone: () => {
      const selection =
        thread === null
          ? null
          : diffSelectionFromAppsWeb(
              appsWebPersistedState(readStoredText(APPS_WEB_DIFF_PANEL_KEY)),
              scopedThreadKey(thread),
            );
      return { selection, fromAppsWeb: selection !== null };
    },
  });
