import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind, ScopedProjectRef } from "@t3tools/contracts/environment";
import { IssueState, ThreadIssueLink } from "@t3tools/contracts/issue";
import { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { VcsRef } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { Folder, FolderGit2, Plus } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { LiveThreadFacts } from "../../queries/LiveThreadFacts.ts";
import { LiveVcsStatus } from "../../queries/LiveVcsStatus.ts";
import { LiveWorktreeRepositories } from "../../queries/LiveWorktreeRepositories.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import * as T3Server from "../../services/T3Server.ts";
import { LucideIcon, Menu, PlainButton, Separator, Tooltip } from "../../ui/index.ts";
import { ProjectItem } from "../../model.ts";
import { GetSourceControlWriteAccess } from "../../queries/GetSourceControlWriteAccess.ts";
import { ListIgnoredFiles } from "../../queries/ListIgnoredFiles.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import {
  ADD_TO_MACHINE_LABEL,
  CollapseContextStripLabels,
  LOCKED_ROW,
  STRIP_CONTROL,
} from "../newThread/contextStripLabels.ts";
import {
  AddProjectTarget,
  AddProjectToMachineDialog,
  StartCloneToMachine,
} from "../newThread/AddProjectToMachineDialog.ts";
import { MachineIcon } from "../settings/AgentsMachineIcon.ts";
import { linkedIssueState, readLinkedIssueStates } from "../sidebar/sidebarIssueStates.ts";
import {
  IssueMiniList,
  issueFace,
  issueLabel,
  issueStatePresentation,
  pullRequestFace,
  PullRequestMiniList,
} from "../sidebar/sidebarLinkedItems.ts";
import { pullRequestBadge } from "../sidebar/sidebarPullRequestBadge.ts";
import { BranchMenu } from "./details/BranchMenu.ts";
import { SwitchThreadRefArgs, threadRefSwitcher } from "./details/switchThreadRef.ts";
import { textDirection, type TextDirection } from "@t3tools/shared/textDirection";

// apps/web's BranchToolbar on a started thread (Settings → Appearance → Composer context): the
// machine and checkout it runs in, its pull request and linked issues, and its branch.

const ThreadContextStripProps = Schema.Struct({
  environmentId: EnvironmentId,
  /** The trackers whose linked issues the server reads as summaries, without their discussions. */
  issueSummaryTrackers: Schema.optional(Schema.Array(Schema.String)),
  threadId: ThreadId,
  /** The checkout the thread works in: its worktree, else the project folder. */
  cwd: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  /** The thread's project and its folder, whose tracked repositories offer workspace modes. */
  project: Schema.optional(Schema.Struct({ projectId: ProjectId, workspaceRoot: Schema.String })),
  /** The thread's branch, named until git status answers. */
  branch: Schema.NullOr(Schema.String),
  /** apps/web's shouldShowEnvironmentIndicator: set when another machine could run it. */
  machine: Schema.NullOr(
    Schema.Struct({ label: Schema.String, kind: Schema.optional(EnvironmentMachineKind) }),
  ),
  /**
   * apps/web's useAddProjectTargets for a git project: the connected machines without it. Those
   * this session may clone on make the machine a menu with "Add to another machine".
   */
  addToMachine: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        project: ProjectItem,
        source: Schema.Struct({ label: Schema.String, kind: EnvironmentMachineKind }),
        candidates: Schema.Array(AddProjectTarget),
      }),
    ),
  ),
  pullRequests: Schema.Array(ThreadPullRequestLink),
  pullRequest: Schema.optional(
    Schema.NullOr(Schema.Struct({ number: Schema.Number, url: Schema.String })),
  ),
  issues: Schema.Array(ThreadIssueLink),
});

const ThreadContextStripMessage = UiSchema.TaggedEnum({
  ChangedMachineMenu: { menu: Schema.NullOr(Schema.Literals(["machine", "add-machine"])) },
  PickedAddToMachine: { targetEnvironmentId: EnvironmentId },
  ClosedAddToMachine: {},
  StartedClone: { project: ScopedProjectRef },
  SwitchedBranch: { ref: VcsRef },
  CreatedBranch: { refName: Schema.String },
  CompletedAction: {},
  FailedAction: { message: Schema.String },
  PressedLinkedItems: {},
  PressedPullRequest: { url: Schema.String },
});

type StripMessage = typeof ThreadContextStripMessage.Type;

export const ThreadContextStripEvents = UiSchema.TaggedEnum({
  /** The Linked items tab, which lists the thread's pull requests and issues. */
  RequestedOpenLinkedItems: {},
  RequestedOpenPullRequest: { url: Schema.String },
  FailedAction: { message: Schema.String },
  /** The project is cloned onto another machine: a new thread opens there, as apps/web. */
  RequestedNewThreadInClone: { project: ScopedProjectRef },
});

/** Each linked issue's live state by `issueLinkKey`; one that can't be read is left out. */
class LinkedIssueStates extends Query.Service<LinkedIssueStates>()(
  "t3/thread/strip/LinkedIssueStates",
  {
    args: {
      environmentId: EnvironmentId,
      issues: Schema.Array(ThreadIssueLink),
      /** The trackers whose linked issues the server reads as summaries. */
      summaryTrackers: Schema.Array(Schema.String),
    },
    success: Schema.Record(Schema.String, IssueState),
    staleTime: "60 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ environmentId, issues, summaryTrackers }) =>
        readLinkedIssueStates(api, environmentId, issues, summaryTrackers).pipe(
          Effect.map((entries) => Object.fromEntries(entries)),
        );
    }),
  );
}

class SwitchStripRef extends Command.Service<SwitchStripRef>()("t3/thread/strip/SwitchRef", {
  args: SwitchThreadRefArgs.fields,
  success: ThreadContextStripMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      threadRefSwitcher,
      (switchRef) => (args: typeof SwitchThreadRefArgs.Type) =>
        switchRef(args).pipe(
          Effect.match({
            onSuccess: () => ThreadContextStripMessage.CompletedAction(),
            onFailure: (message) => ThreadContextStripMessage.FailedAction({ message }),
          }),
        ),
    ),
  );
}

class CreateStripRef extends Command.Service<CreateStripRef>()("t3/thread/strip/CreateRef", {
  args: { cwd: Schema.String, refName: Schema.String },
  success: ThreadContextStripMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ cwd, refName }) =>
        server.createVcsRef({ cwd, refName }).pipe(
          Effect.match({
            onSuccess: () => ThreadContextStripMessage.CompletedAction(),
            onFailure: (error) =>
              ThreadContextStripMessage.FailedAction({
                message: T3Server.t3ServerErrorText(error),
              }),
          }),
        );
    }),
  );
}

const ADD_MACHINE_VALUE = "action:add-machine";

const BADGE_TOOLTIP = {
  side: "top",
  align: "end",
  variant: "glass",
  popupClass: "w-80 max-w-[calc(100vw-2rem)] text-left whitespace-normal",
} as const;

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
  Option.getOrNull(AsyncResult.value(result));

export const ThreadContextStrip = Html.component({
  name: "ThreadContextStrip",
  props: ThreadContextStripProps,
  model: Schema.Struct({
    machineMenu: Schema.NullOr(Schema.Literals(["machine", "add-machine"])),
    /** The "Add to another machine" dialog, on the machine picked in the submenu. */
    addTo: Schema.NullOr(EnvironmentId),
  }),
  message: ThreadContextStripMessage,
  events: ThreadContextStripEvents,
  reads: { i18n: I18n },
  queries: {
    vcs: {
      query: LiveVcsStatus,
      args: ({ props }) => ({ environmentId: props.environmentId, cwd: props.cwd }),
      restore: false,
    },
    repositories: {
      query: LiveWorktreeRepositories,
      args: ({ props }) =>
        props.project === undefined
          ? undefined
          : { environmentId: props.environmentId, ...props.project },
      restore: false,
    },
    facts: {
      query: LiveThreadFacts,
      args: ({ props }) => ({ environmentId: props.environmentId, threadId: props.threadId }),
      restore: false,
    },
    cloneAccess: {
      query: GetSourceControlWriteAccess,
      args: ({ props }) => {
        const environmentIds = (props.addToMachine?.candidates ?? []).map(
          (target) => target.environmentId,
        );
        return environmentIds.length === 0 ? undefined : { environmentIds };
      },
      restore: false,
    },
    issueStates: {
      query: LinkedIssueStates,
      args: ({ props }) =>
        props.issues.length === 0
          ? undefined
          : {
              environmentId: props.environmentId,
              issues: props.issues,
              summaryTrackers: props.issueSummaryTrackers ?? [],
            },
      restore: false,
    },
  },
})
  .make({
    init: () => ({ machineMenu: null, addTo: null }),
    update: {
      ChangedMachineMenu: ($, { menu }) => $.evolve({ machineMenu: menu }),
      PickedAddToMachine: ($, { targetEnvironmentId }) =>
        $.evolve({ machineMenu: null, addTo: targetEnvironmentId }),
      ClosedAddToMachine: ($) => $.evolve({ addTo: null }),
      StartedClone: ($, { project }) =>
        $.evolve({ addTo: null }).emit(
          ThreadContextStripEvents.RequestedNewThreadInClone({ project }),
        ),
      SwitchedBranch: ($, { ref }) =>
        $.run(
          SwitchStripRef.make({
            threadId: $.props.threadId,
            cwd: $.props.cwd,
            worktreePath: $.props.worktreePath,
            projectCheckoutRoot:
              $.props.worktreePath === null
                ? (valueOf($.queries.vcs)?.workingTree.rootPath ?? null)
                : null,
            ref,
            turnRunning: valueOf($.queries.facts)?.canInterrupt ?? false,
            locale: $.reads.i18n.locale ?? "en",
          }),
        ),
      CreatedBranch: ($, { refName }) => $.run(CreateStripRef.make({ cwd: $.props.cwd, refName })),
      CompletedAction: ($) => $.model,
      FailedAction: ($, { message }) => $.emit(ThreadContextStripEvents.FailedAction({ message })),
      PressedLinkedItems: ($) => $.emit(ThreadContextStripEvents.RequestedOpenLinkedItems()),
      PressedPullRequest: ($, { url }) =>
        $.emit(ThreadContextStripEvents.RequestedOpenPullRequest({ url })),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const props = h.props;
      const status = valueOf(h.queries.vcs);
      // apps/web's isGitRepo: a repository until git status says otherwise.
      const isRepo = status?.isRepo ?? true;
      // apps/web's offersWorkspaceModes: a folder of repositories has a checkout without a branch.
      const offersWorkspaceModes =
        isRepo || valueOf(h.queries.repositories)?.tracksGitRepositories === true;
      const addTo = props.addToMachine ?? null;
      const writable = valueOf(h.queries.cloneAccess) ?? [];
      const addTargets =
        addTo?.candidates.filter((target) => writable.includes(target.environmentId)) ?? [];
      // apps/web: a project on one machine still names it when it can be added to another.
      const machine = props.machine ?? (addTargets.length > 0 ? (addTo?.source ?? null) : null);
      if (!offersWorkspaceModes && machine === null) return h.div.class("hidden");
      const stripLabel = (label: string, dir?: TextDirection) =>
        h.span
          .attr("data-composer-label", "")
          .class("min-w-0 max-w-[240px] group-data-[compact]/composer-context:max-w-0")
          .children(
            h.span
              .attr("data-composer-label-motion", "")
              .class(
                "block w-full min-w-0 max-w-[240px] truncate transition-opacity duration-180 ease-drawer motion-reduce:transition-none group-data-[compact]/composer-context:opacity-0",
              )
              .attr("dir", dir)
              .children(label),
          );
      const locked = (key: string, label: string, icon: View.Content<StripMessage>) =>
        Tooltip.Trigger(h, {
          key,
          label,
          render: (tooltip) =>
            tooltip(h.button.attr("type", "button"))
              .class(LOCKED_ROW)
              .children(icon, stripLabel(label)),
        });
      // apps/web's resolveLockedWorkspaceLabel.
      const workspace =
        props.worktreePath === null
          ? m(msg("Local checkout"))
          : (props.worktreePath.split(/[\\/]/).findLast(Boolean) ?? m(msg("Worktree")));
      // apps/web's RunContextSelector on a started thread: its machine, fixed, and "Add to
      // another machine" for the machines the project can be cloned onto.
      const machineMenu = (
        current: { readonly label: string; readonly kind?: EnvironmentMachineKind | undefined },
        targets: ReadonlyArray<AddProjectTarget>,
      ) =>
        Menu.Root(h, {
          key: "machine-menu",
          props: {
            open: model.machineMenu !== null,
            side: "top",
            align: "start",
            items: [
              { value: props.environmentId, label: current.label, checked: true, disabled: true },
              { value: ADD_MACHINE_VALUE, label: m(msg("Add to another machine")) },
            ],
          },
          onEmit: Menu.events(h, {
            onOpen: () => ThreadContextStripMessage.ChangedMachineMenu({ menu: "machine" }),
            onClose: () => ThreadContextStripMessage.ChangedMachineMenu({ menu: null }),
          }),
          view: (menu) =>
            h.span.class("inline-flex min-w-0").children(
              Tooltip.Trigger(h, {
                key: "machine-tip",
                label: current.label,
                control: menu
                  .trigger({ element: h.button.attr("type", "button") })
                  .class(STRIP_CONTROL, "min-w-0 max-w-full justify-start")
                  .children(
                    MachineIcon(h, current.kind ?? "server", 12),
                    stripLabel(current.label, textDirection(current.label)),
                  ),
              }),
              Menu.Popup(h, menu).children(
                menu.group({ element: h.div, group: "strip-machine" }).children(
                  Menu.GroupLabel(h, menu, { group: "strip-machine" }).children(m(msg("Run on"))),
                  menu.radioGroup(h.div).children(
                    Menu.RadioItem(h, menu, { value: props.environmentId })
                      .attr("aria-label", current.label)
                      .children(
                        h.span
                          .class("col-start-2 flex min-w-0 items-center gap-1.5")
                          .children(
                            MachineIcon(h, current.kind ?? "server", 12),
                            h.span
                              .class("min-w-0 flex-1 truncate")
                              .attr("dir", textDirection(current.label))
                              .children(current.label),
                          ),
                      ),
                  ),
                  Menu.Root(h, {
                    key: "add-machine-submenu",
                    props: {
                      open: model.machineMenu === "add-machine",
                      items: targets.map((target) => ({
                        value: target.environmentId,
                        label: target.label,
                      })),
                      parentItem: ADD_MACHINE_VALUE,
                    },
                    onEmit: Menu.events(h, {
                      onOpen: () =>
                        ThreadContextStripMessage.ChangedMachineMenu({ menu: "add-machine" }),
                      onClose: () =>
                        ThreadContextStripMessage.ChangedMachineMenu({ menu: "machine" }),
                      onPick: (value) => {
                        const target = targets.find((entry) => entry.environmentId === value);
                        return target === undefined
                          ? undefined
                          : ThreadContextStripMessage.PickedAddToMachine({
                              targetEnvironmentId: target.environmentId,
                            });
                      },
                    }),
                    view: (submenu) =>
                      h.div.class("contents").children(
                        Menu.SubmenuTrigger(h, menu, submenu, {
                          value: ADD_MACHINE_VALUE,
                          onOpen: ThreadContextStripMessage.ChangedMachineMenu({
                            menu: "add-machine",
                          }),
                        }).children(
                          h.span
                            .class(ADD_TO_MACHINE_LABEL)
                            .children(
                              LucideIcon(h, Plus, { size: 12 }).attr("aria-hidden", "true"),
                              h.span
                                .class("min-w-0 truncate")
                                .children(m(msg("Add to another machine"))),
                            ),
                          Menu.SubmenuChevron(h),
                        ),
                        Menu.Popup(h, submenu).children(
                          targets.map((target) =>
                            Menu.Item(h, submenu, { value: target.environmentId })
                              .key(target.environmentId)
                              .children(
                                h.span
                                  .class("flex min-w-0 items-center gap-1.5")
                                  .children(
                                    MachineIcon(h, target.machine, 12),
                                    h.span
                                      .class("min-w-0 truncate")
                                      .attr("dir", textDirection(target.label))
                                      .children(target.label),
                                  ),
                              ),
                          ),
                        ),
                      ),
                  }),
                ),
              ),
            ),
        });
      const prBadge = pullRequestBadge(props, m);
      const prUrl = prBadge === null || prBadge.opensList ? null : prBadge.url;
      const prControl =
        prBadge === null
          ? null
          : prUrl === null
            ? PlainButton(h, { onPress: ThreadContextStripMessage.PressedLinkedItems() })
                .attr("aria-label", prBadge.label)
                .class(STRIP_CONTROL, prBadge.tone)
                .children(...pullRequestFace(h, prBadge))
            : h.a
                .attr("href", prUrl)
                .attr("target", "_blank")
                .attr("rel", "noopener noreferrer")
                .attr("aria-label", prBadge.label)
                // A modified or middle click keeps the link's browser meaning.
                .on(
                  "click",
                  ({ button, meta, ctrl, shift, alt }) =>
                    button !== 0 || meta || ctrl || shift || alt
                      ? undefined
                      : ThreadContextStripMessage.PressedPullRequest({ url: prUrl }),
                  { preventDefault: true },
                )
                .class(STRIP_CONTROL, prBadge.tone)
                .children(...pullRequestFace(h, prBadge));
      const issueState = linkedIssueState(
        props.environmentId,
        props.issues,
        valueOf(h.queries.issueStates) ?? {},
      );
      const issuePresentation = issueState === null ? null : issueStatePresentation(issueState);
      // apps/web's openAddProjectToMachine: a new thread opens on the clone as soon as it starts;
      // its composer holds sends until the clone and the picked files land.
      const addDialog =
        addTo !== null &&
        model.addTo !== null &&
        AddProjectToMachineDialog(h, {
          key: `add-to-machine:${addTo.project.environmentId}:${addTo.project.id}`,
          props: {
            project: addTo.project,
            sourceLabel: addTo.source.label,
            sourceMachine: addTo.source.kind,
            targets: addTargets,
            initialTargetId: model.addTo,
          },
          onEmit: (event) =>
            event._tag === "StartedClone"
              ? ThreadContextStripMessage.StartedClone({ project: event.project })
              : event._tag === "Closed"
                ? ThreadContextStripMessage.ClosedAddToMachine()
                : undefined,
        });
      return h.div.class("@container/composer-surface -mt-4 px-3 sm:-mt-5 sm:px-5").children(
        addDialog,
        h.div
          .attr("data-slot", "composer-context-strip")
          .class(
            "group/composer-context surface-glass relative flex w-full items-center gap-1 overflow-x-clip px-2 pt-2 text-xs font-normal text-muted-foreground",
          )
          .onMount(CollapseContextStripLabels({}))
          .children(
            h.div
              .key("run-context")
              .class("flex min-h-7 min-w-10 flex-1 items-center gap-1 sm:min-h-6")
              .children(
                machine !== null &&
                  (addTargets.length === 0
                    ? locked("machine", machine.label, MachineIcon(h, machine.kind ?? "server", 12))
                    : machineMenu(machine, addTargets)),
                machine !== null &&
                  offersWorkspaceModes &&
                  Separator(h, { orientation: "vertical" }).class("mx-0.5 h-3.5!"),
                offersWorkspaceModes &&
                  locked(
                    "workspace",
                    workspace,
                    LucideIcon(h, props.worktreePath === null ? Folder : FolderGit2, { size: 12 }),
                  ),
              ),
            h.div
              .key("branch")
              .class("flex min-w-0 items-center justify-end gap-1 @xl/composer-surface:ml-auto")
              .children(
                prBadge !== null &&
                  prControl !== null &&
                  Tooltip.Trigger(h, {
                    ...BADGE_TOOLTIP,
                    key: "pull-request",
                    label: PullRequestMiniList(h, m, props, prBadge.label) ?? prBadge.label,
                    render: (trigger) => trigger(prControl),
                  }),
                props.issues.length > 0 &&
                  Tooltip.Trigger(h, {
                    ...BADGE_TOOLTIP,
                    key: "issues",
                    label: IssueMiniList(h, m, props.issues),
                    render: (trigger) =>
                      trigger(
                        PlainButton(h, {
                          onPress: ThreadContextStripMessage.PressedLinkedItems(),
                        })
                          .attr(
                            "aria-label",
                            issueLabel(m, props.issues, issuePresentation?.label ?? null),
                          )
                          .class(
                            STRIP_CONTROL,
                            "min-w-0 max-w-28 shrink",
                            issuePresentation?.tone ?? "text-muted-foreground",
                          )
                          .children(...issueFace(h, props.issues, issueState)),
                      ),
                  }),
                isRepo &&
                  BranchMenu(h, {
                    key: "branch-menu",
                    props: {
                      cwd: props.cwd,
                      branch: status === null ? props.branch : status.refName,
                      trigger:
                        status === null
                          ? props.branch === null
                            ? "loading"
                            : "name"
                          : status.refName === null
                            ? "detached"
                            : "name",
                      strip: true,
                    },
                    onEmit: (event) =>
                      event._tag === "Switched"
                        ? ThreadContextStripMessage.SwitchedBranch({ ref: event.ref })
                        : ThreadContextStripMessage.CreatedBranch({ refName: event.refName }),
                  }),
              ),
          ),
      );
    },
  })
  .pipe(
    Component.provide(
      Layer.mergeAll(
        LiveVcsStatus.layer,
        LiveWorktreeRepositories.layer,
        LiveThreadFacts.layer,
        LinkedIssueStates.layer,
        SwitchStripRef.layer,
        CreateStripRef.layer,
        GetSourceControlWriteAccess.layer,
        StartCloneToMachine.layer,
        ListIgnoredFiles.layer,
        LiveServerConfig.layer,
      ),
    ),
  );
