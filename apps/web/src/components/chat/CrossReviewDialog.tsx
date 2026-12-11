import { useAtomValue } from "@effect/atom-react";
import {
  crossReviewDecision,
  crossReviewLoopMarkdown,
  crossReviewStatus,
  latestCrossReviewLoop,
  sortCrossReviewFindings,
} from "@t3tools/client-runtime/cross-review";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  CROSS_REVIEW_MAX_REVIEWERS,
  crossReviewersFor,
  isCrossReviewLoopActive,
  isCrossReviewProviderReady,
  type CrossReviewDecisionKind,
  type CrossReviewFinding,
  type CrossReviewLoop,
  type CrossReviewLoopId,
  type CrossReviewMaxRounds,
  type CrossReviewReview,
  type CrossReviewRound,
  type CrossReviewScope,
  type CrossReviewSeverity,
  type ModelSelection,
  type ScopedThreadRef,
  type ServerProvider,
  AuthSettingsWriteScope,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useLocale, useMessages, type Msg } from "gt-react";
import { CopyIcon, PlusIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { providerInstanceEntriesFor } from "~/providerInstances";
import {
  closeCrossReviewDialog,
  crossReviewDialogAtom,
  openCrossReviewDialog,
  startCrossReview,
} from "~/state/crossReview";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useCrossReviewLoops } from "./CrossReviewBanner";
import {
  CrossReviewerPicker,
  crossReviewerLabel,
  crossReviewerModelLabel,
  withCrossReviewer,
} from "./CrossReviewReviewer";

export function CrossReviewDialogHost() {
  const dialog = useAtomValue(crossReviewDialogAtom);
  if (dialog === null) return null;
  const key = `${dialog.threadRef.environmentId}:${dialog.threadRef.threadId}`;
  return dialog.view === "start" ? (
    <CrossReviewStartOrCurrent
      key={`${key}:${dialog.scope ?? "changes"}`}
      threadRef={dialog.threadRef}
      scope={dialog.scope ?? "changes"}
    />
  ) : (
    <CrossReviewDetailsDialog
      key={`${key}:${dialog.loopId}`}
      threadRef={dialog.threadRef}
      loopId={dialog.loopId}
    />
  );
}

function onOpenChange(open: boolean) {
  if (!open) closeCrossReviewDialog();
}

function failureToast(title: string) {
  return (result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        ...(error instanceof Error ? { description: error.message } : {}),
      }),
    );
  };
}

const ROUND_CHOICES: ReadonlyArray<CrossReviewMaxRounds> = [1, 2, 3, 4, 5, "untilClean"];

function roundsLabel(rounds: CrossReviewMaxRounds, gt: ReturnType<typeof useGT>) {
  return rounds === "untilClean"
    ? gt`Until reviewers find nothing new`
    : gt`${plural({ count: rounds }, { one: part`${{ count: rounds }} round`, other: part`${{ count: rounds }} rounds` })}`;
}

function modelName(providers: ReadonlyArray<ServerProvider>, selection: ModelSelection) {
  const model = providers
    .find((provider) => provider.instanceId === selection.instanceId)
    ?.models.find((candidate) => candidate.slug === selection.model);
  return model?.name ?? selection.model;
}

/** A thread runs one cross-review at a time, so starting while one runs shows that one instead. */
function CrossReviewStartOrCurrent({
  threadRef,
  scope,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly scope: CrossReviewScope;
}) {
  const latest = latestCrossReviewLoop(useCrossReviewLoops(threadRef));
  const [shown, setShown] = useState<CrossReviewLoopId | null>(null);
  // Stays on that loop once it ends, rather than turning into a fresh start form under the cursor.
  if (latest !== null && isCrossReviewLoopActive(latest) && shown !== latest.id) {
    setShown(latest.id);
  }
  return shown !== null ? (
    <CrossReviewDetailsDialog threadRef={threadRef} loopId={shown} />
  ) : (
    <CrossReviewStartDialog threadRef={threadRef} previous={latest} scope={scope} />
  );
}

function CrossReviewStartDialog({
  threadRef,
  previous,
  scope,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly previous: CrossReviewLoop | null;
  readonly scope: CrossReviewScope;
}) {
  const audit = scope === "project";
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const shell = useThreadShell(threadRef);
  const settings = useEnvironmentSettings(threadRef.environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(threadRef.environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const saved = settings.crossReview;
  const implementer = shell?.modelSelection ?? null;
  // Null: the server picks one model from each other provider that can hand back a review.
  const [picked, setPicked] = useState<ReadonlyArray<ModelSelection> | null>(null);
  // In an audit the thread's own model audits too, so its findings sit beside everyone else's.
  const [includeImplementer, setIncludeImplementer] = useState(audit || saved.includeImplementer);
  const [focus, setFocus] = useState("");
  const [ownPicked, setOwnPicked] = useState<ModelSelection | null>(null);
  const [maxRounds, setMaxRounds] = useState<CrossReviewMaxRounds>(saved.maxRounds);
  const [askEachStep, setAskEachStep] = useState(saved.askEachStep);
  const [starting, setStarting] = useState(false);
  const canSaveDefaults = useEnvironmentScope(threadRef.environmentId, AuthSettingsWriteScope);
  const updateSettings = useUpdateEnvironmentSettings(threadRef.environmentId);
  const reviewers = picked ?? [];
  const instanceEntries = providerInstanceEntriesFor(
    providers,
    settings,
    shell?.projectId ?? null,
  ).filter((entry) => {
    const provider = providers.find((candidate) => candidate.instanceId === entry.instanceId);
    return provider !== undefined && isCrossReviewProviderReady(provider);
  });
  const taken = (selection: ModelSelection, except?: number) =>
    reviewers.some(
      (reviewer, at) =>
        at !== except &&
        reviewer.instanceId === selection.instanceId &&
        reviewer.model === selection.model,
    );
  const nextReviewer = (): ModelSelection | null => {
    const unused = instanceEntries.filter(
      (entry) => !reviewers.some((reviewer) => reviewer.instanceId === entry.instanceId),
    );
    for (const entry of [...unused, ...instanceEntries]) {
      const model = entry.models.find(
        (candidate) => !taken(createModelSelection(entry.instanceId, candidate.slug)),
      );
      if (model !== undefined) return createModelSelection(entry.instanceId, model.slug);
    }
    return null;
  };
  const addable =
    picked !== null && reviewers.length < CROSS_REVIEW_MAX_REVIEWERS && nextReviewer() !== null;
  const canStart =
    shell !== null && (picked === null || reviewers.length > 0 || includeImplementer) && !starting;
  const automatic = crossReviewersFor(
    providers.filter((provider) =>
      instanceEntries.some((entry) => entry.instanceId === provider.instanceId),
    ),
    implementer,
    saved.reviewers,
  );
  const ownReviewer = ownPicked ?? implementer;
  // The thread's own review stays on its provider; only the model and effort change.
  const ownEntries = instanceEntries.filter(
    (entry) => entry.instanceId === implementer?.instanceId,
  );
  const implementerName = ownReviewer === null ? null : modelName(providers, ownReviewer);
  const includeImplementerLabel = audit
    ? implementerName === null
      ? gt`Also audit with this thread's model`
      : gt`Also audit with ${{ model: implementerName }}`
    : implementerName === null
      ? gt`Also review with this thread's model`
      : gt`Also review with ${{ model: implementerName }}`;
  const rememberedReviewers = (picked ?? []).reduce(
    (all, reviewer) => withCrossReviewer(all, providers, reviewer),
    saved.reviewers,
  );

  const rememberChoices = () => {
    if (!canSaveDefaults) return;
    const patch = {
      ...(JSON.stringify(rememberedReviewers) === JSON.stringify(saved.reviewers)
        ? {}
        : { reviewers: rememberedReviewers }),
      ...(audit || includeImplementer === saved.includeImplementer ? {} : { includeImplementer }),
      ...(maxRounds === saved.maxRounds ? {} : { maxRounds }),
      ...(askEachStep === saved.askEachStep ? {} : { askEachStep }),
    };
    if (Object.keys(patch).length > 0) updateSettings({ crossReview: patch });
  };

  const start = () => {
    if (!canStart) return;
    setStarting(true);
    const focusNote = focus.trim();
    void startCrossReview(threadRef, {
      ...(picked === null ? {} : { reviewers: picked }),
      includeImplementer,
      ...(includeImplementer && ownPicked !== null ? { implementerSelection: ownPicked } : {}),
      maxRounds,
      askEachStep,
      ...(audit ? { scope } : {}),
      ...(audit && focusNote !== "" ? { focus: focusNote } : {}),
    }).then((started) => {
      setStarting(false);
      if (!started) return;
      rememberChoices();
      closeCrossReviewDialog();
    });
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{audit ? gt`Full audit` : gt`Cross-review`}</DialogTitle>
          <DialogDescription>
            {audit
              ? implementer === null
                ? gt`Every agent audits the whole project from scratch. The thread's agent then weighs all the findings, its own included, and fixes the ones it agrees with.`
                : gt`Every agent audits the whole project from scratch. ${{ agent: modelName(providers, implementer) }} then weighs all the findings, its own included, and fixes the ones it agrees with.`
              : implementer === null
                ? gt`Other agents review what this thread changed. The thread's agent then weighs their findings and fixes the ones it agrees with.`
                : gt`Other agents review what this thread changed. ${{ agent: modelName(providers, implementer) }} then weighs their findings and fixes the ones it agrees with.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-5">
            {previous === null ? null : (
              <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm">
                <span className="min-w-0 truncate text-muted-foreground">
                  {gt`Last time: ${{ status: crossReviewStatus(previous, locale, m).title }}`}
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    openCrossReviewDialog({ view: "details", threadRef, loopId: previous.id })
                  }
                >
                  <T>View</T>
                </Button>
              </div>
            )}
            {audit ? (
              <label className="block space-y-1.5 text-sm">
                <span className="font-medium">
                  <T>Focus</T>
                </span>
                <Textarea
                  size="sm"
                  maxLength={2_000}
                  value={focus}
                  disabled={starting}
                  placeholder={gt`Optional. For example: security of the sign-in flow, and how the sync engine handles conflicts.`}
                  onChange={(event) => setFocus(event.target.value)}
                />
              </label>
            ) : null}
            <section className="space-y-2" aria-labelledby="cross-review-reviewers">
              <h3 id="cross-review-reviewers" className="font-medium text-sm">
                <T>Reviewers</T>
              </h3>
              {picked === null ? (
                <div className="flex items-start justify-between gap-3 rounded-lg border px-3 py-2 text-sm">
                  {automatic.length === 0 ? (
                    <span className="min-w-0 text-muted-foreground">
                      <T>No other provider is ready to review.</T>
                    </span>
                  ) : (
                    <ul className="min-w-0 space-y-1">
                      {automatic.map((reviewer) => (
                        <li key={reviewer.instanceId} className="truncate">
                          {crossReviewerLabel(providers, reviewer, m)}
                        </li>
                      ))}
                    </ul>
                  )}
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={starting}
                    onClick={() => setPicked(automatic)}
                  >
                    <T>Choose</T>
                  </Button>
                </div>
              ) : reviewers.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  {instanceEntries.length === 0
                    ? gt`No provider is ready to review. Turn one on in Settings.`
                    : gt`Add a reviewer, or let this thread's model review its own work below.`}
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {reviewers.map((reviewer, index) => (
                    <li
                      key={`${reviewer.instanceId}:${reviewer.model}`}
                      className="flex items-center justify-between gap-1.5"
                    >
                      <CrossReviewerPicker
                        environmentId={threadRef.environmentId}
                        selection={reviewer}
                        instanceEntries={instanceEntries}
                        providers={providers}
                        settings={settings}
                        disabled={starting}
                        onChange={(next) => {
                          if (taken(next, index)) return;
                          setPicked(
                            reviewers.map((current, at) => (at === index ? next : current)),
                          );
                        }}
                      />
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Remove reviewer`}
                        disabled={starting}
                        onClick={() => setPicked(reviewers.filter((_, at) => at !== index))}
                      >
                        <XIcon />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap gap-1">
                {addable ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={starting}
                    onClick={() => {
                      const next = nextReviewer();
                      if (next !== null) setPicked([...reviewers, next]);
                    }}
                  >
                    <PlusIcon />
                    <T>Add reviewer</T>
                  </Button>
                ) : null}
                {picked !== null ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={starting}
                    onClick={() => setPicked(null)}
                  >
                    <T>Pick automatically</T>
                  </Button>
                ) : null}
              </div>
            </section>

            <div className="space-y-2">
              <label className="flex cursor-pointer items-start justify-between gap-4 text-sm">
                <span className="min-w-0 space-y-0.5">
                  <span className="block font-medium">{includeImplementerLabel}</span>
                  <span className="block text-muted-foreground text-xs">
                    {audit
                      ? gt`In a thread of its own, so it reads the project with fresh eyes.`
                      : gt`In a thread of its own, so it reads the change without its earlier reasoning.`}
                  </span>
                </span>
                <Switch
                  aria-label={includeImplementerLabel}
                  checked={includeImplementer}
                  disabled={starting}
                  onCheckedChange={setIncludeImplementer}
                />
              </label>
              {includeImplementer && ownReviewer !== null && ownEntries.length > 0 ? (
                <CrossReviewerPicker
                  environmentId={threadRef.environmentId}
                  selection={ownReviewer}
                  instanceEntries={ownEntries}
                  providers={providers}
                  settings={settings}
                  disabled={starting}
                  onChange={setOwnPicked}
                />
              ) : null}
            </div>

            <div className="flex items-center justify-between gap-4 text-sm">
              <span className="font-medium" id="cross-review-rounds">
                <T>Rounds</T>
              </span>
              <Select
                value={String(maxRounds)}
                onValueChange={(value) => {
                  const choice = ROUND_CHOICES.find((candidate) => String(candidate) === value);
                  if (choice !== undefined) setMaxRounds(choice);
                }}
              >
                <SelectTrigger size="sm" className="w-auto" aria-labelledby="cross-review-rounds">
                  <SelectValue>{roundsLabel(maxRounds, gt)}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {ROUND_CHOICES.map((choice) => (
                    <SelectItem key={choice} value={String(choice)}>
                      {roundsLabel(choice, gt)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <label className="flex cursor-pointer items-start justify-between gap-4 text-sm">
              <span className="min-w-0 space-y-0.5">
                <span className="block font-medium">
                  <T>Ask before each step</T>
                </span>
                <span className="block text-muted-foreground text-xs">
                  <T>Choose which findings reach the agent, and whether to review again.</T>
                </span>
              </span>
              <Switch
                aria-label={gt`Ask before each step`}
                checked={askEachStep}
                disabled={starting}
                onCheckedChange={setAskEachStep}
              />
            </label>
            {canSaveDefaults ? (
              <p className="text-muted-foreground text-xs">
                {audit
                  ? gt`K2 Code remembers these choices for next time and for /audit.`
                  : gt`K2 Code remembers these choices for next time and for /cross-review.`}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={closeCrossReviewDialog}>
            <T>Cancel</T>
          </Button>
          <Button disabled={!canStart} onClick={start}>
            {starting ? <Spinner /> : null}
            {audit ? gt`Start audit` : gt`Start review`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const SEVERITY_VARIANTS = {
  blocker: "error",
  major: "warning",
  minor: "info",
  nit: "outline",
} as const satisfies Record<CrossReviewSeverity, string>;

const SEVERITY_LABELS: Record<CrossReviewSeverity, string | Msg> = {
  blocker: msg({ context: "finding severity" })`Blocker`,
  major: msg({ context: "finding severity" })`Major`,
  minor: msg({ context: "finding severity" })`Minor`,
  nit: msg({ context: "finding severity" })`Nit`,
};

const DECISION_VARIANTS = {
  accepted: "success",
  rejected: "outline",
  deferred: "info",
} as const satisfies Record<CrossReviewDecisionKind, string>;

const DECISION_LABELS: Record<CrossReviewDecisionKind, string | Msg> = {
  accepted: msg({ context: "finding decision" })`Accepted`,
  rejected: msg({ context: "finding decision" })`Rejected`,
  deferred: msg({ context: "finding decision" })`Deferred`,
};

function CrossReviewDetailsDialog({
  threadRef,
  loopId,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly loopId: CrossReviewLoopId;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const shell = useThreadShell(threadRef);
  const loops = useCrossReviewLoops(threadRef);
  const loop = loops?.find((candidate) => candidate.id === loopId) ?? null;
  const canOperate = useAtomValue(
    serverEnvironment.respondToCrossReview.permissionAtom(threadRef.environmentId),
  );
  const respond = useAtomCommand(serverEnvironment.respondToCrossReview, {
    reportFailure: false,
  });
  const stop = useAtomCommand(serverEnvironment.stopCrossReview, { reportFailure: false });
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard();

  const latest = loop?.rounds.at(-1);
  const choosing = canOperate && loop?.phase === "awaiting_send";
  const findingsInRound = latest?.reviews.flatMap((review) => review.findings) ?? [];
  const sending = findingsInRound.filter((finding) => !excluded.has(finding.id)).length;

  const answer = (action: "send" | "next_round" | "finish") => {
    if (loop === null || latest === undefined) return;
    setBusy(true);
    void respond({
      environmentId: threadRef.environmentId,
      input: {
        loopId: loop.id,
        round: latest.number,
        action,
        ...(action === "send"
          ? {
              excludedFindingIds: [...excluded],
              ...(note.trim() === "" ? {} : { note: note.trim() }),
            }
          : {}),
      },
    }).then((result) => {
      setBusy(false);
      failureToast(gt`Could not update the cross-review`)(result);
      if (result._tag === "Success" && action !== "next_round") closeCrossReviewDialog();
    });
  };

  const status = loop === null ? null : crossReviewStatus(loop, locale, m);

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{status === null ? gt`Cross-review` : status.title}</DialogTitle>
          <DialogDescription>
            {status === null
              ? loops === null
                ? gt`Loading…`
                : gt`This cross-review is no longer available.`
              : status.detail}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-6">
            {loop === null ? (
              loops === null ? (
                <Spinner />
              ) : null
            ) : (
              loop.rounds.map((round) => (
                <RoundSection
                  key={round.number}
                  loop={loop}
                  round={round}
                  threadRef={threadRef}
                  choosing={choosing && round.number === latest?.number}
                  excluded={excluded}
                  onToggle={(findingId, include) =>
                    setExcluded((current) => {
                      const next = new Set(current);
                      if (include) next.delete(findingId);
                      else next.add(findingId);
                      return next;
                    })
                  }
                />
              ))
            )}
            {choosing && loop !== null ? (
              <label className="block space-y-1.5 text-sm">
                <span className="font-medium">
                  {gt`Note for ${{ agent: loop.implementer.label }}`}
                </span>
                <Textarea
                  size="sm"
                  maxLength={4_000}
                  value={note}
                  disabled={busy}
                  placeholder={gt`Optional. For example: skip the style findings, the tests come in a later change.`}
                  onChange={(event) => setNote(event.target.value)}
                />
              </label>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          {loop !== null ? (
            <Button
              variant="ghost"
              className="sm:me-auto"
              onClick={() =>
                copyToClipboard(crossReviewLoopMarkdown(loop, shell?.title), undefined)
              }
            >
              <CopyIcon />
              {isCopied ? gt`Copied` : gt`Copy as Markdown`}
            </Button>
          ) : null}
          {loop === null || !canOperate ? null : loop.phase === "awaiting_send" ? (
            <>
              <Button variant="outline" disabled={busy} onClick={() => answer("finish")}>
                <T>Finish</T>
              </Button>
              <Button disabled={busy || sending === 0} onClick={() => answer("send")}>
                {sending === findingsInRound.length
                  ? gt`Send all to ${{ agent: loop.implementer.label }}`
                  : gt`Send ${{ count: sending }} of ${{ total: findingsInRound.length }} to ${{ agent: loop.implementer.label }}`}
              </Button>
            </>
          ) : loop.phase === "awaiting_next_round" ? (
            <>
              <Button variant="outline" disabled={busy} onClick={() => answer("finish")}>
                <T>Finish</T>
              </Button>
              <Button disabled={busy} onClick={() => answer("next_round")}>
                <T>Review again</T>
              </Button>
            </>
          ) : isCrossReviewLoopActive(loop) ? (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void stop({
                  environmentId: threadRef.environmentId,
                  input: { loopId: loop.id },
                }).then((result) => {
                  setBusy(false);
                  failureToast(gt`Could not stop the cross-review`)(result);
                });
              }}
            >
              <T>Stop</T>
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function RoundSection(props: {
  readonly loop: CrossReviewLoop;
  readonly round: CrossReviewRound;
  readonly threadRef: ScopedThreadRef;
  readonly choosing: boolean;
  readonly excluded: ReadonlySet<string>;
  readonly onToggle: (findingId: string, include: boolean) => void;
}) {
  const { loop, round } = props;
  const gt = useGT();
  return (
    <section className="space-y-3" aria-label={gt`Round ${{ round: round.number }}`}>
      <h3 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
        {gt`Round ${{ round: round.number }}`}
      </h3>
      {round.reviews.map((review) => (
        <ReviewBlock key={review.reviewerKey} {...props} review={review} />
      ))}
      {round.apply?.note === undefined ? null : (
        <p className="text-muted-foreground text-sm">
          <span className="font-medium text-foreground">
            <T>Your note:</T>{" "}
          </span>
          {round.apply.note}
        </p>
      )}
      {round.apply?.summary !== undefined && round.apply.summary.trim() !== "" ? (
        <p className="text-sm">
          <span className="font-medium">{loop.implementer.label}: </span>
          <CodeSpans text={round.apply.summary.trim()} />
        </p>
      ) : null}
      {round.apply?.failure !== undefined ? (
        <p className="text-destructive text-sm" role="alert">
          {round.apply.failure}
        </p>
      ) : null}
    </section>
  );
}

function reviewState(review: CrossReviewReview, gt: ReturnType<typeof useGT>) {
  switch (review.status) {
    case "starting":
    case "running":
      return { label: gt`Reviewing`, variant: "outline" } as const;
    case "failed":
      return { label: gt`Failed`, variant: "error" } as const;
    case "stopped":
      return { label: gt`Stopped`, variant: "outline" } as const;
    case "completed":
      return review.verdict === "approve"
        ? ({ label: gt`Approved`, variant: "success" } as const)
        : ({ label: gt`Changes requested`, variant: "warning" } as const);
  }
}

function ReviewBlock(props: {
  readonly loop: CrossReviewLoop;
  readonly round: CrossReviewRound;
  readonly review: CrossReviewReview;
  readonly threadRef: ScopedThreadRef;
  readonly choosing: boolean;
  readonly excluded: ReadonlySet<string>;
  readonly onToggle: (findingId: string, include: boolean) => void;
}) {
  const { review, round } = props;
  const gt = useGT();
  const m = useMessages();
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(props.threadRef.environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const state = reviewState(review, gt);
  const findings = sortCrossReviewFindings(review.findings.map((finding) => ({ finding })));
  return (
    <div className="space-y-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="font-medium">{review.label}</span>
        <span className="text-muted-foreground text-xs">
          {crossReviewerModelLabel(providers, review.modelSelection, m)}
        </span>
        <Badge size="sm" variant={state.variant}>
          {state.label}
        </Badge>
        {review.threadId === null ? null : (
          <Link
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams({
              environmentId: props.threadRef.environmentId,
              threadId: review.threadId,
            })}
            onClick={closeCrossReviewDialog}
            className="ms-auto text-muted-foreground text-xs hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            <T>Open review thread</T>
          </Link>
        )}
      </div>
      {review.changedWorkspace === true ? (
        <p className="flex items-center gap-1.5 text-warning-foreground text-xs">
          <TriangleAlertIcon className="size-3.5 shrink-0" aria-hidden />
          <T>Files in the workspace changed while this reviewer worked.</T>
        </p>
      ) : null}
      {review.failure !== undefined ? (
        <p className="text-destructive text-sm">{review.failure}</p>
      ) : review.summary !== undefined && review.summary.trim() !== "" ? (
        <p className="text-muted-foreground text-sm">
          <CodeSpans text={review.summary.trim()} />
        </p>
      ) : null}
      {findings.length === 0 ? null : (
        <ul className="divide-y rounded-md border">
          {findings.map(({ finding }) => (
            <FindingRow
              key={finding.id}
              finding={finding}
              decision={crossReviewDecision(round, finding.id)}
              held={round.apply?.excludedFindingIds.includes(finding.id) === true}
              choosing={props.choosing}
              included={!props.excluded.has(finding.id)}
              onToggle={(include) => props.onToggle(finding.id, include)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function FindingRow(props: {
  readonly finding: CrossReviewFinding;
  readonly decision: ReturnType<typeof crossReviewDecision>;
  readonly held: boolean;
  readonly choosing: boolean;
  readonly included: boolean;
  readonly onToggle: (include: boolean) => void;
}) {
  const { finding, decision } = props;
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const location =
    finding.file === undefined
      ? null
      : finding.line === undefined
        ? finding.file
        : `${finding.file}:${finding.line}`;
  return (
    <li className="space-y-1.5 px-3 py-2 text-sm">
      <div className="flex items-start gap-2.5">
        {props.choosing ? (
          <span className="flex h-5 items-center">
            <Checkbox
              aria-label={gt`Send ${{ finding: finding.id }} to the agent`}
              checked={props.included}
              onCheckedChange={(checked) => props.onToggle(checked)}
            />
          </span>
        ) : null}
        <button
          type="button"
          className="min-w-0 flex-1 cursor-pointer space-y-0.5 text-start focus-visible:outline-2 focus-visible:outline-ring"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="flex flex-wrap items-center gap-1.5">
            <Badge size="sm" variant={SEVERITY_VARIANTS[finding.severity]}>
              {m(SEVERITY_LABELS[finding.severity])}
            </Badge>
            <span className="font-mono text-muted-foreground text-xs">{finding.id}</span>
            <span className="font-medium">
              <CodeSpans text={finding.title} />
            </span>
          </span>
          {location === null ? null : (
            <span className="block truncate font-mono text-muted-foreground text-xs">
              {location}
            </span>
          )}
        </button>
        {decision !== undefined ? (
          <Badge size="sm" variant={DECISION_VARIANTS[decision.decision]}>
            {m(DECISION_LABELS[decision.decision])}
          </Badge>
        ) : props.held ? (
          <Badge size="sm" variant="outline">
            {gt({ context: "finding decision" })`Not sent`}
          </Badge>
        ) : null}
      </div>
      {open ? (
        <div className="space-y-1.5 whitespace-pre-wrap wrap-anywhere text-muted-foreground">
          <p>
            <CodeSpans text={finding.detail} />
          </p>
          {finding.suggestion === undefined ? null : (
            <p>
              <span className="font-medium text-foreground">
                <T>Suggestion:</T>{" "}
              </span>
              <CodeSpans text={finding.suggestion} />
            </p>
          )}
        </div>
      ) : null}
      {decision === undefined || decision.reason.trim() === "" ? null : (
        <p className="text-muted-foreground text-xs">
          <CodeSpans text={decision.reason} />
        </p>
      )}
    </li>
  );
}

/** Reviewers write Markdown; its `code` spans are the one piece worth rendering in these short lines. */
function CodeSpans(props: { readonly text: string }) {
  const parts = props.text.split("`");
  if (parts.length < 3 || parts.length % 2 === 0) return props.text;
  const starts = parts.map((_, index) =>
    parts.slice(0, index).reduce((sum, part) => sum + part.length + 1, 0),
  );
  return parts.map((part, index) =>
    index % 2 === 0 ? (
      part
    ) : (
      <code
        key={starts[index]}
        className="rounded-sm bg-foreground/10 px-1 font-mono text-xs text-foreground"
      >
        {part}
      </code>
    ),
  );
}
