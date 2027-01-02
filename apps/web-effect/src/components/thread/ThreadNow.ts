import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Html from "effect/ui/html/Html";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  BACKGROUND_WORK_STOP_RETRY_AFTER_MS,
  compactBackgroundWorkLabels,
  isBackgroundWorkStopPending,
  presentPendingBackgroundWork,
  presentProviderGoal,
  providerGoalControls,
} from "@t3tools/client-runtime/state/thread-execution";
import { childThreadInputsTitle, threadErrorText } from "@t3tools/client-runtime/state/threads";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import {
  commandDisplayText,
  withVisibleControlCharacters,
} from "@t3tools/client-runtime/work-log/command-label";
import { keyedLines, wordsOf } from "@t3tools/client-runtime/work-log/syntax-tokens";
import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  TERMINAL_PALETTES,
  terminalOutputSpans,
  type TerminalSpanStyle,
} from "@t3tools/shared/terminalOutput";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, plural, part, type M } from "gt-i18n";
import {
  CircleAlert,
  CircleDashed,
  CircleStop,
  MessageCircle,
  RefreshCw,
  ShieldQuestionMark,
  Target,
  Terminal,
  TriangleAlert,
} from "lucide";

import { labelIsCommand, type BackgroundWork } from "../../domain/thread/backgroundWork.ts";
import type { RunStop } from "../../domain/thread/threadNow.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { HighlightShellCommand, type ShellToken } from "../../queries/HighlightShellCommand.ts";
import { ChildThreadInput } from "../../queries/LiveChildThreadInputs.ts";
import { LiveBackgroundWork } from "../../queries/LiveBackgroundWork.ts";
import { LiveCommandOutput } from "../../queries/LiveCommandOutput.ts";
import { CommandOutputNotice } from "./commandOutputNotice.ts";
import { LiveRunStop } from "../../queries/LiveRunStop.ts";
import { LiveThreadGoal } from "../../queries/LiveThreadGoal.ts";
import { LiveThreadSyncPhase } from "../../queries/LiveThreadSyncPhase.ts";
import { LinkedThreadTarget, PanelAsk } from "../panel/panelRequest.ts";
import { threadApiErrorText, ThreadApi } from "../../services/ThreadApi.ts";
import {
  InlineButton,
  inlineButtonClass,
  PlainButton,
  Popover,
  Toast,
  Tooltip,
} from "../../ui/index.ts";
import { LucideIcon, type LucideIconNode } from "../../ui/Lucide.ts";
import { LiveDuration } from "./LiveDuration.ts";
import { FollowOutputEnd, MarkLinesCutOff, MarkTextCutOff, ResizeCommandOutput } from "./mounts.ts";
import { subagentStatusLabel } from "./subagentStatus.ts";
import { SubagentHoverCard, subagentRelationshipStatus } from "./SubagentHoverCard.ts";
import { WatchedPullRequests } from "./WatchedPullRequests.ts";
import {
  linkedThreadOpenOf,
  LiveLinkedThreadOpen,
  SideThreadIntent,
  SideThreadMenu,
  SideThreadMenuAnchor,
  sideThreadTrigger,
} from "./sideThreadOpen.ts";

// apps/web ThreadNow: lines of thread state at the end of the timeline, in apps/web's order:
// what needs you (a subagent's question, a Stop the agent ignored), the thread's work (background
// work, or a Stop in progress), then the goal. Also the sync label (ThreadSyncStatus).

/** apps/web ThreadNow lineClassName, so every line at the end of the timeline reads as one family. */
const LINE_CLASS =
  "mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) items-center gap-1.5 px-1 pb-2 text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0 pointer-coarse:[&_[data-slot=inline-button]]:relative pointer-coarse:[&_[data-slot=inline-button]]:after:absolute pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-x-1.5 pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-y-3.5 transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none";

const Appearance = Schema.Literals(["dark", "light"]);

/** apps/web ThreadNowLine: icon, title, detail, then actions. */
function nowLine<Msg, R>(
  h: Html.H<Msg>,
  line: {
    readonly key: string;
    /** Announces the line when it appears; only for something that needs the user. */
    readonly announce?: boolean;
    readonly icon: View.Input<Msg, R>;
    readonly title: View.Input<Msg, R>;
    readonly description?: View.Input<Msg, R>;
    readonly actions?: View.Input<Msg, R>;
    /** Marks the line `data-text-cut-off` while its text does not fit; see `MarkTextCutOff`. */
    readonly measureCutOff?: boolean;
    /** Details expanded under the line, which then sits closer to them. */
    readonly expanded?: boolean;
  },
) {
  return h.div
    .key(line.key)
    .attr("data-thread-now-line", "true")
    .class(LINE_CLASS, "items-baseline", line.expanded === true ? "pb-0.5" : "")
    .children(
      h.span
        .attr("aria-hidden", "true")
        .class("flex size-3.5 shrink-0 self-center items-center justify-center")
        .children(line.icon),
      // Actions stay outside the alert: their timer would be announced every second.
      (line.measureCutOff === true ? h.span.onMount(MarkTextCutOff({})) : h.span)
        .attr("role", line.announce === true ? "alert" : undefined)
        .attr("dir", "auto")
        .class("min-w-0 truncate")
        .children(
          line.title,
          line.description !== undefined &&
            line.description !== null && [
              " ",
              h.span
                .class("ms-0.5 text-muted-foreground/60 light:text-muted-foreground/80")
                .children(line.description),
            ],
        ),
      line.actions !== undefined &&
        h.span.class("ms-1.5 flex shrink-0 items-baseline gap-2.5").children(line.actions),
    );
}

// apps/web ShellCommandBlock's word class: a long word breaks anywhere instead of overflowing.
const WORD_CLASS = "[overflow-wrap:anywhere]";

function tokenStyle(token: ShellToken) {
  const fontStyle = token.fontStyle ?? 0;
  return {
    ...(token.color ? { color: token.color } : {}),
    ...(fontStyle & 1 ? { fontStyle: "italic" } : {}),
    ...(fontStyle & 2 ? { fontWeight: "700" } : {}),
    ...(fontStyle & 4 ? { textDecoration: "underline" } : {}),
  };
}

/**
 * apps/web ShellCommandBlock: a command coloured as shell (or PowerShell) with its embedded
 * scripts coloured in their language; plain words, laid out the same, until the grammar loads.
 */
export const ShellCommandBlock = Html.component({
  name: "ShellCommandBlock",
  props: Schema.Struct({ command: Schema.String, appearance: Appearance }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
  queries: {
    tokens: {
      query: HighlightShellCommand,
      args: ({ props }) => {
        const code = withVisibleControlCharacters(props.command.trim());
        return code === "" ? undefined : { appearance: props.appearance, code };
      },
      restore: false,
    },
  },
})
  .make({
    init: () => ({}),
    update: {},
    view: (h) => {
      const code = withVisibleControlCharacters(h.props.command.trim());
      if (code === "") return h.div.class("contents");
      const lines = Option.getOrNull(AsyncResult.value(h.queries.tokens));
      return h.div.class("text-foreground/85").children(
        lines === null
          ? code
              .split(/(\s+)/u)
              .map((part, index) =>
                index % 2 === 1 || part === "" ? part : h.span.class(WORD_CLASS).children(part),
              )
          : keyedLines(code, lines).map(({ key, tokens, ending }) =>
              h.span.key(key).children(
                wordsOf(tokens).map((word) =>
                  typeof word === "string"
                    ? word
                    : h.span
                        .key(word.key)
                        .class(WORD_CLASS)
                        .children(
                          word.pieces.map((piece) =>
                            h.span
                              .key(piece.key)
                              .style(tokenStyle(piece.token))
                              .children(piece.text),
                          ),
                        ),
                ),
                ending,
              ),
            ),
      );
    },
  })
  .pipe(Component.provide(HighlightShellCommand.layer));

/** A terminal span's style, written as the `.style` declarations take it. */
const terminalSpanStyle = (style: TerminalSpanStyle) => ({
  ...(style.color === undefined ? {} : { color: style.color }),
  ...(style.backgroundColor === undefined ? {} : { backgroundColor: style.backgroundColor }),
  ...(style.fontWeight === undefined ? {} : { fontWeight: style.fontWeight }),
  ...(style.opacity === undefined ? {} : { opacity: String(style.opacity) }),
  ...(style.fontStyle === undefined ? {} : { fontStyle: style.fontStyle }),
  ...(style.textDecorationLine === undefined
    ? {}
    : { textDecorationLine: style.textDecorationLine }),
});

/**
 * apps/web CommandOutputPanel: a running command's output, streamed while the panel shows and
 * pinned to its end while the reader follows it.
 */
export const CommandOutputPanel = Html.component({
  name: "CommandOutputPanel",
  props: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    itemId: TurnItemId,
    appearance: Appearance,
    /** Several tasks share the dialog: the output keeps to a few unwrapped lines. */
    compact: Schema.optional(Schema.Boolean),
    /** Background work's Details: a handle under the output sizes it (apps/web `resizable`). */
    resizable: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
  reads: { i18n: I18n },
  queries: {
    output: {
      query: LiveCommandOutput,
      args: ({ props }) => ({
        environmentId: props.environmentId,
        threadId: props.threadId,
        itemId: props.itemId,
      }),
      restore: false,
    },
  },
})
  .make({
    init: () => ({}),
    update: {},
    view: (h) => {
      const m = messagesFor(h.reads.i18n.locale);
      const output = Option.getOrNull(AsyncResult.value(h.queries.output));
      const error = Option.getOrNull(AsyncResult.error(h.queries.output));
      const text = output?.text ?? "";
      const saved = output?.savedOutputPath;
      if (text.length === 0 && saved === undefined) {
        if (error !== null) {
          return h.div
            .class("text-destructive")
            .children(m(msg`Couldn't load output: ${{ error: threadApiErrorText(error) }}`));
        }
        if (output === null) {
          return h.div.class("text-muted-foreground italic").children(m(msg("Loading output…")));
        }
        return output.running
          ? h.div.class("contents")
          : h.div.class("text-muted-foreground italic").children(m(msg("No output.")));
      }
      const scroller = h.div
        .attr("aria-keyshortcuts", "Space Shift+Space")
        .class(
          "overflow-auto text-muted-foreground",
          h.props.compact === true ? "max-h-16 whitespace-pre" : "max-h-80",
        )
        .onMount(FollowOutputEnd({}))
        .children(
          output?.truncated === true &&
            h.div.class("italic").children(m(msg("Earlier output not shown"))),
          terminalOutputSpans(text, TERMINAL_PALETTES[h.props.appearance]).map((span) =>
            span.style === null
              ? span.text
              : h.span.style(terminalSpanStyle(span.style)).children(span.text),
          ),
        );
      const notice = saved === undefined ? null : CommandOutputNotice(h, m, saved);
      if (h.props.resizable !== true) {
        return notice === null ? scroller : h.div.class("contents").children(scroller, notice);
      }
      return h.div.class("contents").children(
        scroller,
        notice,
        h.div
          .attr("role", "separator")
          .attr("aria-orientation", "horizontal")
          .attr("aria-label", m(msg("Resize command output")))
          .attr("tabindex", "0")
          .class(
            "group -mx-3 -mb-1.5 flex h-3 cursor-row-resize touch-none items-center justify-center outline-none select-none any-pointer-coarse:h-5",
          )
          .onMount(ResizeCommandOutput({}))
          .children(
            h.span
              .attr("aria-hidden", "true")
              .class(
                "h-0.5 w-8 rounded-full bg-muted-foreground/35 group-hover:bg-muted-foreground group-focus-visible:bg-primary group-active:bg-primary",
              ),
          ),
      );
    },
  })
  .pipe(Component.provide(LiveCommandOutput.layer));

/** A task delegated to a linked environment, as its Details section opens it. */
const RemoteSubagent = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  label: Schema.String,
  /** The section's title, which names the tab until the thread's own title loads. */
  title: Schema.String,
});

export const BackgroundWorkLineMessage = UiSchema.TaggedEnum({
  PressedStop: {},
  AcceptedStop: {},
  FailedStop: { message: Schema.String },
  ElapsedStopRetry: {},
  /** Details expands the background work under the line, or Hide folds it away. */
  PressedDetails: {},
  /** The probed command printed its first output. */
  SawCommandOutput: {},
  PressedOpenSubagent: { threadId: ThreadId },
  PressedOpenRemoteSubagent: { child: RemoteSubagent, intent: SideThreadIntent },
  RightClickedRemoteSubagent: { child: RemoteSubagent, x: Schema.Number, y: Schema.Number },
  DismissedRemoteSubagentMenu: {},
  PressedToggleCommand: { taskId: Schema.String },
  RequestedOpenChangeRequest: {
    url: Schema.String,
    ask: Schema.NullOr(PanelAsk),
    external: Schema.Boolean,
  },
});
type BackgroundWorkLineMessage = typeof BackgroundWorkLineMessage.Type;

export const BackgroundWorkLineEvents = UiSchema.TaggedEnum({
  RequestedOpenThread: { threadId: ThreadId },
  /** A remote task's thread on an environment this client is connected to: open it in place. */
  RequestedOpenRemoteThread: { environmentId: EnvironmentId, threadId: ThreadId },
  /** A remote task's thread, read-only through this environment's link, where `intent` asks. */
  RequestedOpenLinkedThread: { target: LinkedThreadTarget, intent: SideThreadIntent },
  FailedStop: { message: Schema.String },
  /** A watched pull request: in the right panel, or `url` in the browser. */
  RequestedOpenChangeRequest: {
    url: Schema.String,
    ask: Schema.NullOr(PanelAsk),
    external: Schema.Boolean,
  },
});

const BackgroundWorkLineProps = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** A live run's Stop is the composer's; without operate access nothing stops. */
  stopDisabled: Schema.Boolean,
  /** The server streams command output (`commandOutputStreaming`). */
  streamsOutput: Schema.Boolean,
  appearance: Appearance,
  /** A Stop in progress shows in its place; the line stays mounted so its own Stop survives. */
  hidden: Schema.Boolean,
  /** apps/web's "Waiting on you" line: only the work the user must finish, apart from the rest. */
  forUser: Schema.optional(Schema.Boolean),
  /** Subagents waiting on the user, whose Details rows offer their question instead. */
  childInputs: Schema.optional(Schema.Array(ChildThreadInput)),
  /** Drawn in a thread pop-out, which has no side panel to open a linked thread in. */
  inPopout: Schema.optional(Schema.Boolean),
});

/** apps/web's Stop on the work line: interrupts the thread, which ends its background work. */
export class StopBackgroundWork extends Command.Service<StopBackgroundWork>()(
  "t3/thread/StopBackgroundWork",
  { args: { threadId: ThreadId }, success: BackgroundWorkLineMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi;
      return ({ threadId }) =>
        api.stopBackgroundWork(threadId).pipe(
          Effect.match({
            onSuccess: () => BackgroundWorkLineMessage.AcceptedStop(),
            onFailure: (error) =>
              BackgroundWorkLineMessage.FailedStop({ message: threadApiErrorText(error) }),
          }),
        );
    }),
  );
}

const StopRequest = Schema.Struct({
  taskIds: Schema.Array(Schema.String),
  /** The server took the Stop; the tasks stay listed until they end, or the retry window passes. */
  accepted: Schema.Boolean,
});

const workOf = (result: AsyncResult.AsyncResult<BackgroundWork, unknown>): BackgroundWork =>
  Option.getOrElse(AsyncResult.value(result), (): BackgroundWork => []);

const forUserTask = (entry: BackgroundWork[number]) => entry.task.needsUserAction === true;

/** The tasks a line lists: those only the user can finish, or the thread's own. */
const lineWorkOf = (
  result: AsyncResult.AsyncResult<BackgroundWork, unknown>,
  forUser: boolean | undefined,
): BackgroundWork => workOf(result).filter((entry) => forUserTask(entry) === (forUser === true));

// Tabler's user-exclamation; Lucide has no person with an exclamation mark.
const USER_EXCLAMATION: LucideIconNode = [
  ["path", { d: "M8 7a4 4 0 1 0 8 0a4 4 0 0 0 -8 0" }],
  ["path", { d: "M6 21v-2a4 4 0 0 1 4 -4h4c.348 0 .686 .045 1.008 .128" }],
  ["path", { d: "M19 16v3" }],
  ["path", { d: "M19 22v.01" }],
];

/** As apps/web: an accepted Stop stays pending while the tasks it named are listed. */
function stopping(stop: typeof StopRequest.Type | null, work: BackgroundWork): boolean {
  return isBackgroundWorkStopPending(
    stop === null
      ? null
      : { threadKey: "", taskIds: stop.taskIds, retryAt: stop.accepted ? 0 : null },
    "",
    work.map((entry) => entry.task),
    false,
  );
}

type LineH = Html.H<BackgroundWorkLineMessage>;
type Entry = BackgroundWork[number];

function kindLabel(kind: string, m: M): string {
  switch (kind) {
    case "subagent":
      return m(msg({ context: "kind of background work" })`subagent`);
    case "command":
      return m(msg({ context: "kind of background work" })`command`);
    case "monitor":
      return m(msg({ context: "kind of background work" })`monitor`);
    case "background_task":
      return m(msg({ context: "kind of background work" })`background task`);
    default:
      return kind.replaceAll("_", " ");
  }
}

/** A task's label, in monospace when it is the command its item ran (apps/web). */
function label(h: LineH, entry: Entry, text: string) {
  return labelIsCommand(entry.line, text) ? h.span.class("font-mono").children(text) : text;
}

/**
 * apps/web BackgroundWorkDetails' sections, and whether each adds anything to the line, whose lone
 * task reads `lineLabel`.
 */
function detailSectionsOf(
  work: BackgroundWork,
  m: M,
  streamsOutput: boolean,
  lineLabel: string | undefined,
) {
  return work
    .filter(({ task }) => !isPullRequestWatchTask(task))
    .map(({ task, detail, childStatus }) => {
      const command = task.command ?? detail?.command ?? undefined;
      const description = task.description?.trim();
      const describedApart = !!description && description !== command?.trim();
      const title = describedApart
        ? description
        : command
          ? m(msg({ context: "title of a background shell command" })`Command`)
          : kindLabel(task.kind, m);
      const itemId = task.itemId ?? detail?.commandItemId ?? null;
      const outputItemId =
        itemId !== null && streamsOutput && detail?.running === true ? itemId : null;
      const childThreadId =
        task.kind === "subagent"
          ? (task.childThreadId ?? detail?.subagent?.childThreadId ?? undefined)
          : undefined;
      const remoteChild = task.kind === "subagent" ? (detail?.remoteChild ?? null) : null;
      const addsToLine =
        (describedApart && description !== lineLabel) ||
        (!!command && command.trim() !== lineLabel) ||
        childThreadId !== undefined ||
        remoteChild !== null ||
        (task.kind === "subagent" && detail?.subagent != null);
      return {
        task,
        detail,
        childStatus: childStatus ?? null,
        command,
        commandAsTitle: !!command && !describedApart,
        title,
        outputItemId,
        childThreadId,
        remoteChild,
        addsToLine,
      };
    });
}

/** The line's lone task, and the running command's output to watch until it prints anything. */
function loneSection(
  work: BackgroundWork,
  m: M,
  streamsOutput: boolean,
  outputSeenFor: TurnItemId | null,
  /** The "Waiting on you" line names no task, so Details always adds to it. */
  forUser = false,
) {
  const presentation = presentPendingBackgroundWork(
    work.map((entry) => entry.task),
    m,
  );
  const lineLabel =
    !forUser && presentation?.items.length === 1 ? presentation.items[0]?.label : undefined;
  const sections = detailSectionsOf(work, m, streamsOutput, lineLabel);
  const watches = work.map((entry) => entry.task).filter(isPullRequestWatchTask);
  const [only] = work.length === 1 ? sections : [];
  const probedItemId =
    only && !only.addsToLine && only.outputItemId !== outputSeenFor ? only.outputItemId : null;
  // Opening a dialog that only repeats the line is noise, unless the line is cut off.
  const repeatsLine =
    !!only &&
    !only.addsToLine &&
    (only.outputItemId === null || only.outputItemId !== outputSeenFor);
  return { sections, watches, only, probedItemId, repeatsLine };
}

/** apps/web BackgroundWorkStatus: the task's status, or its elapsed time while it runs. */
/** A running item that is `waiting` (awaited by the turn) says so beside its elapsed time. */
function backgroundWorkStatus(
  h: LineH,
  environmentId: EnvironmentId,
  label: string,
  item: Entry["detail"],
  waiting = false,
) {
  const running = item?.running === true && item.startedAtMs !== null;
  return h.span
    .class("ms-auto flex shrink-0 items-baseline gap-2 text-xs text-muted-foreground")
    .children(
      running && !waiting ? null : label,
      item?.startedAtMs != null &&
        item.running &&
        h.span.class("min-w-14 text-right").children(
          LiveDuration(h, {
            key: `elapsed:${item.startedAtMs}`,
            props: { environmentId, sinceMs: item.startedAtMs },
          }),
        ),
    );
}

/**
 * apps/web BackgroundWorkDetails: the subagents, with their status or the question they wait on;
 * the commands and other tasks, each command clamped with its live output; then the watched pull
 * requests.
 */
function detailSections(
  h: LineH,
  m: M,
  sections: ReturnType<typeof detailSectionsOf>,
  watches: ReadonlyArray<Entry["task"]>,
  props: typeof BackgroundWorkLineProps.Type,
  expandedCommands: ReadonlyArray<string>,
) {
  const several = sections.length + watches.length > 1;
  const agents = sections
    .filter((row) => row.task.kind === "subagent")
    .map((row) => {
      const remote = row.remoteChild;
      const request = (props.childInputs ?? []).find(
        (child) =>
          child.environmentId === (remote?.environmentId ?? props.environmentId) &&
          child.threadId === (remote?.threadId ?? row.childThreadId),
      );
      return { ...row, request };
    })
    .toSorted((left, right) => Number(!!right.request) - Number(!!left.request));
  const other = sections.filter((row) => row.task.kind !== "subagent");
  const agentRow = ({
    task,
    detail,
    childStatus,
    title,
    childThreadId,
    remoteChild,
    request,
  }: (typeof agents)[number]) => {
    const name = formatSubagentDisplayTitle(detail?.subagent?.title || title);
    const member = detail?.subagent?.member;
    // apps/web: the agent's live status, else the child thread's (PendingSubagentStatus).
    const statusLabel =
      member === undefined
        ? subagentRelationshipStatus(childStatus, m)
        : subagentStatusLabel(m, member.status);
    const opens = childThreadId !== undefined || remoteChild !== null;
    const shown = detail?.subagent?.detail;
    const showDetail = shown != null && shown !== name;
    const children = [
      h.span.class("flex min-w-0 flex-1 items-baseline gap-1.5").children(
        h.span
          .class(
            "truncate text-xs font-normal text-muted-foreground transition-colors group-hover/subagent:text-foreground",
            showDetail ? "sm:max-w-3/5 sm:shrink-0" : "",
          )
          .attr("dir", textDirection(name))
          .children(name),
        showDetail &&
          h.span
            .attr("dir", "auto")
            .class("truncate text-xs font-normal text-muted-foreground/60 max-sm:hidden")
            .children(shown),
      ),
      h.span
        .class(
          "shrink-0 text-xs font-normal text-muted-foreground/70",
          member?.status === "failed" ? "text-destructive-foreground" : "",
        )
        .children(
          opens && request !== undefined
            ? h.span
                .class("text-info-foreground group-hover/subagent:underline underline-offset-2")
                .children(request.approval ? m(msg("Open approval")) : m(msg("Open question")))
            : statusLabel,
        ),
      detail?.startedAtMs != null &&
        detail.running &&
        h.span
          .class(
            "min-w-8 shrink-0 text-end text-xs font-normal text-muted-foreground/70 tabular-nums",
          )
          .children(
            LiveDuration(h, {
              key: `elapsed:${detail.startedAtMs}`,
              props: { environmentId: props.environmentId, sinceMs: detail.startedAtMs },
            }),
          ),
    ];
    const rowClass =
      "group/subagent flex h-5.5 w-full min-w-0 items-center justify-start gap-1.5 rounded-md px-1.5 text-left text-xs font-normal text-muted-foreground outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-8 dark:hover:bg-white/[0.08]";
    const label =
      opens && request === undefined ? `${m(msg("Open subagent"))}: ${name}` : undefined;
    // apps/web SubagentTurnItemLink's hover card, on agents with a turn item.
    const withCard = <B extends View.PartTarget<"button" | "a">>(row: B) =>
      member === undefined
        ? row
        : Tooltip.Self(h, {
            key: task.taskId,
            props: { side: "top", align: "center", sideOffset: 4, holdPositionOnExit: true },
            view: (tooltip) =>
              h.span.class("contents").children(
                tooltip.trigger(row),
                Tooltip.Content(h, tooltip, {
                  variant: "glass",
                  keep: tooltip.kept,
                  children: [
                    SubagentHoverCard(h, {
                      key: `subagent-card:${member.id}`,
                      props: {
                        member: { ...member, title: name },
                        environmentId: props.environmentId,
                        threadId: props.threadId,
                      },
                    }),
                  ],
                }),
              ),
          });
    if (childThreadId !== undefined) {
      return withCard(
        PlainButton(h, {
          onPress: BackgroundWorkLineMessage.PressedOpenSubagent({ threadId: childThreadId }),
        })
          .key(task.taskId)
          .attr("data-v2-item-type", "subagent")
          .attr("aria-label", label)
          .attr("aria-description", statusLabel)
          .class(rowClass)
          .children(children),
      );
    }
    if (remoteChild !== null) {
      return withCard(
        sideThreadTrigger(
          PlainButton(h, {}),
          (intent) =>
            BackgroundWorkLineMessage.PressedOpenRemoteSubagent({
              child: { ...remoteChild, title: name },
              intent,
            }),
          ({ x, y }) =>
            BackgroundWorkLineMessage.RightClickedRemoteSubagent({
              child: { ...remoteChild, title: name },
              x,
              y,
            }),
        )
          .key(task.taskId)
          .attr("data-v2-item-type", "subagent")
          .attr("aria-label", label)
          .attr("aria-description", statusLabel)
          .class(rowClass)
          .children(children),
      );
    }
    return h.div
      .key(task.taskId)
      .attr("aria-description", statusLabel)
      .class(rowClass, "cursor-default hover:!bg-transparent")
      .children(children);
  };
  const headed = other.length > 0 || watches.length > 0;
  return h.div.class("[&>section:not(:first-child)]:pt-1").children(
    agents.length > 0 &&
      h.section
        .key("subagents")
        .attr("aria-labelledby", "background-work-subagents")
        .children(
          h.h3
            .attr("id", "background-work-subagents")
            .class(
              "flex min-h-5 items-center ps-6 text-xs font-medium text-muted-foreground/75",
              headed ? "" : "sr-only",
            )
            .children(m(msg("Subagents"))),
          agents.map((agent, index) =>
            branchRow(h, {
              key: agent.task.taskId,
              last: index === agents.length - 1 && !headed,
              child: agentRow(agent),
            }),
          ),
        ),
    other.length > 0 &&
      h.section
        .key("tasks")
        .attr(
          "aria-label",
          other.every((row) => row.task.kind === "command") ? m(msg("Commands")) : m(msg("Tasks")),
        )
        .children(
          other.map(({ task, detail, command, commandAsTitle, title, outputItemId }, index) => {
            const waiting = detail?.status === "waiting" || backgroundWorkHoldsCompletion([task]);
            const status = backgroundWorkStatus(
              h,
              props.environmentId,
              waiting
                ? m(msg({ context: "status of background work" })`Waiting`)
                : m(msg({ context: "status of background work" })`Running`),
              detail,
              waiting,
            );
            const expanded = expandedCommands.includes(task.taskId);
            return branchRow(h, {
              key: task.taskId,
              last: index === other.length - 1 && watches.length === 0,
              child: h.div.class("space-y-1 px-1.5 py-0.5 text-xs").children(
                !commandAsTitle &&
                  h.div
                    .class("flex items-baseline gap-2")
                    .children(
                      h.span
                        .class("font-medium text-muted-foreground wrap-anywhere")
                        .children(title),
                      status,
                    ),
                (command || outputItemId !== null) &&
                  h.div
                    .class("overflow-hidden rounded-lg border border-border bg-code text-xs")
                    .children(
                      command &&
                        h.div
                          .class("flex items-baseline gap-2 bg-foreground/5 px-3 py-1.5")
                          .children(
                            h.span
                              .attr("aria-hidden", "true")
                              .class("font-mono text-muted-foreground select-none")
                              .children("$"),
                            h.div.class("min-w-0 flex-1").children(
                              h.div.class("font-mono whitespace-pre-wrap wrap-anywhere").children(
                                h.div
                                  .attr("id", `background-command:${task.taskId}`)
                                  .class(expanded ? "" : "line-clamp-4")
                                  .onMount(MarkLinesCutOff({}))
                                  .children(
                                    ShellCommandBlock(h, {
                                      key: `command:${task.taskId}`,
                                      props: {
                                        command: commandDisplayText(command),
                                        appearance: props.appearance,
                                      },
                                    }),
                                  ),
                                InlineButton(h, {
                                  tone: "muted",
                                  onPress: BackgroundWorkLineMessage.PressedToggleCommand({
                                    taskId: task.taskId,
                                  }),
                                })
                                  .attr("aria-expanded", expanded ? "true" : "false")
                                  .attr("aria-controls", `background-command:${task.taskId}`)
                                  .class(
                                    "mt-1 font-sans",
                                    expanded ? "" : "hidden in-data-lines-cut-off:inline-flex",
                                  )
                                  .children(expanded ? m(msg("Show less")) : m(msg("Show more"))),
                              ),
                            ),
                            commandAsTitle && status,
                          ),
                      outputItemId !== null &&
                        h.div
                          .attr("role", "region")
                          .attr("aria-label", m(msg("Output")))
                          .class(
                            "border-t border-border px-3 py-1.5 font-mono whitespace-pre-wrap wrap-anywhere first:border-t-0 empty:hidden",
                          )
                          .children(
                            CommandOutputPanel(h, {
                              key: `output:${task.taskId}:${outputItemId}`,
                              props: {
                                environmentId: props.environmentId,
                                threadId: task.sourceThreadId ?? detail?.threadId ?? props.threadId,
                                itemId: outputItemId,
                                appearance: props.appearance,
                                compact: several,
                                resizable: true,
                              },
                            }),
                          ),
                    ),
              ),
            });
          }),
        ),
    watches.length > 0 &&
      h.div
        .key("watched-pull-requests")
        .class("ps-6")
        .children(
          WatchedPullRequests(h, {
            key: "watched-pull-requests",
            props: { environmentId: props.environmentId, threadId: props.threadId, tasks: watches },
            onEmit: (event) => BackgroundWorkLineMessage.RequestedOpenChangeRequest(event),
          }),
        ),
  );
}

/** apps/web BackgroundWorkBranchRow: a row hung off the line by a tree branch. */
function branchRow<R>(
  h: LineH,
  row: {
    readonly key: string;
    readonly last: boolean;
    readonly child: View.Input<BackgroundWorkLineMessage, R>;
  },
) {
  return h.div
    .key(row.key)
    .class("relative ps-6")
    .children(
      // One opacity group, so the spine and the rounded branch never double-darken where they meet.
      h.span
        .attr("aria-hidden", "true")
        .class(
          "pointer-events-none absolute start-2.5 -top-px bottom-0 w-3 text-muted-foreground opacity-45",
        )
        .children(
          !row.last && h.span.class("absolute inset-y-0 start-0 border-s border-current"),
          h.span.class(
            "absolute start-0 top-0 h-[calc(50%+1px)] w-full rounded-es-md border-s border-b border-current",
          ),
        ),
      row.child,
    );
}

/**
 * apps/web backgroundWorkNowItem: "Running · <command>" or a count of subagents and commands
 * still at work after their run ended, with the one task's elapsed time, Details and Stop.
 */
export const BackgroundWorkLine = Html.component({
  name: "BackgroundWorkLine",
  props: BackgroundWorkLineProps,
  model: Schema.Struct({
    stop: Schema.NullOr(StopRequest),
    detailsOpen: Schema.Boolean,
    /** The lone running command whose output has printed something, which Details then adds. */
    outputSeenFor: Schema.NullOr(TurnItemId),
    /** Commands shown whole in Details instead of clamped to four lines. */
    expandedCommands: Schema.Array(Schema.String),
    /** A remote task's right-click menu: where to open its thread. */
    remoteMenu: Schema.NullOr(
      Schema.Struct({ child: RemoteSubagent, anchor: SideThreadMenuAnchor }),
    ),
  }),
  message: BackgroundWorkLineMessage,
  events: BackgroundWorkLineEvents,
  reads: { i18n: I18n },
  queries: {
    work: {
      query: LiveBackgroundWork,
      args: ({ props }) => ({ environmentId: props.environmentId, threadId: props.threadId }),
      restore: false,
    },
    // Only the output says whether a running command has printed anything, so watch it until the
    // first text arrives, then stop. A silent command sends nothing after the first frame.
    probe: {
      query: LiveCommandOutput,
      args: ({ props, model, queries, reads }) => {
        const { only, probedItemId } = loneSection(
          lineWorkOf(queries.work, props.forUser),
          messagesFor(reads.i18n.locale),
          props.streamsOutput,
          model.outputSeenFor,
        );
        return model.detailsOpen || only === undefined || probedItemId === null
          ? undefined
          : {
              environmentId: props.environmentId,
              threadId: only.task.sourceThreadId ?? only.detail?.threadId ?? props.threadId,
              itemId: probedItemId,
            };
      },
      restore: false,
      onChange: (result) => {
        const output = Option.getOrNull(AsyncResult.value(result));
        return output !== null && output.text.length > 0
          ? BackgroundWorkLineMessage.SawCommandOutput()
          : undefined;
      },
    },
    // Where each remote task's thread opens, read while Details shows its buttons.
    remoteOpens: {
      queryMany: LiveLinkedThreadOpen,
      args: ({ props, model, queries }) =>
        model.detailsOpen
          ? [
              ...new Set(
                lineWorkOf(queries.work, props.forUser).flatMap(({ detail }) =>
                  detail?.remoteChild ? [detail.remoteChild.environmentId] : [],
                ),
              ),
            ].map((environmentId) => ({ viaEnvironmentId: props.environmentId, environmentId }))
          : [],
      restore: false,
    },
  },
  restore: (model) => ({ ...model, detailsOpen: false, remoteMenu: null }),
})
  .make({
    init: () => ({
      stop: null,
      detailsOpen: false,
      outputSeenFor: null,
      expandedCommands: [],
      remoteMenu: null,
    }),
    update: {
      PressedStop: ($) => {
        const work = workOf($.queries.work);
        if ($.props.stopDisabled || work.length === 0 || stopping($.model.stop, work)) return $;
        return $.evolve({
          stop: { taskIds: work.map((entry) => entry.task.taskId), accepted: false },
        }).run(StopBackgroundWork.make({ threadId: $.props.threadId }));
      },
      AcceptedStop: ($) =>
        $.model.stop === null ? $ : $.evolve({ stop: { ...$.model.stop, accepted: true } }),
      FailedStop: ($, { message }) =>
        $.evolve({ stop: null }).emit(BackgroundWorkLineEvents.FailedStop({ message })),
      ElapsedStopRetry: ($) => $.evolve({ stop: null }),
      PressedDetails: ($) => $.evolve({ detailsOpen: !$.model.detailsOpen }),
      SawCommandOutput: ($) => {
        const { probedItemId } = loneSection(
          lineWorkOf($.queries.work, $.props.forUser),
          messagesFor($.reads.i18n.locale),
          $.props.streamsOutput,
          $.model.outputSeenFor,
        );
        return probedItemId === null ? $ : $.evolve({ outputSeenFor: probedItemId });
      },
      PressedToggleCommand: ($, { taskId }) =>
        $.evolve({
          expandedCommands: $.model.expandedCommands.includes(taskId)
            ? $.model.expandedCommands.filter((id) => id !== taskId)
            : [...$.model.expandedCommands, taskId],
        }),
      // Details expand inline now, so opening what they list leaves them open, as apps/web.
      RequestedOpenChangeRequest: ($, event) =>
        $.emit(BackgroundWorkLineEvents.RequestedOpenChangeRequest(event)),
      PressedOpenSubagent: ($, { threadId }) =>
        $.emit(BackgroundWorkLineEvents.RequestedOpenThread({ threadId })),
      // apps/web's useLinkedThreadOpener: in place when this client is connected to that
      // machine, else read-only over this environment's link, beside the thread or in its place.
      PressedOpenRemoteSubagent: ($, { child, intent }) => {
        const open = linkedThreadOpenOf(
          $.queries.remoteOpens,
          $.props.environmentId,
          child.environmentId,
        );
        return open.mode === "direct"
          ? $.emit(
              BackgroundWorkLineEvents.RequestedOpenRemoteThread({
                environmentId: child.environmentId,
                threadId: child.threadId,
              }),
            )
          : $.emit(
              BackgroundWorkLineEvents.RequestedOpenLinkedThread({
                target: {
                  viaEnvironmentId: $.props.environmentId,
                  environmentId: child.environmentId,
                  threadId: child.threadId,
                  label: open.label ?? child.label,
                  title: child.title,
                },
                intent,
              }),
            );
      },
      DismissedRemoteSubagentMenu: ($) => $.evolve({ remoteMenu: null }),
      RightClickedRemoteSubagent: ($, { child, x, y }) => {
        const open = linkedThreadOpenOf(
          $.queries.remoteOpens,
          $.props.environmentId,
          child.environmentId,
        );
        return $.evolve({
          remoteMenu: {
            child,
            anchor: { x, y, panel: open.mode === "linked" && $.props.inPopout !== true },
          },
        });
      },
    },
    subscriptions: ({ model }) => [
      // apps/web: a Stop the server took may be pressed again once the adapter's own timeout ends.
      model.stop?.accepted === true &&
        Subscription.make("stop-retry", model.stop.taskIds.join("\n"), () =>
          Stream.fromEffect(Effect.sleep(BACKGROUND_WORK_STOP_RETRY_AFTER_MS)).pipe(
            Stream.map(() => BackgroundWorkLineMessage.ElapsedStopRetry()),
          ),
        ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const forUser = h.props.forUser === true;
      const work = lineWorkOf(h.queries.work, forUser);
      // One Stop interrupts the whole run, so it goes on one line only.
      const showStop = !forUser || workOf(h.queries.work).every(forUserTask);
      const presentation = presentPendingBackgroundWork(
        work.map((entry) => entry.task),
        m,
      );
      if (presentation === null || h.props.hidden) return h.div.class("contents");
      const rows = presentation.items.flatMap((item) => {
        const entry = work.find((candidate) => candidate.task.taskId === item.taskId);
        return entry === undefined ? [] : [{ item, entry }];
      });
      const [only] = rows.length === 1 ? rows : [];
      const newest = rows
        .filter((row) => row.entry.line?.activity)
        .toSorted(
          (left, right) =>
            (right.entry.line?.updatedAtMs ?? 0) - (left.entry.line?.updatedAtMs ?? 0),
        )[0];
      const startedAtMs = only?.entry.line?.startedAtMs ?? null;
      const isStopping = stopping(model.stop, work);
      const { sections, watches, repeatsLine } = loneSection(
        work,
        m,
        h.props.streamsOutput,
        model.outputSeenFor,
        forUser,
      );
      // apps/web styles a lone command label inside its title; the title splits around it.
      const styledOnly =
        only !== undefined &&
        only.item.label !== only.item.kind &&
        (labelIsCommand(only.entry.line, only.item.label) || only.item.label.includes("\n"));
      const title = forUser
        ? m(msg("Waiting on you"))
        : styledOnly
          ? (presentation.waiting
              ? m(msg`Waiting · ${{ label: "\u0000" }}`)
              : m(msg`Running · ${{ label: "\u0000" }}`)
            )
              .split("\u0000")
              .flatMap((piece, index) =>
                index === 0 ? [piece] : [label(h, only.entry, only.item.label), piece],
              )
          : presentation.title;
      const listed = () =>
        compactBackgroundWorkLabels(
          rows.map((row) => ({
            taskId: row.item.taskId,
            kind: row.item.kind,
            label: label(h, row.entry, row.item.label),
          })),
          m,
        ).flatMap((row, index) => [index > 0 ? ", " : "", row.label]);
      const description = forUser
        ? listed()
        : only
          ? (only.entry.line?.activity ?? null)
          : newest
            ? labelIsCommand(newest.entry.line, newest.item.label)
              ? [
                  label(h, newest.entry, newest.item.label),
                  `: ${newest.entry.line?.activity ?? ""}`,
                ]
              : `${newest.item.label}: ${newest.entry.line?.activity ?? ""}`
            : listed();
      const open = model.detailsOpen;
      const panelId = `background-work-details-${h.props.threadId}${forUser ? "-user" : ""}`;
      const details = h.button
        .key("background-work-details")
        .attr("type", "button")
        .attr("data-slot", "inline-button")
        .attr("aria-expanded", open ? "true" : "false")
        .attr("aria-controls", open ? panelId : undefined)
        // Expanding details that only repeat the line is noise, unless it is cut off or open.
        .class(
          inlineButtonClass(),
          !open && repeatsLine ? "hidden in-data-text-cut-off:inline-flex" : "",
        )
        .on("click", BackgroundWorkLineMessage.PressedDetails())
        .children(open ? m(msg("Hide")) : m(msg("Details")));
      const panel =
        open &&
        h.div
          .key("background-work-panel")
          .attr("id", panelId)
          .attr("role", "region")
          .attr("aria-label", m(msg("Background work")))
          .class(
            "mx-auto grid w-full max-w-(--chat-content-max-width) grid-rows-[1fr] opacity-100 transition-[grid-template-rows,opacity] duration-200 ease-out starting:grid-rows-[0fr] starting:opacity-0 motion-reduce:transition-none",
          )
          .children(
            h.div.class("min-h-0 overflow-hidden").children(
              h.div
                // Space scrolls the focused list, as its other scrollers, not the draft.
                .attr("aria-keyshortcuts", "Space Shift+Space")
                .class("relative mb-1.5 max-h-96 overflow-y-auto pe-0.5")
                .children(detailSections(h, m, sections, watches, h.props, model.expandedCommands)),
            ),
          );
      const remoteMenu = model.remoteMenu;
      return h.div
        .attr("data-background-work", "")
        .class("contents")
        .children(
          nowLine(h, {
            key: "line",
            // apps/web's attention line: work only the user can finish is announced.
            announce: forUser,
            icon: forUser
              ? LucideIcon(h, USER_EXCLAMATION).attr(
                  "class",
                  "pointer-events-none shrink-0 text-info-foreground",
                )
              : LucideIcon(
                  h,
                  rows.every((row) => row.item.kind !== "subagent") ? Terminal : CircleDashed,
                ),
            title,
            measureCutOff: repeatsLine,
            expanded: open,
            description:
              description !== null && (typeof description !== "object" || description.length > 0)
                ? description
                : undefined,
            actions: [
              startedAtMs !== null &&
                LiveDuration(h, {
                  key: String(startedAtMs),
                  props: { environmentId: h.props.environmentId, sinceMs: startedAtMs },
                }),
              details,
              showStop &&
                InlineButton(h, {
                  disabled: h.props.stopDisabled || isStopping,
                  onPress: BackgroundWorkLineMessage.PressedStop(),
                }).children(
                  isStopping
                    ? m(msg("Stopping..."))
                    : m(msg({ context: "verb, stops background work" })`Stop`),
                ),
            ],
          }),
          panel,
          remoteMenu !== null &&
            SideThreadMenu(h, m, {
              key: `remote-subagent-menu:${remoteMenu.child.threadId}:${remoteMenu.anchor.x}:${remoteMenu.anchor.y}`,
              anchor: remoteMenu.anchor,
              onPick: (intent) =>
                BackgroundWorkLineMessage.PressedOpenRemoteSubagent({
                  child: remoteMenu.child,
                  intent,
                }),
              onClose: () => BackgroundWorkLineMessage.DismissedRemoteSubagentMenu(),
            }),
        );
    },
  })
  .pipe(
    Component.provide([
      LiveBackgroundWork.layer,
      LiveCommandOutput.layer,
      StopBackgroundWork.layer,
      LiveLinkedThreadOpen.layer,
    ]),
  );

const ForceStopToast = Schema.Struct({
  variant: Schema.Literals(["error", "info"]),
  title: Schema.String,
  description: Schema.optional(Schema.String),
});

export const ThreadNowMessage = UiSchema.TaggedEnum({
  PressedForceStop: { runId: RunId },
  /** What Force stop did, or why it failed; null when there is nothing to say. */
  CompletedForceStop: { toast: Schema.NullOr(ForceStopToast) },
  PressedResumeGoal: {},
  PressedClearGoal: {},
  RequestedGoalOpen: {},
  RequestedGoalClose: {},
  PressedOpenChild: { environmentId: EnvironmentId, threadId: ThreadId },
  RequestedOpenThread: { threadId: ThreadId },
  RequestedOpenLinkedThread: { target: LinkedThreadTarget, intent: SideThreadIntent },
  RequestedOpenChangeRequest: {
    url: Schema.String,
    ask: Schema.NullOr(PanelAsk),
    external: Schema.Boolean,
  },
  FailedAction: { message: Schema.String },
});
type ThreadNowMessage = typeof ThreadNowMessage.Type;

export const ThreadNowEvents = UiSchema.TaggedEnum({
  /**
   * apps/web goalNowItem's Resume and Clear: `text` sent as its own turn through the composer's
   * send (its model and options, shown as sent at once); a failure reads `failureMessage`.
   */
  RequestedCommand: { text: Schema.String, failureMessage: Schema.String },
  /** A thread to open; a task delegated to a linked environment opens there. */
  RequestedOpenThread: { environmentId: EnvironmentId, threadId: ThreadId },
  /**
   * A linked environment's thread, read-only through this one's link: beside the thread or on
   * the main screen, as `intent` and "Open subagents and side chats in" say.
   */
  RequestedOpenLinkedThread: { target: LinkedThreadTarget, intent: SideThreadIntent },
  RequestedOpenChangeRequest: {
    url: Schema.String,
    ask: Schema.NullOr(PanelAsk),
    external: Schema.Boolean,
  },
  FailedAction: { message: Schema.String },
});

/** apps/web useForceStopThread: Force stop, and the toast that says what it did. */
export class ForceStopThread extends Command.Service<ForceStopThread>()(
  "t3/thread/ForceStopThread",
  { args: { threadId: ThreadId, runId: RunId, locale: Schema.String }, success: ThreadNowMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi;
      return ({ threadId, runId, locale }) => {
        const m = messagesFor(locale);
        return api.forceStop({ threadId, runId }).pipe(
          Effect.match({
            onFailure: (error) =>
              ThreadNowMessage.CompletedForceStop({
                toast: {
                  variant: "error",
                  title: m(msg("Could not force stop the agent")),
                  ...("cause" in error
                    ? { description: thrownErrorMessage(error.cause, m) ?? undefined }
                    : {}),
                },
              }),
            onSuccess: (result) => {
              const others = result.sharedWithThreadIds.length;
              return ThreadNowMessage.CompletedForceStop({
                toast:
                  result.outcome === "releasing"
                    ? {
                        variant: "info",
                        title: m(msg("Turn stopped; the agent is still shutting down")),
                      }
                    : result.outcome === "shared"
                      ? {
                          variant: "info",
                          title: m(msg("Turn stopped; the agent process kept running")),
                          description: m(
                            msg`${plural(
                              { others },
                              {
                                "=0": "It is shared with other working threads. Stop those to free it.",
                                one: part`It is shared with ${{ others }} working thread. Stop that thread to free it.`,
                                other: part`It is shared with ${{ others }} working threads. Stop those to free it.`,
                              },
                            )}`,
                          ),
                        }
                      : null,
              });
            },
          }),
        );
      };
    }),
  );
}

const ThreadNowProps = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** apps/web runIsLive: a live run's Stop is the composer's, not the work line's. */
  runIsLive: Schema.Boolean,
  /** The thread does work now, so an active goal reads as pursued rather than set. */
  working: Schema.Boolean,
  canOperate: Schema.Boolean,
  /** The thread's provider driver, which decides the goal controls the server accepts. */
  driver: Schema.NullOr(ProviderDriverKind),
  /** The server serves Force stop (`threadForceStop`) and the session may use it. */
  canForceStop: Schema.Boolean,
  streamsOutput: Schema.Boolean,
  appearance: Appearance,
  /** Subagents and side chats waiting on the user. */
  childInputs: Schema.Array(ChildThreadInput),
  /** The thread itself waits on the user, which its children's questions then wait behind. */
  awaitingUser: Schema.Boolean,
  /** Drawn in a thread pop-out, which has no side panel to open a linked thread in. */
  inPopout: Schema.optional(Schema.Boolean),
});

type NowH = Html.H<ThreadNowMessage>;

/** apps/web childInputNowItem: the subagents and side chats waiting on the user. */
function childInputLine(h: NowH, m: M, children: ReadonlyArray<ChildThreadInput>) {
  const first = children[0];
  if (first === undefined) return null;
  return nowLine(h, {
    key: `child-input:${first.threadId}`,
    announce: true,
    // The only line at the end of the timeline that needs you gets the info color.
    icon: LucideIcon(h, first.approval ? ShieldQuestionMark : MessageCircle).attr(
      "class",
      "text-info-foreground",
    ),
    title: childThreadInputsTitle(
      children.map((child) => ({
        hasPendingApprovals: child.approval,
        lineage: { sideChat: child.sideChat },
      })),
      m,
    ),
    description: children.map((child, index) =>
      h.span.key(`${child.environmentId}:${child.threadId}`).children(
        index > 0 ? " " : null,
        h.span.class("whitespace-nowrap").children(
          InlineButton(h, {
            tone: "muted",
            onPress: ThreadNowMessage.PressedOpenChild({
              environmentId: child.environmentId,
              threadId: child.threadId,
            }),
          }).children(child.title),
          index < children.length - 1 ? "," : null,
        ),
      ),
    ),
    actions: InlineButton(h, {
      onPress: ThreadNowMessage.PressedOpenChild({
        environmentId: first.environmentId,
        threadId: first.threadId,
      }),
    }).children(first.approval ? m(msg("Open approval")) : m(msg("Open question"))),
  });
}

/** apps/web runStopNowItem: a Stop the provider has not finished; Force stop once it stops answering. */
function runStopLine(
  h: NowH,
  m: M,
  stop: RunStop,
  options: {
    readonly environmentId: EnvironmentId;
    readonly canForceStop: boolean;
    readonly forceStopping: boolean;
  },
) {
  const unresponsive = stop.state === "unresponsive";
  const requestedAtMs = Date.parse(stop.requestedAt);
  return nowLine(h, {
    key: `run-stop:${stop.runId}`,
    announce: unresponsive,
    icon: unresponsive
      ? LucideIcon(h, TriangleAlert).attr("class", "text-warning-foreground")
      : LucideIcon(h, CircleStop),
    title: unresponsive
      ? m(msg("Agent not responding to Stop"))
      : m(msg({ context: "run status" })`Stopping`),
    description: unresponsive
      ? m(msg("It may be short on memory. Force stop kills its processes."))
      : undefined,
    actions: [
      LiveDuration(h, {
        key: `stop:${stop.requestedAt}`,
        props: { environmentId: options.environmentId, sinceMs: requestedAtMs },
      }),
      unresponsive &&
        options.canForceStop &&
        InlineButton(h, {
          disabled: options.forceStopping,
          onPress: ThreadNowMessage.PressedForceStop({ runId: stop.runId }),
        }).children(options.forceStopping ? m(msg("Force stopping...")) : m(msg("Force stop"))),
    ],
  });
}

/**
 * apps/web ThreadNow with its lines as useThreadLifecycle builds them: what needs you (a Stop the
 * agent ignored, else a child's question), the thread's work (a Stop in progress, else background
 * work), then the goal.
 */
export const ThreadNow = Html.component({
  name: "ThreadNow",
  props: ThreadNowProps,
  model: Schema.Struct({
    forceStopping: Schema.Boolean,
    goalOpen: Schema.Boolean,
  }),
  message: ThreadNowMessage,
  events: ThreadNowEvents,
  reads: { i18n: I18n },
  queries: {
    runStop: {
      query: LiveRunStop,
      args: ({ props }) => ({ environmentId: props.environmentId, threadId: props.threadId }),
      restore: false,
    },
    goal: {
      query: LiveThreadGoal,
      args: ({ props }) => ({ environmentId: props.environmentId, threadId: props.threadId }),
      restore: false,
    },
    // Whether work only the user can finish waits, whose line takes the attention slot.
    work: {
      query: LiveBackgroundWork,
      args: ({ props }) => ({ environmentId: props.environmentId, threadId: props.threadId }),
      restore: false,
    },
  },
  restore: (model) => ({ ...model, goalOpen: false }),
})
  .make({
    init: () => ({ forceStopping: false, goalOpen: false }),
    update: {
      PressedForceStop: ($, { runId }) =>
        !$.props.canForceStop || $.model.forceStopping
          ? $
          : $.evolve({ forceStopping: true }).run(
              ForceStopThread.make({
                threadId: $.props.threadId,
                runId,
                locale: $.reads.i18n.locale,
              }),
            ),
      CompletedForceStop: ($, { toast }) => {
        const next = $.evolve({ forceStopping: false });
        return toast === null
          ? next
          : next.send(Toast.Owner, Toast.add({ id: "thread-force-stop", ...toast }));
      },
      PressedResumeGoal: ($) =>
        !$.props.canOperate
          ? $
          : $.emit(
              ThreadNowEvents.RequestedCommand({
                text: "/goal resume",
                failureMessage: messagesFor($.reads.i18n.locale)(msg("Failed to resume goal.")),
              }),
            ),
      PressedClearGoal: ($) =>
        !$.props.canOperate
          ? $
          : $.emit(
              ThreadNowEvents.RequestedCommand({
                text: "/goal clear",
                failureMessage: messagesFor($.reads.i18n.locale)(msg("Failed to clear goal.")),
              }),
            ),
      RequestedGoalOpen: ($) => $.evolve({ goalOpen: true }),
      RequestedGoalClose: ($) => $.evolve({ goalOpen: false }),
      PressedOpenChild: ($, { environmentId, threadId }) =>
        $.emit(ThreadNowEvents.RequestedOpenThread({ environmentId, threadId })),
      RequestedOpenThread: ($, { threadId }) =>
        $.emit(
          ThreadNowEvents.RequestedOpenThread({ environmentId: $.props.environmentId, threadId }),
        ),
      RequestedOpenLinkedThread: ($, { target, intent }) =>
        $.emit(ThreadNowEvents.RequestedOpenLinkedThread({ target, intent })),
      RequestedOpenChangeRequest: ($, event) =>
        $.emit(ThreadNowEvents.RequestedOpenChangeRequest(event)),
      FailedAction: ($, { message }) => $.emit(ThreadNowEvents.FailedAction({ message })),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const stop = Option.getOrNull(AsyncResult.value(h.queries.runStop));
      const goal = Option.getOrNull(AsyncResult.value(h.queries.goal));
      // apps/web: an unanswered Stop needs the user; one in progress is the thread's work.
      const stopLine =
        stop === null
          ? null
          : runStopLine(h, m, stop, {
              environmentId: h.props.environmentId,
              canForceStop: h.props.canForceStop,
              forceStopping: model.forceStopping,
            });
      const waitsOnUser = workOf(h.queries.work).some(forUserTask);
      const goalLine =
        goal === null
          ? null
          : (() => {
              const presentation = presentProviderGoal(
                goal,
                h.props.working,
                m,
                h.reads.i18n.locale,
              );
              const controls = providerGoalControls({
                goal,
                driver: h.props.driver,
                busy: h.props.working,
              });
              return nowLine(h, {
                key: "goal",
                icon: LucideIcon(h, Target),
                title: Popover.Root(h, {
                  key: "goal-objective",
                  props: { open: model.goalOpen, side: "top" },
                  onEmit: Popover.events(h, {
                    onOpen: () => ThreadNowMessage.RequestedGoalOpen(),
                    onClose: () => ThreadNowMessage.RequestedGoalClose(),
                  }),
                  view: (popover) =>
                    h.span.class("contents").children(
                      popover
                        .trigger({ element: h.button, openOnHover: true })
                        .attr("type", "button")
                        .attr("data-slot", "inline-button")
                        .class(inlineButtonClass())
                        .children(
                          presentation.title,
                          presentation.usage === null ? null : ` · ${presentation.usage}`,
                        ),
                      Popover.Content(h, popover, {
                        padding: "none",
                        popupClass: "w-80 px-3 py-2",
                        popupAttributes: { "aria-label": m(msg("Goal objective")) },
                        children: [
                          h.p
                            .class("whitespace-pre-wrap wrap-anywhere text-sm")
                            .children(presentation.objective),
                        ],
                      }),
                    ),
                }),
                description: presentation.objective,
                ...(controls.canClear && {
                  actions: [
                    ...(controls.canResume
                      ? [
                          InlineButton(h, {
                            disabled: !h.props.canOperate,
                            onPress: ThreadNowMessage.PressedResumeGoal(),
                          }).children(m(msg({ context: "verb, resumes the goal" })`Resume`)),
                          h.span.attr("aria-hidden", "true").children("·"),
                        ]
                      : []),
                    InlineButton(h, {
                      tone: "muted",
                      disabled: !h.props.canOperate,
                      onPress: ThreadNowMessage.PressedClearGoal(),
                    }).children(m(msg({ context: "verb, clears the goal" })`Clear`)),
                  ],
                }),
              });
            })();
      const backgroundLine = (key: string, forUser: boolean) =>
        BackgroundWorkLine(h, {
          key,
          props: {
            environmentId: h.props.environmentId,
            threadId: h.props.threadId,
            // Interrupt stops the active run first, not this work; the composer owns that Stop.
            stopDisabled: h.props.runIsLive || !h.props.canOperate,
            streamsOutput: h.props.streamsOutput,
            appearance: h.props.appearance,
            hidden: stop?.state === "stopping",
            forUser,
            childInputs: h.props.childInputs,
            ...(h.props.inPopout === true ? { inPopout: true } : {}),
          },
          onEmit: (event) => {
            switch (event._tag) {
              case "RequestedOpenThread":
                return ThreadNowMessage.RequestedOpenThread({ threadId: event.threadId });
              case "RequestedOpenRemoteThread":
                return ThreadNowMessage.PressedOpenChild({
                  environmentId: event.environmentId,
                  threadId: event.threadId,
                });
              case "RequestedOpenLinkedThread":
                return ThreadNowMessage.RequestedOpenLinkedThread({
                  target: event.target,
                  intent: event.intent,
                });
              case "FailedStop":
                return ThreadNowMessage.FailedAction({ message: event.message });
              case "RequestedOpenChangeRequest":
                return ThreadNowMessage.RequestedOpenChangeRequest(event);
            }
          },
        });
      // apps/web attentionNow: an unanswered Stop, else work only the user can finish (which
      // stands in for the child questions line), else the subagents and side chats asking.
      const attention =
        stop?.state === "unresponsive"
          ? stopLine
          : waitsOnUser
            ? backgroundLine("user-action", true)
            : h.props.awaitingUser
              ? null
              : childInputLine(h, m, h.props.childInputs);
      return h.div
        .attr("data-thread-now", "")
        .class("contents")
        .children(
          attention,
          stop?.state === "stopping" && stopLine,
          backgroundLine("background-work", false),
          goalLine,
        );
    },
  })
  .pipe(
    Component.provide([
      LiveRunStop.layer,
      LiveThreadGoal.layer,
      LiveBackgroundWork.layer,
      ForceStopThread.layer,
    ]),
  );

/** apps/web threadSyncLabel. */
function syncLabel(phase: "loading" | "syncing" | "failed", m: M): string {
  switch (phase) {
    case "loading":
      return m(msg("Loading messages..."));
    case "syncing":
      return m(msg("Syncing messages..."));
    case "failed":
      return m(msg("Could not sync messages"));
  }
}

/**
 * apps/web ThreadSyncStatus: "Loading messages..." and the like, drawn by its owner in space the
 * timeline already leaves, so it never shifts the rows.
 */
export const ThreadSyncStatus = Html.component({
  name: "ThreadSyncStatus",
  props: Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
  reads: { i18n: I18n },
  queries: {
    phase: {
      query: LiveThreadSyncPhase,
      args: ({ props }) => ({ environmentId: props.environmentId, threadId: props.threadId }),
      restore: false,
    },
  },
})
  .make({
    init: () => ({}),
    update: {},
    view: (h) => {
      const status = Option.getOrNull(AsyncResult.value(h.queries.phase));
      if (status === null) return h.div.class("contents");
      const { phase, loadError } = status;
      const m = messagesFor(h.reads.i18n.locale);
      return h.div
        .attr("role", phase === "failed" ? "alert" : "status")
        .attr("data-composer-sync-status", phase)
        .class(LINE_CLASS, "pb-0")
        .children(
          LucideIcon(h, phase === "failed" ? CircleAlert : RefreshCw).attr("aria-hidden", "true"),
          // apps/web: a thread that never loaded says why instead of loading forever.
          loadError === null
            ? h.span.class("truncate").children(syncLabel(phase, m))
            : h.span
                .attr("dir", "auto")
                .class("min-w-0 wrap-break-word")
                .children(
                  m(msg("Could not load conversation")),
                  " ",
                  h.span
                    .class("ms-0.5 text-muted-foreground/60 light:text-muted-foreground/80")
                    .children(threadErrorText(loadError, m)),
                ),
        );
    },
  })
  .pipe(Component.provide(LiveThreadSyncPhase.layer));
