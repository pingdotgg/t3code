import {
  AssistantCitation,
  EnvironmentId,
  type ServerConfig,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { AsyncResult } from "effect/reactivity";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { Trash2, X } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  extractModelOptions,
  isThreadActiveStatus,
  type ProviderModelOption,
} from "../../model.ts";
import { LiveClientSettings } from "../../queries/LiveClientSettings.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { LiveThreadSnapshot } from "../../queries/LiveThreadSnapshot.ts";
import * as T3Server from "../../services/T3Server.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { Button, ConfirmDialog, LucideIcon } from "../../ui/index.ts";
import { Composer } from "../Composer.ts";
import { ComposerAsk, ComposerRequest } from "../composer/composerState.ts";
import { FileDropOverlay } from "../composer/FileDropOverlay.ts";
import { closedTooltip, IconButton, OpenTooltip, type Tips, WithTooltip } from "../panel/chrome.ts";
import { DeliverCitation } from "../preview/PreviewComposerInbox.ts";
import { CiteSelectionToolbar } from "../thread/mounts.ts";
import type { ThreadSnapshot } from "../../domain/thread/timeline.ts";
import { ScrollRequest, ThreadTimeline } from "../thread/ThreadTimeline.ts";

// apps/web's SideThreadPane for a side chat: a header that names, adds and deletes it, then the
// thread's own timeline and composer.

/** What the side chat's tab shows: its title, and a dot while it runs or needs the user. */
export const SideChatTabState = Schema.NullOr(
  Schema.Literals(["needs approval", "needs input", "running"]),
);
export type SideChatTabState = typeof SideChatTabState.Type;

export const SideChatPaneProps = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
  cwd: Schema.String,
  theme: Schema.Literals(["dark", "light"]),
  /**
   * Any thread shown inside another page, such as a workflow agent's transcript beside its run:
   * no side chat header, and the page around it names and closes it.
   */
  embedded: Schema.optional(Schema.Boolean),
});

/** What the pane last told its parent the tab shows, so it reports only a change. */
const TabReport = Schema.Struct({
  title: Schema.String,
  state: SideChatTabState,
  used: Schema.Boolean,
});
type TabReport = typeof TabReport.Type;

const SideChatPaneModel = Schema.Struct({
  reportedTab: Schema.NullOr(TabReport),
  actionError: Schema.NullOr(Schema.String),
  scrollRequest: ScrollRequest,
  tooltip: OpenTooltip,
  confirmingDelete: ConfirmDialog.State(Schema.Null),
  /** Files dropped on the side chat, handed to its composer, as apps/web's chat drop. */
  composerRequest: Schema.NullOr(ComposerRequest),
  fileDragActive: Schema.Boolean,
});

const SideChatPaneMessage = UiSchema.TaggedEnum({
  ReceivedSnapshot: {},
  CitedSelection: { citation: AssistantCitation },
  PressedApprovalDecision: {
    requestId: RuntimeRequestId,
    decision: Schema.Literals(["accept", "acceptForSession", "decline"]),
  },
  SubmittedQuestionAnswers: {
    requestId: RuntimeRequestId,
    answers: Schema.Record(Schema.String, Schema.String),
  },
  DismissedQuestion: { requestId: RuntimeRequestId },
  SelectedModel: { provider: ProviderInstanceId, model: Schema.String },
  SelectedInteractionMode: { interactionMode: Schema.Literals(["default", "plan"]) },
  PressedLoadEarlier: {},
  PressedAddToChat: {},
  PressedDelete: {},
  ConfirmedDelete: {},
  CancelledDelete: {},
  SucceededDelete: {},
  PressedClose: {},
  FailedAction: { message: Schema.String },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  EnteredFileDrop: {},
  LeftFileDrop: {},
  DroppedFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  ComposerHandledRequest: { seq: Schema.Number },
});
type SideChatPaneMessage = typeof SideChatPaneMessage.Type;

export const SideChatPaneEvents = UiSchema.TaggedEnum({
  /** `used`: it has a message, so closing its tab keeps it. */
  ChangedTab: { title: Schema.String, state: SideChatTabState, used: Schema.Boolean },
  RequestedClose: {},
  /** The pane deleted its side chat; the tab closes without another delete. */
  Deleted: {},
  RequestedAddToChat: { threadId: ThreadId, title: Schema.String },
});
export type SideChatPaneEvents = typeof SideChatPaneEvents.Type;

const noopOrFailed = <E extends { readonly _tag: string; readonly message: string }>(
  effect: Effect.Effect<void, E>,
) =>
  effect.pipe(
    Effect.match({
      onSuccess: () => Component.noop,
      onFailure: (error) =>
        SideChatPaneMessage.FailedAction({ message: T3Server.t3ServerErrorText(error) }),
    }),
  );

class Respond extends Command.Service<Respond>()("t3/sideChat/Respond", {
  args: {
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    response: Schema.Union([
      Schema.TaggedStruct("approval", {
        decision: Schema.Literals(["accept", "acceptForSession", "decline"]),
      }),
      Schema.TaggedStruct("answers", {
        answers: Schema.Record(Schema.String, Schema.String),
      }),
      Schema.TaggedStruct("dismiss", {}),
    ]),
  },
  success: Schema.Union([SideChatPaneMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ threadId, requestId, response }) =>
        noopOrFailed(
          response._tag === "approval"
            ? server.respondApproval({ threadId, requestId, decision: response.decision })
            : response._tag === "answers"
              ? server.respondUserInput({ threadId, requestId, answers: response.answers })
              : server.dismissUserInput({ threadId, requestId }),
        );
    }),
  );
}

/** The composer's model and mode pickers, which change the side chat thread itself. */
class Configure extends Command.Service<Configure>()("t3/sideChat/Configure", {
  args: {
    threadId: ThreadId,
    change: Schema.Union([
      Schema.TaggedStruct("model", { provider: ProviderInstanceId, model: Schema.String }),
      Schema.TaggedStruct("interactionMode", {
        interactionMode: Schema.Literals(["default", "plan"]),
      }),
    ]),
  },
  success: Schema.Union([SideChatPaneMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ threadId, change }) =>
        noopOrFailed(
          change._tag === "model"
            ? server.setModelSelection({ threadId, provider: change.provider, model: change.model })
            : server.setInteractionMode({ threadId, interactionMode: change.interactionMode }),
        );
    }),
  );
}

class LoadEarlier extends Command.Service<LoadEarlier>()("t3/sideChat/LoadEarlier", {
  args: { threadId: ThreadId },
  success: Schema.Union([SideChatPaneMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId }) => noopOrFailed(api.loadEarlier(threadId));
    }),
  );
}

class DeleteSideChat extends Command.Service<DeleteSideChat>()("t3/sideChat/Delete", {
  args: { threadId: ThreadId },
  success: SideChatPaneMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ threadId }) =>
        server.deleteThread(threadId).pipe(
          Effect.match({
            onSuccess: () => SideChatPaneMessage.SucceededDelete(),
            onFailure: (error) =>
              SideChatPaneMessage.FailedAction({ message: T3Server.t3ServerErrorText(error) }),
          }),
        );
    }),
  );
}

const tabState = (snapshot: ThreadSnapshot): SideChatTabState => {
  if (snapshot.rows.some((row) => row._tag === "ApprovalRequest" && row.status === "pending")) {
    return "needs approval";
  }
  if (snapshot.rows.some((row) => row._tag === "UserInputRequest" && row.status === "pending")) {
    return "needs input";
  }
  return isThreadActiveStatus(snapshot.detail.status) ? "running" : null;
};

// A fork's detail carries its source's messages; only rows are the side chat's own.
const hasMessages = (snapshot: ThreadSnapshot | null) =>
  snapshot?.rows.some((row) => row._tag === "UserMessage") === true;

const snapshotOf = (result: AsyncResult.AsyncResult<ThreadSnapshot, unknown>) =>
  Option.getOrNull(AsyncResult.value(result));

// One list per config value, so the composer's props keep their identity between renders.
const modelOptionsByConfig = new WeakMap<ServerConfig, ReadonlyArray<ProviderModelOption>>();
const NO_MODEL_OPTIONS: ReadonlyArray<ProviderModelOption> = [];
const modelOptionsOf = (result: AsyncResult.AsyncResult<ServerConfig, unknown>) =>
  Option.match(AsyncResult.value(result), {
    onNone: () => NO_MODEL_OPTIONS,
    onSome: (config) => {
      let options = modelOptionsByConfig.get(config);
      if (options === undefined) {
        options = extractModelOptions(config);
        modelOptionsByConfig.set(config, options);
      }
      return options;
    },
  });

const SideChatPaneBase = Html.component({
  name: "SideChatPane",
  props: SideChatPaneProps,
  model: SideChatPaneModel,
  message: SideChatPaneMessage,
  events: SideChatPaneEvents,
  reads: { i18n: I18n },
  queries: {
    thread: {
      query: LiveThreadSnapshot,
      args: ({ props }) => ({ environmentId: props.environmentId, threadId: props.threadId }),
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? SideChatPaneMessage.ReceivedSnapshot() : undefined,
    },
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    client: { query: LiveClientSettings, args: () => ({}), restore: false },
  },
  // Dropped files belong to the moment they were dropped; Back must not attach them again.
  restore: (model) => ({ ...model, composerRequest: null, fileDragActive: false }),
}).make({
  init: () => ({
    reportedTab: null,
    actionError: null,
    scrollRequest: { rowId: null, nonce: 0 },
    tooltip: null,
    confirmingDelete: null,
    composerRequest: null,
    fileDragActive: false,
  }),
  update: {
    EnteredFileDrop: ($) => ($.model.fileDragActive ? $.model : $.evolve({ fileDragActive: true })),
    LeftFileDrop: ($) => ($.model.fileDragActive ? $.evolve({ fileDragActive: false }) : $.model),
    DroppedFiles: ($, { files }) =>
      $.evolve({
        fileDragActive: false,
        composerRequest: {
          seq: ($.model.composerRequest?.seq ?? 0) + 1,
          ask: ComposerAsk.Attach({ files }),
        },
      }),
    ComposerHandledRequest: ($, { seq }) =>
      $.model.composerRequest?.seq === seq ? $.evolve({ composerRequest: null }) : $.model,
    ReceivedSnapshot: ($) => {
      const snapshot = snapshotOf($.queries.thread);
      if (snapshot === null) return $.model;
      const tab: TabReport = {
        title: snapshot.detail.title,
        state: tabState(snapshot),
        used: hasMessages(snapshot),
      };
      const previous = $.model.reportedTab;
      return previous !== null &&
        previous.title === tab.title &&
        previous.state === tab.state &&
        previous.used === tab.used
        ? $.model
        : $.evolve({ reportedTab: tab }).emit(SideChatPaneEvents.ChangedTab(tab));
    },
    CitedSelection: ($, { citation }) =>
      $.run(DeliverCitation.make({ threadId: $.props.threadId, citation })),
    PressedApprovalDecision: ($, { requestId, decision }) =>
      $.evolve({ actionError: null }).run(
        Respond.make({
          threadId: $.props.threadId,
          requestId,
          response: { _tag: "approval", decision },
        }),
      ),
    SubmittedQuestionAnswers: ($, { requestId, answers }) =>
      $.evolve({ actionError: null }).run(
        Respond.make({
          threadId: $.props.threadId,
          requestId,
          response: { _tag: "answers", answers },
        }),
      ),
    DismissedQuestion: ($, { requestId }) =>
      $.evolve({ actionError: null }).run(
        Respond.make({ threadId: $.props.threadId, requestId, response: { _tag: "dismiss" } }),
      ),
    SelectedModel: ($, { provider, model }) =>
      $.evolve({ actionError: null }).run(
        Configure.make({ threadId: $.props.threadId, change: { _tag: "model", provider, model } }),
      ),
    SelectedInteractionMode: ($, { interactionMode }) =>
      $.evolve({ actionError: null }).run(
        Configure.make({
          threadId: $.props.threadId,
          change: { _tag: "interactionMode", interactionMode },
        }),
      ),
    PressedLoadEarlier: ($) => $.run(LoadEarlier.make({ threadId: $.props.threadId })),
    PressedAddToChat: ($) => {
      const snapshot = snapshotOf($.queries.thread);
      return snapshot !== null && hasMessages(snapshot)
        ? $.emit(
            SideChatPaneEvents.RequestedAddToChat({
              threadId: $.props.threadId,
              title: snapshot.detail.title,
            }),
          )
        : $;
    },
    PressedDelete: ($) => {
      const confirm = Option.match(AsyncResult.value($.queries.client), {
        onNone: () => true,
        onSome: (client) => client.confirmThreadDelete,
      });
      if (!confirm) {
        return $.evolve({ actionError: null }).run(
          DeleteSideChat.make({ threadId: $.props.threadId }),
        );
      }
      const m = messagesFor($.reads.i18n.locale);
      const title = snapshotOf($.queries.thread)?.detail.title ?? m(msg("Side chat"));
      return $.evolve({
        actionError: null,
        confirmingDelete: ConfirmDialog.opened(
          {
            title: m(msg`Delete side chat "${{ title }}"?`),
            description: m(msg("This permanently clears its conversation history.")),
            destructive: true,
          },
          null,
        ),
      });
    },
    ConfirmedDelete: ($) =>
      $.evolve({ confirmingDelete: ConfirmDialog.closed }).run(
        DeleteSideChat.make({ threadId: $.props.threadId }),
      ),
    CancelledDelete: ($) => $.evolve({ confirmingDelete: ConfirmDialog.closed }),
    SucceededDelete: ($) => $.emit(SideChatPaneEvents.Deleted()),
    PressedClose: ($) => $.emit(SideChatPaneEvents.RequestedClose()),
    FailedAction: ($, { message }) => $.evolve({ actionError: message }),
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const props = h.props;
    const snapshot = snapshotOf(h.queries.thread);
    const streamFailed = AsyncResult.isFailure(h.queries.thread);
    const detail = snapshot?.detail ?? null;
    const tips: Tips<SideChatPaneMessage> = {
      openId: model.tooltip,
      onOpen: (id) => SideChatPaneMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => SideChatPaneMessage.RequestedCloseTooltip({ id }),
    };
    const canAddToChat = hasMessages(snapshot);
    const isRunning = detail !== null && isThreadActiveStatus(detail.status);
    const isWorking = snapshot?.rows.some((row) => row._tag === "Working") === true;
    const icon = (node: Parameters<typeof LucideIcon>[1]) =>
      LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5");

    const header = h.div
      .class("flex h-9 shrink-0 items-center gap-1 border-b border-border pr-1 pl-3")
      .children(
        h.h2
          .class("min-w-0 flex-1 truncate text-xs font-medium")
          .children(detail?.title ?? m(msg("Side chat"))),
        WithTooltip(h, tips, {
          id: "add-to-chat",
          side: "bottom",
          label: canAddToChat
            ? m(msg("Adds this side chat to the main thread's next message."))
            : m(msg("Available after the first message.")),
          trigger: (tooltip) =>
            Button(h, {
              variant: "ghost",
              size: "xs",
              onPress: SideChatPaneMessage.PressedAddToChat(),
              disabled: !canAddToChat,
              focusableWhenDisabled: true,
              element: tooltip.trigger(h.button),
            }).children(m(msg("Add to chat"))),
        }),
        IconButton(h, tips, {
          id: "delete",
          label: m(msg("Delete side chat")),
          size: "icon-xs",
          disabled: snapshot === null,
          onPress: SideChatPaneMessage.PressedDelete(),
          children: icon(Trash2),
        }),
        IconButton(h, tips, {
          id: "close",
          label: m(msg("Close side chat")),
          size: "icon-xs",
          onPress: SideChatPaneMessage.PressedClose(),
          children: icon(X),
        }),
      );

    if (snapshot === null && props.embedded === true) {
      return h.p
        .attr("role", "status")
        .class("p-3 text-xs text-muted-foreground")
        .children(
          !streamFailed ? m(msg("Loading the thread…")) : m(msg("This thread is no longer there.")),
        );
    }

    if (snapshot === null) {
      return h.div
        .attr("data-side-chat-pane", props.threadId)
        .class("flex h-full min-h-0 min-w-0 flex-1 flex-col")
        .children(
          header,
          streamFailed &&
            h.p
              .class("p-3 text-xs text-muted-foreground")
              .children(m(msg("This side chat was deleted."))),
        );
    }

    return (
      h.div
        .attr("data-side-chat-pane", props.threadId)
        .class("relative flex h-full min-h-0 min-w-0 flex-1 flex-col")
        // apps/web: a side chat takes file drops anywhere, as the main chat does.
        .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
        .on("drop", ({ files }) => SideChatPaneMessage.DroppedFiles({ files: [...files] }))
        .on("dragenter", SideChatPaneMessage.EnteredFileDrop())
        .on("dragleave", SideChatPaneMessage.LeftFileDrop())
        .children(
          model.fileDragActive && FileDropOverlay(h, m),
          props.embedded === true ? null : header,
          ConfirmDialog.Root(h, {
            m,
            state: model.confirmingDelete,
            onConfirm: SideChatPaneMessage.ConfirmedDelete(),
            onCancel: SideChatPaneMessage.CancelledDelete(),
          }),
          model.actionError !== null &&
            h.div
              .attr("role", "alert")
              .class("bg-error-surface px-3 py-1.5 text-[11px] text-error")
              .children(model.actionError),
          h.div
            .attr("data-thread-timeline", props.threadId)
            .class("min-h-0 flex-1 overflow-y-auto px-4 py-4")
            .children(
              CiteSelectionToolbar(h, {
                key: "cite-selection",
                props: { environmentId: props.environmentId, threadId: props.threadId },
                onEmit: ({ citation }) => SideChatPaneMessage.CitedSelection({ citation }),
              }),
              h.div.class("mx-auto flex min-h-full max-w-[46rem] flex-col gap-4").children(
                // A side chat starts from its parent's context; apps/web shows no empty-state copy.
                snapshot.rows.length > 0 &&
                  ThreadTimeline(h, {
                    props: {
                      rows: snapshot.rows,
                      threadId: props.threadId,
                      theme: props.theme,
                      busy: isRunning || isWorking,
                      findQuery: "",
                      readOnly: false,
                      guestShareId: null,
                      hasEarlier: snapshot.meta.hasEarlier,
                      loadingEarlier: snapshot.meta.loadingEarlier,
                      earlierError: snapshot.meta.earlierError,
                      scrollRequest: model.scrollRequest,
                      cwd: snapshot.meta.worktreePath ?? props.cwd,
                      environmentId: props.environmentId,
                    },
                    onEmit: (event) => {
                      switch (event._tag) {
                        case "DecidedApproval":
                          return SideChatPaneMessage.PressedApprovalDecision({
                            requestId: event.requestId,
                            decision: event.decision,
                          });
                        case "AnsweredQuestion":
                          return SideChatPaneMessage.SubmittedQuestionAnswers({
                            requestId: event.requestId,
                            answers: event.answers,
                          });
                        case "DismissedQuestion":
                          return SideChatPaneMessage.DismissedQuestion({
                            requestId: event.requestId,
                          });
                        case "RequestedLoadEarlier":
                          return SideChatPaneMessage.PressedLoadEarlier();
                        default:
                          return undefined;
                      }
                    },
                  }),
              ),
            ),
          h.div.class("sm:px-7").children(
            Composer(h, {
              key: props.threadId,
              props: {
                threadId: props.threadId,
                environmentId: props.environmentId,
                sideChat: true,
                ...(props.embedded === true
                  ? {}
                  : { sideChatDisabledReason: m(msg("Side chats cannot start side chats.")) }),
                cwd: snapshot.meta.worktreePath ?? props.cwd,
                isRunning,
                isSending: false,
                runtimeMode: snapshot.detail.runtimeMode,
                provider: snapshot.detail.provider,
                model: snapshot.detail.model,
                interactionMode: snapshot.detail.interactionMode,
                modelOptions: modelOptionsOf(h.queries.config),
                modelSelectionOptions: snapshot.detail.modelOptions ?? [],
                sendsDirectly: true,
                promptHistory: snapshot.detail.items.flatMap((item) =>
                  item._tag === "UserMessage" ? [item.text] : [],
                ),
                request: model.composerRequest,
              },
              onEmit: (event) => {
                switch (event._tag) {
                  case "HandledRequest":
                    return SideChatPaneMessage.ComposerHandledRequest({ seq: event.seq });
                  case "SelectedModel":
                    return SideChatPaneMessage.SelectedModel({
                      provider: event.provider,
                      model: event.model,
                    });
                  case "SelectedInteractionMode":
                    return SideChatPaneMessage.SelectedInteractionMode({
                      interactionMode: event.interactionMode,
                    });
                  default:
                    return undefined;
                }
              },
            }),
          ),
        )
    );
  },
});

export const SideChatPane = SideChatPaneBase.pipe(
  Component.provide(Respond.layer),
  Component.provide(LoadEarlier.layer),
  Component.provide(Configure.layer),
  Component.provide(DeleteSideChat.layer),
  Component.provide([LiveThreadSnapshot.layer, LiveServerConfig.layer, LiveClientSettings.layer]),
);
