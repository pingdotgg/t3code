import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  type KeybindingCommand,
  ORCHESTRATION_V2_WS_METHODS,
  type PreviewForwardedShortcut,
  ProjectId,
  type ResolvedKeybindingsConfig,
  ThreadId,
} from "@t3tools/contracts";
import { Command } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AtomRegistry } from "effect/reactivity";
import { msg } from "gt-i18n";

import { messagesFor } from "../../i18n/messages.ts";
import { desktopBridge } from "../../lib/desktop.ts";
import { shortcutsForCommand } from "../../lib/keybindings.ts";
import { storedJson } from "../../lib/storage.ts";
import * as Environments from "../../services/Environments.ts";
import { Toaster } from "../../ui/Toaster.ts";
import {
  ClosedView,
  closedViewsAtom,
  ownerKey,
  pendingPanelRestoresAtom,
  planNextReopen,
  type ReopenOwnerState,
  writeClosedViews,
} from "../panel/closedViews.ts";
import { rightPanelStorageKey } from "../panel/panelFront.ts";
import { listDraftSessions } from "../sidebar/draftSessions.ts";
import { storedIssueSearch } from "../issue/issueListPreferences.ts";
import { storedListSearch } from "../pullRequest/pullRequestListPreferences.ts";
import { AppRoute, DraftId, threadRoute } from "../../routes.ts";

/** What the app knows when the reopen is asked for. */
export const ReopenContext = Schema.Struct({
  /** Whether the computers this client knows are listed yet. */
  catalogReady: Schema.Boolean,
  environments: Schema.Array(EnvironmentId),
  /** Computers whose thread list has loaded, so an owner it lacks is gone. */
  liveEnvironments: Schema.Array(EnvironmentId),
  threads: Schema.Array(
    Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId, projectId: ProjectId }),
  ),
  /** Right-panel keys whose panel is open, as the right-panel store saves them. */
  openPanels: Schema.Array(Schema.String),
});
export type ReopenContext = typeof ReopenContext.Type;

const SavedTabs = Schema.Struct({ surfaces: Schema.Array(Schema.Struct({ id: Schema.String })) });

/** The tab ids a thread's panel saved, as DiffView keeps them. */
const savedTabIds = (threadId: string): ReadonlyArray<string> =>
  Option.match(storedJson(rightPanelStorageKey(threadId), SavedTabs).read(), {
    onNone: () => [],
    onSome: (saved) => saved.surfaces.map((surface) => surface.id),
  });

/**
 * apps/web keeps a draft's panel under the thread the draft starts as, so a closed tab names
 * that thread: while the draft is unsent, the tab belongs to the draft and reopens on its page.
 */
export const withDraftOwner =
  (
    sessions: ReadonlyArray<{
      readonly draftId: string;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId | undefined;
    }>,
  ) =>
  (view: ClosedView): ClosedView => {
    if (view._tag !== "PanelTab" && view._tag !== "Browser") return view;
    const owner = view.owner;
    if (owner._tag !== "Thread") return view;
    const session = sessions.find(
      (row) => row.threadId === owner.threadId && row.environmentId === owner.environmentId,
    );
    return session === undefined
      ? view
      : {
          ...view,
          owner: {
            _tag: "Draft",
            draftId: session.draftId,
            environmentId: owner.environmentId,
            threadId: owner.threadId,
          },
        };
  };

/** A thread's family as its computer reads it, or null when it did not arrive. */
type Families = ReadonlyMap<string, ReadonlyArray<ThreadId> | null>;

/** apps/web's planReopen owner state, from what the app knows and the panels saved. */
export const reopenOwnerStateOf =
  (context: ReopenContext, drafts: ReadonlySet<string>, families: Families) =>
  (view: ClosedView): ReopenOwnerState => {
    if (view._tag === "PullRequestTab" || view._tag === "IssueTab") {
      return {
        environmentKnown: true,
        catalogReady: true,
        ownerExists: true,
        sideChatExists: true,
        shellLive: true,
        alreadyOpen: false,
      };
    }
    const owner = view.owner;
    const key = ownerKey(owner);
    const tabId = view._tag === "PanelTab" ? view.surface.id : null;
    const shellLive = context.liveEnvironments.includes(owner.environmentId);
    const family = families.get(key);
    const sideChat =
      view._tag === "PanelTab" && view.surface.kind === "thread" ? view.surface.path : null;
    return {
      environmentKnown: context.environments.includes(owner.environmentId),
      catalogReady: context.catalogReady,
      // The shell leaves older settled threads out: an owner it does not list counts until its
      // family, read before restoring, says whether it is there.
      ownerExists:
        owner._tag === "Draft"
          ? drafts.has(owner.draftId)
          : listedIn(context, owner) ||
            (family === undefined ? shellLive : family !== null && family.includes(owner.threadId)),
      // A side chat tab whose thread was deleted does not come back.
      sideChatExists:
        sideChat === null || family === undefined || family === null || family.includes(sideChat),
      shellLive,
      // A browser tab opens a new session, so it is never open already.
      alreadyOpen:
        tabId !== null &&
        context.openPanels.includes(key) &&
        savedTabIds(owner.threadId).includes(tabId),
    };
  };

const listedIn = (
  context: ReopenContext,
  owner: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
) =>
  context.threads.some(
    (thread) => thread.environmentId === owner.environmentId && thread.threadId === owner.threadId,
  );

/**
 * apps/web's reopenNext: forgets closed views that are gone or open already, and reopens the
 * newest one left. A panel's tab goes back into that panel at once, wherever the panel is, as
 * apps/web's right-panel store holds it; the app then shows the panel.
 */
export class ReopenClosedView extends Command.Service<ReopenClosedView>()("t3/ReopenClosedView", {
  args: { context: ReopenContext, locale: Schema.String },
  success: Schema.Struct({ view: Schema.NullOr(ClosedView) }),
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const registry = yield* AtomRegistry.AtomRegistry;
      const environments = yield* Environments.Environments;
      const toaster = yield* Toaster;
      // apps/web's readThreadFamily: the family has rows the shell leaves out.
      const readFamily = (environmentId: EnvironmentId, threadId: ThreadId) =>
        environments.rpc(environmentId).client.pipe(
          Effect.flatMap((client) =>
            client[ORCHESTRATION_V2_WS_METHODS.getThreadFamily]({ threadId }),
          ),
          Effect.map((family): ReadonlyArray<ThreadId> | null =>
            family.threads.map((row) => row.id),
          ),
          Effect.timeout("5 seconds"),
          Effect.orElseSucceed(() => null),
        );
      return ({ context, locale }) =>
        Effect.gen(function* () {
          const sessions = yield* listDraftSessions;
          const drafts = new Set(sessions.map((row) => row.draftId));
          const families = new Map<string, ReadonlyArray<ThreadId> | null>();
          const plan = () =>
            planNextReopen(
              registry.get(closedViewsAtom).map(withDraftOwner(sessions)),
              reopenOwnerStateOf(context, drafts, families),
            );
          let next = plan();
          // Only an owner about to be restored that the shell does not list, or whose side chat
          // tab is about to come back, needs its family read.
          while (next.restore !== null) {
            const candidate = next.restore;
            if (candidate._tag !== "PanelTab" && candidate._tag !== "Browser") break;
            const owner = candidate.owner;
            const key = ownerKey(owner);
            const sideChat = candidate._tag === "PanelTab" && candidate.surface.kind === "thread";
            if (owner._tag === "Draft" || families.has(key)) break;
            if (listedIn(context, owner) && !sideChat) break;
            families.set(key, yield* readFamily(owner.environmentId, owner.threadId));
            next = plan();
          }
          const { drop, restore } = next;
          const gone = [...drop, ...(restore === null ? [] : [restore])].map((view) => view.id);
          if (gone.length > 0) {
            writeClosedViews(registry, (list) => list.filter((view) => !gone.includes(view.id)));
          }
          if (restore !== null && (restore._tag === "PanelTab" || restore._tag === "Browser")) {
            registry.update(pendingPanelRestoresAtom(ownerKey(restore.owner)), (views) => [
              ...views,
              restore,
            ]);
          }
          // apps/web's error toast when a family it needed did not arrive.
          if (restore === null && [...families.values()].includes(null)) {
            yield* toaster.add({
              id: "reopen-closed-view",
              type: "error",
              title: messagesFor(locale)(msg("Could not reopen view")),
            });
          }
          return { view: restore };
        });
    }),
  );
}

/** The right-panel store key of the panel a closed view goes back into. */
export const restoreKey = (view: ClosedView): string | null =>
  view._tag === "PanelTab" || view._tag === "Browser"
    ? scopedThreadKey({ environmentId: view.owner.environmentId, threadId: view.owner.threadId })
    : null;

/** Where a reopened view lives: its panel's page, or the global page it was open on. */
export const reopenDestination = (view: ClosedView): AppRoute => {
  switch (view._tag) {
    case "PanelTab":
    case "Browser":
      return view.owner._tag === "Draft"
        ? AppRoute.Draft({ params: { draftId: DraftId.make(view.owner.draftId) } })
        : threadRoute({ environmentId: view.owner.environmentId, threadId: view.owner.threadId });
    case "PullRequestTab": {
      // apps/web's pullRequestsSearchForRestore: the list's stored filters, the view selected.
      const { selectedHost: _host, ...list } = storedListSearch();
      const ref = view.ref;
      return AppRoute.PullRequests({
        search: {
          ...list,
          repository: ref.repository,
          number: ref.number,
          selectedEnvironmentId: ref.environmentId,
          selectedProjectId: ref.projectId,
          ...(ref.host === "" ? {} : { selectedHost: ref.host }),
        },
      });
    }
    case "IssueTab": {
      // apps/web's issuesSearchForRestore.
      const { selectedHost: _host, ...list } = storedIssueSearch();
      const ref = view.ref;
      return AppRoute.Issues({
        search: {
          ...list,
          tracker: ref.tracker,
          scope: ref.scope,
          key: ref.key,
          selectedEnvironmentId: ref.environmentId,
          selectedProjectId: ref.projectId,
          ...(ref.host === "" ? {} : { selectedHost: ref.host }),
        },
      });
    }
  }
};

// apps/web's PREVIEW_FORWARDED_COMMANDS: what a focused browser guest hands back to the app.
const PREVIEW_FORWARDED_COMMANDS: ReadonlyArray<KeybindingCommand> = [
  "workspace.focusNext",
  "workspace.focusPrevious",
  "sidebar.toggle",
  "rightPanel.toggle",
  "rightPanel.toggleMaximized",
  "rightPanel.new",
  "rightPanel.close",
  "thread.copyReference",
  "preview.focusUrl",
  "preview.zoomIn",
  "preview.zoomOut",
  "preview.resetZoom",
  "preview.find",
];

/** The chords a desktop browser guest forwards to the app, as apps/web's shortcut lists them. */
export const previewForwardedShortcuts = (
  keybindings: ResolvedKeybindingsConfig,
  terminalOpen: boolean,
  hasHistory: boolean,
): Array<PreviewForwardedShortcut> => {
  const options = {
    keybindings,
    context: {
      previewFocus: true,
      previewOpen: true,
      rightPanelOpen: true,
      terminalFocus: false,
      terminalOpen,
      editableFocus: false,
      modelPickerOpen: false,
      isDesktop: true,
      isWeb: false,
    },
  };
  const commands: ReadonlyArray<KeybindingCommand> = [
    ...(hasHistory ? (["view.reopenClosed"] as const) : []),
    ...PREVIEW_FORWARDED_COMMANDS,
  ];
  return commands.flatMap((command) =>
    shortcutsForCommand(command, options).map((shortcut) => ({ command, shortcut })),
  );
};

/**
 * apps/web's forwarded preview shortcuts: guest browser processes miss the app's key listeners,
 * so the desktop app forwards these chords as menu actions. Reopen Closed Tab joins them only
 * while there is something to reopen; the list is cleared when it stops.
 */
export const forwardPreviewShortcuts = (
  keybindings: ResolvedKeybindingsConfig,
  terminalOpen: boolean,
): Stream.Stream<never, never, AtomRegistry.AtomRegistry> => {
  const preview = desktopBridge?.preview;
  if (preview === undefined) return Stream.empty;
  const send = (shortcuts: ReadonlyArray<PreviewForwardedShortcut>) =>
    Effect.promise(() => preview.setForwardedShortcuts(shortcuts).catch(() => undefined));
  return Stream.unwrap(
    Effect.map(AtomRegistry.AtomRegistry, (registry) =>
      AtomRegistry.toStream(registry, closedViewsAtom).pipe(
        Stream.map((views) => views.length > 0),
        Stream.changes,
        Stream.mapEffect((hasHistory) =>
          send(previewForwardedShortcuts(keybindings, terminalOpen, hasHistory)),
        ),
        Stream.drain,
        Stream.ensuring(send([])),
      ),
    ),
  );
};
