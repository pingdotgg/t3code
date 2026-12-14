import { ComposerSurface, composerMainSurfaceClassName } from "./chat/ComposerSurface";
import { ComposerPrimaryActions } from "./chat/ComposerPrimaryActions";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { ComposerPendingUserInputPanel } from "./chat/ComposerPendingUserInputPanel";
import { ComposerBanner } from "./chat/ComposerBanner";
import { BackgroundThreadContext } from "./chat/backgroundThread";
import { ForkInboxSignIn } from "./chat/ForkInboxSignIn"; // fork: inbox
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  seedUserInputDraftAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  RuntimeRequestId,
  type EnvironmentId,
  type ForkBotDraft,
  type ForkBotQueueEntry,
  type ForkBotQuestion,
  type OrchestrationV2UserInputQuestion,
  ThreadId,
} from "@t3tools/contracts";
import { timedSnoozePresets } from "@t3tools/client-runtime/state/thread-settled";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  MessageSquareIcon,
  AlarmClockOffIcon,
  ArrowUpRightIcon,
  ChevronRightIcon,
  ClockIcon,
  CornerDownRightIcon,
  PaperclipIcon,
  Undo2Icon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { isElectron } from "~/env";
import { useNowMinute } from "../hooks/useNowMinute";
import { useClientSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { usePendingUserInputAnswers } from "../questionAttachments";
import { SecretRequestCard } from "./chat/SecretRequestCard";
import { useQuietThreadProjection, useThreadShell } from "../state/entities";
import { useEnvironmentScope } from "../state/session";
import { refreshForkBotQuestions, useForkBot, useForkBotQuestions } from "../state/forkBots";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { cn, isMacPlatform, newMessageId } from "../lib/utils";
import { ForkDecisionPrompt, ForkDecisionOption } from "./chat/ForkDecisionPrompt";
import ChatMarkdown from "./ChatMarkdown";
import { COMMA_DRAFT_ICON, commaDraftFailureMessage } from "./chat/CommaDraftCard";
import { OptionRadio } from "./chat/ComposerPendingUserInputPanel";
import { requestCustomSnooze } from "./customSnoozeDialogStore";
import {
  buildForkBotCards,
  buildForkBotDepartments,
  createForkBotSubmissionBuffer,
  filterByForkBotDepartment,
  FORK_BOT_UNDO_WINDOW_MS,
  type ForkBotCard,
  forkBotAskQuestion,
  type ForkBotDraftChoice,
  forkBotDraftChoice,
  forkBotDraftClarificationMessage,
  type ForkBotDraftDecision,
  forkBotDraftKey,
  forkBotItemAnswer,
  forkBotItemDismiss,
  forkBotItemKey,
  type ForkBotPendingUndoEntry,
  forkBotPickerDismissAnswers,
  forkBotRequestKey,
  type ForkBotSubmissionKind,
  hasEditableTextFocus,
  holdForkBotCardOrder,
  isForkBotDraftChoiceReady,
  isForkBotUndoShortcut,
  markForkBotDraftClarified,
  markForkBotDraftsSubmitted,
  markForkBotItemSending,
  markForkBotQuestionAnswered,
  recommendedFirst,
  resolveForkBotDepartment,
  restoreForkBotDrafts,
  restoreForkBotItem,
  restoreForkBotQuestion,
  returnForkBotDrafts,
  setForkBotDraftChoice,
  settleForkBotItem,
  settleForkBotQuestion,
  useForkBotQuestionsSession,
} from "./ForkBotQuestions.logic";
import { ForkBotQuestionsFilePane, useForkBotQuestionsPanel } from "./ForkBotQuestionsFilePane";
import { ForkBotIcon } from "./Sidebar.forkBots";
import { pickSnoozePreset, resolveSnoozePresets, snoozeWakeLabel } from "./Sidebar.snooze";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { CheckboxMark } from "./ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible";
import { Menu, MenuItem, MenuItemDetail, MenuPopup, MenuSeparator, MenuTrigger } from "./ui/menu";
import { ScrollArea } from "./ui/scroll-area";
import { SidebarInset } from "./ui/sidebar";
import { Spinner } from "./ui/spinner";
import { Textarea } from "./ui/textarea";
import { toastManager } from "./ui/toast";
import { WorkspacePageContainer } from "./WorkspacePageContainer";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

const NO_DRAFTS: Record<string, PendingUserInputDraftAnswer> = {};

type Draft = ForkBotDraft & { readonly environmentId: EnvironmentId };
type Card = ForkBotCard<
  ForkBotQuestion & { readonly environmentId: EnvironmentId },
  ForkBotQueueEntry & { readonly environmentId: EnvironmentId },
  Draft
>;
type ItemCard = Extract<Card, { readonly kind: "item" }>;
type PickerCard = Extract<Card, { readonly kind: "picker" }>;
type QueueEntry = ForkBotQueueEntry & { readonly environmentId: EnvironmentId };

const submissionBuffer = createForkBotSubmissionBuffer(FORK_BOT_UNDO_WINDOW_MS);

function buildUndoToastOptions(queued: readonly ForkBotPendingUndoEntry[], onClose: () => void) {
  const latest = queued.at(-1)!;
  const title =
    latest.kind === "dismiss"
      ? latest.label
        ? m(msg`Dismissed ${{ label: latest.label }}`)
        : m(msg("Question dismissed"))
      : latest.kind === "clarify"
        ? latest.label
          ? m(msg`Clarified draft to ${{ label: latest.label }}`)
          : m(msg("Reply to agent queued"))
        : latest.label
          ? m(msg`Answered ${{ label: latest.label }}`)
          : m(msg("Answer queued"));
  const shortcut = isMacPlatform(navigator.platform) ? "⌘Z" : "Ctrl+Z";
  const description =
    queued.length === 1
      ? m(msg`${{ shortcut }} to undo`)
      : m(msg`${{ count: queued.length }} queued · ${{ shortcut }} to undo`);
  return {
    title,
    description,
    timeout: 0,
    onClose,
    data: {
      leadingIcon: <Undo2Icon aria-hidden className="size-4 text-muted-foreground" />,
      actionVariant: "outline" as const,
    },
    actionProps: {
      children: m(msg("Undo")),
      onClick: () => {
        submissionBuffer.undoLatest();
      },
    },
  };
}

const cardKey = (card: Card) =>
  card.kind === "picker"
    ? forkBotRequestKey(card)
    : card.kind === "item"
      ? forkBotItemKey(card)
      : forkBotDraftKey(card);

function useSubmissionUndo() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs imperative undo toast and window keydown/pagehide listeners with submissionBuffer while mounted
  useEffect(() => {
    let toastId: ReturnType<typeof toastManager.add> | null = null;
    const syncToast = (queued: readonly ForkBotPendingUndoEntry[]) => {
      if (queued.length === 0) {
        if (toastId !== null) {
          toastManager.close(toastId);
          toastId = null;
        }
        return;
      }
      if (toastId === null) {
        let createdId: ReturnType<typeof toastManager.add> | null = null;
        createdId = toastManager.add(
          buildUndoToastOptions(queued, () => {
            if (toastId === createdId) toastId = null;
          }),
        );
        toastId = createdId;
      } else {
        const currentId = toastId;
        toastManager.update(
          currentId,
          buildUndoToastOptions(queued, () => {
            if (toastId === currentId) toastId = null;
          }),
        );
      }
    };

    const unsubscribe = submissionBuffer.subscribe(syncToast);
    syncToast(submissionBuffer.getPending());

    const onKeyDown = (event: KeyboardEvent) => {
      if (submissionBuffer.getPending().length === 0) return;
      if (!isForkBotUndoShortcut(event, isMacPlatform(navigator.platform))) return;
      const focusTarget =
        event.target === null || event.target === window || event.target === document
          ? document.activeElement
          : event.target;
      if (hasEditableTextFocus(focusTarget)) return;
      event.preventDefault();
      event.stopPropagation();
      submissionBuffer.undoLatest();
    };
    const onPageHide = () => {
      submissionBuffer.flushAll();
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pagehide", onPageHide);
      unsubscribe();
      submissionBuffer.flushAll();
      if (toastId !== null) {
        toastManager.close(toastId);
        toastId = null;
      }
    };
  }, []);
}

// The bot report on the shell holds counts only. Load its full decisions on demand.
export function ForkThreadDecisions({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const gt = useGT();
  const { pending, questions, items } = useForkBotQuestions();
  const { answeredBots, answeredItems, sendingItems } = useForkBotQuestionsSession();
  const nowMs = Date.parse(`${useNowMinute()}Z`);
  useSubmissionUndo();
  const belongs = (entry: { environmentId: EnvironmentId; threadId: string }) =>
    entry.environmentId === environmentId && entry.threadId === threadId;
  const decisions = buildForkBotCards(
    questions.filter(belongs),
    items.filter(belongs),
    [] as Draft[],
    {
      sidebarOrder: [],
      answeredBots,
      answeredItems: new Set([...answeredItems, ...sendingItems]),
      nowMs,
    },
  )
    .groups.flat()
    .filter((card) => card.kind === "item");
  return (
    <div className="max-h-[min(46dvh,32rem)] space-y-3 overflow-y-auto overscroll-contain px-2 py-1">
      {decisions.length ? (
        decisions.map((card) => <ForkBotQuestionCard key={cardKey(card)} card={card} />)
      ) : (
        <p className="text-xs text-muted-foreground">
          {pending ? gt`Loading questions…` : gt`No open questions.`}
        </p>
      )}
    </div>
  );
}

/** Fork: one place to answer every thread's questions, live pickers and logged asks alike. */
export function ForkBotQuestionsPage() {
  const gt = useGT();
  const { pending, questions, drafts, items, bots, sidebarOrder, secretThreads } =
    useForkBotQuestions();
  const { answeredBots, answeredRequests, answeredItems, sendingItems, answeredDrafts } =
    useForkBotQuestionsSession();
  // The minute tick is a UTC time with its `Z` cut off.
  const nowMinute = `${useNowMinute()}Z`;
  const [shown, setShown] = useState<readonly string[]>([]);
  const [selectedDepartment, setSelectedDepartment] = useState<string | null>(null);
  const built = buildForkBotCards(
    questions.filter((question) => !answeredRequests.has(forkBotRequestKey(question))),
    items,
    drafts.filter((draft) => !answeredDrafts.has(forkBotDraftKey(draft))),
    {
      sidebarOrder,
      answeredBots,
      answeredItems: new Set([...answeredItems, ...sendingItems]),
      nowMs: Date.parse(nowMinute),
    },
  );
  const { order, groups: allGroups } = holdForkBotCardOrder(
    pending ? [] : shown,
    built.groups.flat(),
    cardKey,
  );
  if (!pending && (order.length !== shown.length || order.some((k, i) => k !== shown[i]))) {
    setShown(order);
  }
  const totalCardCount = allGroups.reduce((sum, cards) => sum + cards.length, 0);
  const activeDepartment = totalCardCount > 0 ? selectedDepartment : null;
  const departments = buildForkBotDepartments(allGroups.flat(), bots, activeDepartment);
  const visibleGroups =
    activeDepartment === null
      ? allGroups
      : allGroups.filter(
          (cards) => resolveForkBotDepartment(cards[0]!, bots).id === activeDepartment,
        );
  const count = totalCardCount + secretThreads.length;
  const olderAsks = filterByForkBotDepartment(built.olderAsks, bots, activeDepartment);
  const snoozed = filterByForkBotDepartment(built.snoozed, bots, activeDepartment);
  const selectedDepartmentLabel =
    departments.find((department) => department.id === activeDepartment)?.label ?? "";
  const panelThread = useForkBotQuestionsPanel(
    allGroups.map((cards) =>
      scopeThreadRef(cards[0]!.environmentId, ThreadId.make(cards[0]!.threadId)),
    ),
  );

  useSubmissionUndo();
  return (
    <SidebarInset className="relative h-dvh min-h-0 flex-row overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{gt`Inbox`}</h1>
          {count > 0 ? (
            <span className="text-xs text-muted-foreground tabular-nums">{count}</span>
          ) : null}
        </WorkspacePageHeader>
        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer className="max-w-3xl gap-6 px-3 pt-4 sm:px-6 sm:pt-7">
            {departments.length > 1 || activeDepartment !== null ? (
              <div
                data-testid="fork-bot-department-filters"
                role="group"
                aria-label={gt`Filter by department`}
                className="flex flex-wrap items-center gap-1.5"
              >
                <Button
                  size="compact"
                  variant={activeDepartment === null ? "default" : "outline"}
                  aria-pressed={activeDepartment === null}
                  data-testid="fork-bot-department-tab"
                  data-department-id="all"
                  onClick={() => setSelectedDepartment(null)}
                >
                  <T context="department filter, all departments">All</T>
                  <span
                    className={cn(
                      "tabular-nums",
                      activeDepartment === null ? "opacity-80" : "text-muted-foreground",
                    )}
                  >
                    {totalCardCount}
                  </span>
                </Button>
                {departments.map((department) => (
                  <Button
                    key={department.id}
                    size="compact"
                    variant={activeDepartment === department.id ? "default" : "outline"}
                    aria-pressed={activeDepartment === department.id}
                    data-testid="fork-bot-department-tab"
                    data-department-id={department.id}
                    onClick={() => setSelectedDepartment(department.id)}
                  >
                    <ForkBotIcon
                      bot={
                        department.iconBotKey === null
                          ? null
                          : (bots.get(department.iconBotKey) ?? null)
                      }
                      className={cn(
                        "size-3.5",
                        activeDepartment === department.id && "text-primary-foreground",
                      )}
                    />
                    <span>{department.label}</span>
                    <span
                      className={cn(
                        "tabular-nums",
                        activeDepartment === department.id ? "opacity-80" : "text-muted-foreground",
                      )}
                    >
                      {department.count}
                    </span>
                  </Button>
                ))}
              </div>
            ) : null}
            {count === 0 ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                {pending ? <Spinner size="xs" /> : null}
                {pending ? gt`Loading questions…` : gt`No open questions.`}
              </p>
            ) : visibleGroups.length === 0 && activeDepartment !== null ? (
              <div
                data-testid="fork-bot-department-empty"
                className="flex items-center gap-3 text-sm text-muted-foreground"
              >
                <p>{gt`No open questions in ${{ department: selectedDepartmentLabel }}.`}</p>
                <Button size="xs" variant="outline" onClick={() => setSelectedDepartment(null)}>
                  <T>Show all</T>
                </Button>
              </div>
            ) : (
              visibleGroups.map((cards) => (
                <section
                  key={cardKey(cards[0]!)}
                  data-testid="fork-bot-question-group"
                  className="flex flex-col gap-3"
                >
                  <BotGroupHeader card={cards[0]!} />
                  {cards.map((card) => (
                    <ForkBotQuestionCard key={cardKey(card)} card={card} />
                  ))}
                </section>
              ))
            )}
            {activeDepartment === null &&
              secretThreads.map((ref) => (
                <InboxAction
                  key={ref.environmentId + "-" + ref.threadId}
                  thread={ref}
                  label={gt`Enter credentials in thread`}
                />
              ))}
            {olderAsks.length > 0 ? <OlderAsks entries={olderAsks} /> : null}
            {snoozed.length > 0 ? <SnoozedAsks entries={snoozed} now={nowMinute} /> : null}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
      {panelThread === null ? null : <ForkBotQuestionsFilePane thread={panelThread} />}
    </SidebarInset>
  );
}

function InboxAction({
  thread,
  label,
}: {
  thread: ReturnType<typeof scopeThreadRef>;
  label: string;
}) {
  const projection = useQuietThreadProjection(thread)?.projection;
  const source = useThreadShell(thread);
  const live = projection?.visibleTurnItems.flatMap(({ item, visibility, sourceThreadId }) =>
    visibility === "local" &&
    sourceThreadId === thread.threadId &&
    item.type === "secret_request" &&
    item.secretStatus === "pending" &&
    item.status === "waiting"
      ? [
          <SecretRequestCard
            key={item.id}
            item={item}
            environmentId={thread.environmentId}
            visibility={visibility}
          />,
        ]
      : [],
  );

  if (!source) return null;
  return (
    <article className="rounded-2xl border bg-card p-4 shadow-xs">
      <Link
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(thread)}
        className="flex items-center gap-3 rounded-lg p-2 text-sm hover:bg-muted"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="truncate text-xs text-muted-foreground">{source.title}</span>
          {!live?.length && <span className="break-words">{label}</span>}
        </span>
        <ArrowUpRightIcon className="size-4 shrink-0" />
      </Link>
      {live}
    </article>
  );
}

function BotGroupHeader(props: { readonly card: Card }) {
  const group = props.card;
  const gt = useGT();
  const bot = useForkBot(group.environmentId, group.botId);
  const thread = useThreadShell(scopeThreadRef(group.environmentId, ThreadId.make(group.threadId)));
  return (
    <header className="flex min-w-0 items-center gap-2">
      {group.botId.startsWith("thread:") ? (
        <MessageSquareIcon className="size-4 text-muted-foreground" />
      ) : (
        <ForkBotIcon bot={bot} className="size-4" />
      )}
      <h2 className="min-w-0 truncate text-sm font-medium">
        {bot?.name ?? thread?.title ?? group.botId}
      </h2>
      <Link
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(
          scopeThreadRef(group.environmentId, ThreadId.make(group.threadId)),
        )}
        className="ms-auto inline-flex min-h-8 shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        {gt`Open thread`}
        <ArrowUpRightIcon className="size-3.5" />
      </Link>
    </header>
  );
}

/**
 * Every card reads like the question picker: the bot's context, then each question with its
 * options and an Other box, then any Comma drafts to send or not. A live picker answers through
 * the request; a logged ask goes to the bot thread as `<id>: <answer>`.
 */
function ForkBotQuestionCard(props: { readonly card: Card }) {
  const { card } = props;
  const phone = useMediaQuery("(max-width: 767px)");
  const gt = useGT();
  const bot = useForkBot(card.environmentId, card.botId);
  const threadRef = scopeThreadRef(card.environmentId, ThreadId.make(card.threadId));
  const thread = useThreadShell(threadRef);
  const questions: readonly OrchestrationV2UserInputQuestion[] =
    card.kind === "picker"
      ? card.questions
      : card.kind === "item"
        ? card.item.kind === "do"
          ? [
              {
                id: card.item.id,
                header: card.item.id,
                question: card.item.summary,
                options: [{ label: gt`Done`, description: gt`Done` }],
                allowCustomAnswer: true,
              },
            ]
          : [{ ...forkBotAskQuestion(card.item), forkContext: card.item.context }]
        : [];
  const context = card.kind === "item" ? [] : card.context;
  const draftKey = userInputDraftKey(
    card.environmentId,
    card.threadId,
    card.kind === "picker" ? card.requestId : `bot-item:${cardKey(card)}`,
  );
  const stored = usePendingUserInputAnswers((state) => state[draftKey] ?? NO_DRAFTS);
  const drafts = seedUserInputDraftAnswers(questions, stored);
  const answers = buildPendingUserInputAnswers(questions, drafts);
  const canOperate = useEnvironmentScope(card.environmentId, AuthOrchestrationOperateScope);
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismiss = useOrchestrationCommand(threadEnvironment.dismissUserInput, {
    reportFailure: false,
  });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const actOnDraft = useAtomCommand(serverEnvironment.actOnCommaDraft, {
    label: "act on comma draft",
    reportFailure: false,
  });
  const canActOnDrafts = useAtomValue(
    serverEnvironment.actOnCommaDraft.permissionAtom(card.environmentId),
  );
  const error = useForkBotQuestionsSession((state) => state.errors.get(cardKey(card)) ?? null);
  const draftChoices = useForkBotQuestionsSession((state) => state.draftChoices);
  const choices = card.drafts.map((draft) => forkBotDraftChoice(draftChoices, draft));
  // An empty multi-select would send the bot a bare id, so a logged ask needs a pick or words.
  const ready =
    answers !== null &&
    (card.kind !== "item" || (answers[card.item.id]?.length ?? 0) > 0) &&
    choices.every(isForkBotDraftChoiceReady);
  const baseAnswerable =
    (card.drafts.length === 0 || canActOnDrafts) &&
    (card.kind === "picker"
      ? canOperate && card.responseCapability !== "not_resumable"
      : card.kind === "item"
        ? canOperate && thread !== null
        : true);
  const needsClarificationSend = choices.some((choice) => choice.decision === "clarify");
  const answerable = baseAnswerable && (!needsClarificationSend || (canOperate && thread !== null));
  const showDismiss = card.kind === "item" || (card.kind === "picker" && card.drafts.length === 0);
  const dismissable =
    card.kind === "item"
      ? canOperate && thread !== null
      : card.kind === "picker" && card.drafts.length === 0
        ? canOperate && card.responseCapability !== "not_resumable"
        : false;

  const setDraft = (questionId: string, next: PendingUserInputDraftAnswer) =>
    usePendingUserInputAnswers.setState((state) => ({
      ...state,
      [draftKey]: { ...state[draftKey], [questionId]: next },
    }));

  const failureMessage = (result: Parameters<typeof squashAtomCommandFailure>[0]) =>
    thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Failed to send the answer.`;

  /** Sends or discards one draft, or says why it did not go. */
  const settleDraft = async (draft: Draft, choice: ForkBotDraftChoice) => {
    const isSend = choice.decision === "send";
    const result = await actOnDraft({
      environmentId: draft.environmentId,
      input: {
        threadId: draft.threadId,
        turnItemId: draft.turnItemId,
        action: isSend
          ? {
              type: "send",
              text: choice.text,
              ...(draft.subject === undefined ? {} : { subject: draft.subject }),
            }
          : { type: "discard" },
      },
    });
    const name = draft.recipientName;
    if (result._tag !== "Success") {
      return (
        commaDraftFailureMessage(squashAtomCommandFailure(result)) ??
        gt`Could not reach Comma. Try again.`
      );
    }
    if (result.value.outcome === "changed") {
      return gt`The draft to ${{ name }} was edited in Comma. Check the new text and submit again.`;
    }
    if (result.value.outcome === "gone") {
      return isSend ? gt`The draft to ${{ name }} is no longer in Comma.` : null;
    }
    return null;
  };

  /** Hides the card, holds it for the undo window, then settles its drafts and picker. */
  const submitWithDrafts = (target: Exclude<Card, ItemCard>) => {
    if (!ready || !answerable) return;
    if (target.kind === "picker" && answers === null) return;
    const key = cardKey(target);
    const snappedChoices = [...choices];
    const snappedAnswers = answers;
    const targetThread = thread;
    const snappedClarifications = target.drafts.flatMap((draft, index) =>
      snappedChoices[index]!.decision === "clarify"
        ? [forkBotDraftClarificationMessage(draft, snappedChoices[index]!.clarification)]
        : [],
    );
    if (snappedClarifications.length > 0 && targetThread === null) return;
    const firstClarifiedDraft = target.drafts.find(
      (_, index) => snappedChoices[index]!.decision === "clarify",
    );
    const label =
      firstClarifiedDraft !== undefined
        ? firstClarifiedDraft.recipientName || bot?.name || target.botId
        : target.kind === "picker"
          ? target.questions[0]?.header || bot?.name || target.botId
          : target.recipientName || bot?.name || target.botId;
    const kind: ForkBotSubmissionKind = snappedClarifications.length > 0 ? "clarify" : "answer";

    if (target.kind === "picker") markForkBotQuestionAnswered(target);
    if (target.drafts.length > 0) markForkBotDraftsSubmitted(target.drafts, key);

    submissionBuffer.enqueueStandalone({
      kind,
      label,
      restore: () => {
        if (target.kind === "picker") restoreForkBotQuestion(target);
        if (target.drafts.length > 0) restoreForkBotDrafts(target.drafts, key);
      },
      dispatch: async () => {
        if (snappedClarifications.length > 0 && targetThread !== null) {
          const result = await startTurn({
            environmentId: target.environmentId,
            input: {
              threadId: targetThread.id,
              message: {
                messageId: newMessageId(),
                role: "user",
                text: snappedClarifications.join("\n"),
                attachments: [],
              },
              runtimeMode: targetThread.runtimeMode,
              interactionMode: targetThread.interactionMode,
              dispatchMode: "auto",
            },
          });
          if (result._tag !== "Success") {
            const failure = isAtomCommandInterrupted(result)
              ? gt`Failed to send the answer.`
              : failureMessage(result);
            returnForkBotDrafts(target.drafts, key, failure);
            if (target.kind === "picker") settleForkBotQuestion(target, failure);
            return;
          }
        }
        for (const [index, draft] of target.drafts.entries()) {
          const failure = await settleDraft(draft, snappedChoices[index]!);
          if (failure !== null) {
            returnForkBotDrafts(target.drafts.slice(index), key, failure);
            if (target.kind === "picker") settleForkBotQuestion(target, failure);
            refreshForkBotQuestions(target.environmentId);
            return;
          }
        }
        if (target.kind === "picker" && snappedAnswers !== null) {
          const result = await respond({
            environmentId: target.environmentId,
            input: {
              threadId: target.threadId,
              requestId: target.requestId,
              answers: snappedAnswers,
            },
          });
          settleForkBotQuestion(
            target,
            result._tag === "Success" || isAtomCommandInterrupted(result)
              ? null
              : failureMessage(result),
          );
        }
        if (snappedClarifications.length > 0 && target.kind === "draft")
          markForkBotDraftClarified(target);
      },
    });
  };

  const dismissPicker = (picker: PickerCard) => {
    const label = picker.questions[0]?.header || bot?.name || picker.botId;
    markForkBotQuestionAnswered(picker);
    submissionBuffer.enqueueStandalone({
      kind: "dismiss",
      label,
      restore: () => restoreForkBotQuestion(picker),
      dispatch: async () => {
        const result =
          picker.responseCapability === "message"
            ? await dismiss({
                environmentId: picker.environmentId,
                input: {
                  threadId: picker.threadId,
                  requestId: picker.requestId,
                  forkRevision: picker.questions[0]?.forkRevision,
                },
              })
            : await respond({
                environmentId: picker.environmentId,
                input: {
                  threadId: picker.threadId,
                  requestId: picker.requestId,
                  answers: forkBotPickerDismissAnswers(picker.questions),
                },
              });
        settleForkBotQuestion(
          picker,
          result._tag === "Success" || isAtomCommandInterrupted(result)
            ? null
            : failureMessage(result),
          { followUp: false },
        );
      },
    });
  };

  const sendItemAnswer = (
    item: ItemCard,
    text: string,
    kind: ForkBotSubmissionKind,
    options?: { readonly followUp?: boolean },
  ) => {
    if (thread === null) return;
    const targetThread = thread;
    markForkBotItemSending(item);
    submissionBuffer.enqueueBatched({
      kind,
      label: item.item.id,
      threadKey: `${item.environmentId}\n${item.threadId}`,
      text,
      send: async (batchedText) => {
        const result = await startTurn({
          environmentId: item.environmentId,
          input: {
            threadId: targetThread.id,
            message: {
              messageId: newMessageId(),
              role: "user",
              text: batchedText,
              attachments: [],
            },
            runtimeMode: targetThread.runtimeMode,
            interactionMode: targetThread.interactionMode,
            dispatchMode: "auto",
          },
        });
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
        return failureMessage(result);
      },
      settle: (error) => settleForkBotItem(item, error, options),
      restore: () => restoreForkBotItem(item),
    });
  };

  const submitItem = (item: ItemCard) => {
    const answer = answers?.[item.item.id];
    if (!ready || answer === undefined) return;
    sendItemAnswer(item, forkBotItemAnswer(item.item.id, answer), "answer");
  };

  const dismissItem = (item: ItemCard) => {
    sendItemAnswer(item, forkBotItemDismiss(item.item.id), "dismiss", { followUp: false });
  };

  const single = questions.length === 1 ? questions[0] : undefined;
  const mobileQuestion =
    phone &&
    single &&
    !card.drafts.length &&
    !context.length &&
    (card.kind === "item" || (card.kind === "picker" && card.responseCapability === "message"))
      ? single
      : null;
  const dismissQuestion = () => {
    if (card.kind === "item") dismissItem(card);
    else if (card.kind === "picker") dismissPicker(card);
  };
  const submit = () => {
    if (card.kind === "item") submitItem(card);
    else submitWithDrafts(card);
  };
  return (
    <article
      data-testid="fork-bot-question-card"
      className={
        mobileQuestion
          ? "flex min-w-0 flex-col gap-1"
          : "flex min-w-0 flex-col gap-4 rounded-2xl border border-foreground/10 bg-card p-4 shadow-xs sm:gap-5 sm:p-6"
      }
    >
      {card.due === null && card.followUpTo === null ? null : (
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {card.due === null ? null : (
            <Badge variant="warning" size="sm">
              {gt`Due ${{ date: new Date(card.due).toLocaleDateString(undefined, { month: "short", day: "numeric" }) }}`}
            </Badge>
          )}
          {card.followUpTo === null ? null : (
            <span
              data-testid="fork-bot-question-follow-up"
              className="flex min-w-0 items-center gap-1.5"
            >
              <CornerDownRightIcon className="size-3.5 shrink-0" />
              <span className="min-w-0 truncate">
                {card.followUpTo
                  ? gt`Follow-up to “${{ header: card.followUpTo }}”`
                  : gt`Follow-up to your answer`}
              </span>
            </span>
          )}
        </div>
      )}
      {context.length > 0 ? (
        <Collapsible defaultOpen>
          <CollapsibleTrigger className="group flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
            <ChevronRightIcon className="size-3.5 transition-transform group-data-panel-open:rotate-90" />
            {gt`Context`}
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div className="mt-2 flex flex-col divide-y rounded-lg bg-muted/40">
              {context.map((text) => (
                <ChatMarkdown
                  key={text}
                  text={text}
                  cwd={undefined}
                  threadRef={threadRef}
                  className="p-3 text-sm wrap-anywhere"
                />
              ))}
            </div>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
      {mobileQuestion ? (
        <ComposerSurface.Shell>
          <ComposerBanner.Attachment>
            <ComposerBanner.Root variant="info">
              <BackgroundThreadContext value={true}>
                <ComposerPendingUserInputPanel
                  pendingUserInputs={[
                    {
                      requestId:
                        card.kind === "picker" ? card.requestId : RuntimeRequestId.make(draftKey),
                      createdAt: card.kind === "picker" ? card.createdAt : "",
                      questions: [
                        { ...mobileQuestion, multiSelect: mobileQuestion.multiSelect ?? false },
                      ],
                      responseMode: "message",
                      responseCapability: "message",
                      dismissible: dismissable,
                    },
                  ]}
                  threadRef={threadRef}
                  cwd={undefined}
                  disabled={!answerable}
                  respondingRequestIds={[]}
                  answers={drafts}
                  questionIndex={0}
                  onToggleOption={(id, value) => {
                    setDraft(
                      id,
                      togglePendingUserInputOptionSelection(mobileQuestion, drafts[id], value),
                    );
                    return true;
                  }}
                  onAdvance={() => {}}
                  onDismiss={dismissQuestion}
                />
              </BackgroundThreadContext>
            </ComposerBanner.Root>
          </ComposerBanner.Attachment>
          <ComposerSurface.Host>
            <form
              className={composerMainSurfaceClassName()}
              onSubmit={(event) => {
                event.preventDefault();
                if (ready && answerable) submit();
              }}
            >
              <div className="px-1.5 pt-1.5 text-base">
                {mobileQuestion.allowCustomAnswer !== false && (
                  <Textarea
                    unstyled

                    aria-label={gt`Other answer for ${{ header: mobileQuestion.header }}`}
                    placeholder={gt`Write your own answer`}
                    disabled={!answerable}
                    value={drafts[mobileQuestion.id]?.customAnswer ?? ""}
                    onChange={(event) =>
                      setDraft(
                        mobileQuestion.id,
                        setPendingUserInputCustomAnswer(
                          mobileQuestion,
                          drafts[mobileQuestion.id],
                          event.target.value,
                        ),
                      )
                    }
                    rows={1}
                  />
                )}
              </div>
              <div className="flex items-center justify-end gap-2 px-2.5 pb-2">
                {error && (
                  <p role="alert" className="me-auto text-xs text-destructive-foreground">
                    {error}
                  </p>
                )}
                {card.kind === "item" && card.item.kind === "decide" && (
                  <SnoozeMenu entry={card} disabled={!canOperate} />
                )}
                <ComposerPrimaryActions
                  compact
                  canOperateThread={answerable}
                  pendingAction={{
                    questionIndex: 0,
                    isLastQuestion: true,
                    canAdvance: ready,
                    isResponding: false,
                    isComplete: ready,
                  }}
                  isRunning={false}
                  canInterrupt={false}
                  isSendBusy={false}
                  sendDisabledReason={null}
                  isEnvironmentUnavailable={false}
                  isPreparingWorktree={false}
                  hasSendableContent={ready}
                  onPreviousPendingQuestion={() => {}}
                  onInterrupt={() => {}}
                />
              </div>
            </form>
          </ComposerSurface.Host>
        </ComposerSurface.Shell>
      ) : (
        questions.map((question) => (
          <QuestionBlock
            key={question.id}
            question={question}
            requestId={card.kind === "picker" ? card.requestId : undefined}
            draft={drafts[question.id]}
            disabled={!baseAnswerable}
            threadRef={threadRef}
            onChange={(next) => setDraft(question.id, next)}
          />
        ))
      )}
      {card.drafts.map((draft, index) => (
        <DraftBlock
          key={forkBotDraftKey(draft)}
          draft={draft}
          choice={choices[index]!}
          disabled={!baseAnswerable}
        />
      ))}
      {!mobileQuestion && (
        <footer className="flex flex-wrap items-center justify-end gap-2">
          {error === null ? null : (
            <p className="me-auto text-xs text-destructive-foreground">{error}</p>
          )}
          {card.kind === "picker" && card.responseCapability === "not_resumable" ? (
            <p className="me-auto text-xs text-muted-foreground">
              {gt`This question can no longer be answered here. Open the thread.`}
            </p>
          ) : null}
          {showDismiss ? (
            <Button
              size="sm-touch"
              className="me-auto"
              variant="ghost-muted"
              data-testid="fork-bot-question-dismiss"
              disabled={!dismissable}
              onClick={dismissQuestion}
            >
              <T context="verb, drop a bot question without answering">Dismiss</T>
            </Button>
          ) : null}
          {/* A live picker has an agent blocked on it, so only a logged ask can wait. */}
          {card.kind === "item" && card.item.kind === "decide" ? (
            <SnoozeMenu entry={card} disabled={!canOperate} />
          ) : null}
          <Button
            size="lg"
            variant={ready && answerable ? "default" : "secondary"}
            disabled={!answerable || !ready}
            onClick={submit}
          >
            {questions.length === 0
              ? choices.length > 0 && choices.every((choice) => choice.decision === "clarify")
                ? gt`Reply to agent`
                : gt`Submit`
              : questions.length > 1
                ? gt`Submit answers`
                : gt`Submit answer`}
          </Button>
        </footer>
      )}
    </article>
  );
}

function useSnoozeItem(entry: QueueEntry) {
  const snoozeItem = useOrchestrationCommand(threadEnvironment.snoozeBotItem);
  return (snoozedUntil: string | null) =>
    void snoozeItem({
      environmentId: entry.environmentId,
      input: { threadId: ThreadId.make(entry.threadId), itemId: entry.item.id, snoozedUntil },
    });
}

/** The thread snooze menu, for one logged ask: the same presets, then a custom time. */
function SnoozeMenu(props: { readonly entry: QueueEntry; readonly disabled: boolean }) {
  const { environmentId } = props.entry;
  const [open, setOpen] = useState(false);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const messages = useMessages();
  const snooze = useSnoozeItem(props.entry);
  const presets = open
    ? timedSnoozePresets(
        // oxlint-disable-next-line react/purity -- Presets are resolved only while the menu is open, so each opening reads a fresh time.
        resolveSnoozePresets(new Date(), timestampFormat, environmentId, messages),
      )
    : [];
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger render={<Button size="sm" variant="outline" disabled={props.disabled} />}>
        <ClockIcon />
        <T context="verb">Snooze</T>
      </MenuTrigger>
      <MenuPopup side="top" align="end">
        {presets.map((preset) => (
          <MenuItem
            key={preset.id}
            onClick={() => {
              const picked = pickSnoozePreset(presets, preset.id, timestampFormat, environmentId);
              if (picked) snooze(picked.snoozedUntil);
            }}
          >
            {preset.label}
            <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
          </MenuItem>
        ))}
        {presets.length > 0 ? <MenuSeparator /> : null}
        <MenuItem
          onClick={async () => {
            const choice = await requestCustomSnooze();
            if (choice) snooze(choice.snoozedUntil);
          }}
        >
          <T>Custom…</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/** Asks the user put off: out of the cards and the counts until their time, or until woken. */
function SnoozedAsks(props: { readonly entries: ReadonlyArray<QueueEntry>; readonly now: string }) {
  const gt = useGT();
  return (
    <Collapsible data-testid="fork-bot-snoozed-asks">
      <CollapsibleTrigger className="group flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
        <ChevronRightIcon className="size-3.5 transition-transform group-data-panel-open:rotate-90" />
        {gt({ context: "sidebar section" })`Snoozed`}
        <span className="ms-1 tabular-nums">{props.entries.length}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ul className="mt-2 flex flex-col gap-1.5 text-xs text-muted-foreground">
          {props.entries.map((entry) => (
            <SnoozedAsk key={forkBotItemKey(entry)} entry={entry} now={props.now} />
          ))}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function SnoozedAsk(props: { readonly entry: QueueEntry; readonly now: string }) {
  const { entry } = props;
  const messages = useMessages();
  const bot = useForkBot(entry.environmentId, entry.botId);
  const canOperate = useEnvironmentScope(entry.environmentId, AuthOrchestrationOperateScope);
  const snooze = useSnoozeItem(entry);
  return (
    <li data-testid="fork-bot-snoozed-ask" className="flex min-w-0 items-center gap-2">
      <ForkBotIcon bot={bot} className="size-3.5" />
      <span className="shrink-0 font-medium text-foreground/80">{entry.item.id}</span>
      <span className="min-w-0 flex-1 truncate">{entry.item.summary}</span>
      {entry.item.snoozedUntil === undefined ? null : (
        <span className="flex shrink-0 items-center gap-1 tabular-nums">
          <ClockIcon className="size-3" />
          {snoozeWakeLabel(entry.item.snoozedUntil, { now: props.now }, messages)}
        </span>
      )}
      <Button size="xs" variant="outline" disabled={!canOperate} onClick={() => snooze(null)}>
        <AlarmClockOffIcon />
        <T>Wake</T>
      </Button>
    </li>
  );
}

/** Decides logged before they carried a question: counted here, listed on demand. */
function OlderAsks(props: {
  readonly entries: ReadonlyArray<ForkBotQueueEntry & { readonly environmentId: EnvironmentId }>;
}) {
  const gt = useGT();
  const count = props.entries.length;
  return (
    <Collapsible data-testid="fork-bot-older-asks">
      <CollapsibleTrigger className="group flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
        <ChevronRightIcon className="size-3.5 transition-transform group-data-panel-open:rotate-90" />
        {count === 1
          ? gt`1 older ask needs its bot to reframe it`
          : gt`${{ count }} older asks need their bot to reframe them`}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ul className="mt-2 flex flex-col gap-1.5 text-xs text-muted-foreground">
          {props.entries.map((entry) => (
            <OlderAsk key={forkBotItemKey(entry)} entry={entry} />
          ))}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function OlderAsk(props: {
  readonly entry: ForkBotQueueEntry & { readonly environmentId: EnvironmentId };
}) {
  const { entry } = props;
  const bot = useForkBot(entry.environmentId, entry.botId);
  return (
    <li className="flex min-w-0 items-center gap-2">
      <ForkBotIcon bot={bot} className="size-3.5" />
      <span className="shrink-0 font-medium text-foreground/80">{entry.item.id}</span>
      <span className="min-w-0 truncate">{entry.item.summary}</span>
    </li>
  );
}

function QuestionBlock(props: {
  readonly requestId: import("@t3tools/contracts").RuntimeRequestId | undefined;
  readonly question: OrchestrationV2UserInputQuestion;
  readonly draft: PendingUserInputDraftAnswer | undefined;
  readonly disabled: boolean;
  readonly threadRef: ReturnType<typeof scopeThreadRef>;
  readonly onChange: (next: PendingUserInputDraftAnswer) => void;
}) {
  const { question, draft, disabled } = props;
  const gt = useGT();
  return (
    <fieldset
      aria-label={question.question}
      className="flex min-w-0 flex-col gap-3.5 [&+fieldset]:mt-1 [&+fieldset]:border-t [&+fieldset]:pt-5"
      disabled={disabled}
    >
      <ForkDecisionPrompt
        question={question.question}
        context={question.forkContext}
        threadRef={props.threadRef}
      />
      {question.forkSignInInstanceId && props.requestId && (
        <ForkInboxSignIn
          threadRef={props.threadRef}
          requestId={props.requestId}
          questionId={question.id}
          instanceId={question.forkSignInInstanceId}
        />
      )}
      {question.options.length > 0 && (
        <div className="flex flex-col gap-2">
          {recommendedFirst(question.options).map((option) => {
            const value = option.value ?? option.label;
            const selected = isPendingUserInputOptionSelected(question, draft, value);
            return (
              <button
                key={value}
                type="button"
                aria-pressed={selected}
                onClick={() =>
                  props.onChange(togglePendingUserInputOptionSelection(question, draft, value))
                }
                className={cn(
                  "flex w-full items-center gap-3 rounded-xl border px-3.5 py-3 text-start outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60",
                  selected
                    ? "border-primary/70 bg-primary/5 text-foreground"
                    : "border-foreground/12 bg-background/50 hover:border-foreground/25 hover:bg-muted/40",
                )}
              >
                <span className="pointer-events-none flex h-5 shrink-0 items-center">
                  {question.multiSelect ? (
                    <CheckboxMark checked={selected} variant="contrast" />
                  ) : (
                    <OptionRadio checked={selected} />
                  )}
                </span>
                <ForkDecisionOption option={option} />
              </button>
            );
          })}
        </div>
      )}
      {question.allowCustomAnswer === false ? null : (
        <Textarea
          size="lg"
          aria-label={gt`Other answer for ${{ header: question.header }}`}
          placeholder={gt`Write your own answer`}
          value={draft?.customAnswer ?? ""}
          onChange={(event) =>
            props.onChange(setPendingUserInputCustomAnswer(question, draft, event.target.value))
          }
          rows={1}
        />
      )}
    </fieldset>
  );
}

const optionClassName = (selected: boolean) =>
  cn(
    "flex w-full items-start gap-2.5 rounded-md px-1.5 py-2 text-start outline-none transition-colors focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25 disabled:cursor-not-allowed disabled:opacity-50",
    selected ? "text-foreground" : "text-foreground/70 hover:bg-muted/30",
  );

/** A Comma draft the bot wrote: its text to edit, and whether it goes out with the card. */
function DraftBlock(props: {
  readonly draft: Draft;
  readonly choice: ForkBotDraftChoice;
  readonly disabled: boolean;
}) {
  const { draft, choice } = props;
  const gt = useGT();
  const clarificationRef = useRef<HTMLTextAreaElement>(null);
  const Icon = COMMA_DRAFT_ICON[draft.platform];
  const name = draft.recipientName;
  const options: ReadonlyArray<{
    readonly decision: ForkBotDraftDecision;
    readonly label: string;
    readonly description?: string;
    readonly testId?: string;
  }> = [
    { decision: "send", label: gt`Send` },
    { decision: "discard", label: gt`Don't send` },
    {
      decision: "clarify",
      label: gt`Reply to agent`,
      description: gt`Do not send; ask the bot to revise or clarify`,
      testId: "fork-bot-draft-decision-clarify",
    },
  ];
  return (
    <fieldset
      data-testid="fork-bot-draft"
      className="flex min-w-0 flex-col gap-1.5 border-t pt-3"
      disabled={props.disabled}
    >
      <div className="flex min-w-0 items-center gap-2">
        <Badge variant="outline" size="sm" className="shrink-0">
          {gt`Draft`}
        </Badge>
        <Icon className="size-4 shrink-0" />
        <span className="min-w-0 truncate text-sm font-medium">{name}</span>
        {draft.recipientAddress !== "" && draft.recipientAddress !== name ? (
          <span className="min-w-0 truncate text-xs text-muted-foreground tabular-nums">
            {draft.recipientAddress}
          </span>
        ) : null}
        <Button
          size="xs"
          variant="ghost-muted"
          className="ms-auto shrink-0"
          render={<a href={draft.url} target="_blank" rel="noopener noreferrer" />}
        >
          {gt`Open in Comma`}
          <ArrowUpRightIcon aria-hidden />
        </Button>
      </div>
      {draft.subject === undefined ? null : (
        <p className="text-sm wrap-anywhere">
          <span className="text-muted-foreground">{gt`Subject:`}</span> {draft.subject}
        </p>
      )}
      <Textarea
        aria-label={gt`Message to ${{ name }}`}
        value={choice.text}
        onChange={(event) => setForkBotDraftChoice(draft, { text: event.currentTarget.value })}
      />
      {draft.attachments.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {draft.attachments.map((file) => (
            <span
              key={file}
              className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs text-muted-foreground"
            >
              <PaperclipIcon className="size-3" aria-hidden />
              {file}
            </span>
          ))}
        </div>
      ) : null}
      <div className="-mx-1.5 flex flex-col">
        {options.map((option) => {
          const selected = choice.decision === option.decision;
          return (
            <button
              key={option.decision}
              type="button"
              aria-pressed={selected}
              data-testid={option.testId}
              onClick={() => {
                setForkBotDraftChoice(draft, { decision: option.decision });
                if (option.decision === "clarify") {
                  clarificationRef.current?.focus();
                }
              }}
              className={optionClassName(selected)}
            >
              <span className="pointer-events-none flex h-5 shrink-0 items-center">
                <OptionRadio checked={selected} />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-sm font-medium">{option.label}</span>
                {option.description === undefined ? null : (
                  <span className="text-2xs text-secondary-label wrap-anywhere">
                    {option.description}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
      <Textarea
        ref={clarificationRef}
        data-testid="fork-bot-draft-clarification"
        aria-label={gt`Message the agent about draft to ${{ name }}`}
        placeholder={gt`Message the agent instead…`}
        value={choice.clarification}
        onChange={(event) => {
          const clarification = event.currentTarget.value;
          setForkBotDraftChoice(draft, {
            clarification,
            ...(clarification.trim().length > 0 ? { decision: "clarify" } : {}),
          });
        }}
        rows={1}
      />
    </fieldset>
  );
}
