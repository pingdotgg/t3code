import { getForcePushBranches } from "@t3tools/client-runtime/state/vcs";
import { InfoIcon } from "lucide-react";
import { useNowSecond } from "../hooks/useNowSecond";
import {
  formatGitActionElapsed,
  type GitQuickAction,
  type GitActionProgressPresentation,
} from "./GitActionsControl.logic";
import { useSourceControlActionRunning } from "../state/sourceControlActions";
import { Checkbox } from "./ui/checkbox";
import { ScrollArea } from "./ui/scroll-area";
import { StartTruncatedPath } from "./StartTruncatedPath";
const RUNNING_SOURCE_CONTROL_ACTIONS = [
  "init",
  "pull",
  "publishRepository",
  "runStackedAction",
  "preparePullRequestThread",
  "splitCommits",
] as const;
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { sourceControlInstallHintText } from "@t3tools/client-runtime/contract-labels";
import { mSource, msg, T, useGT, useMessages, Var, select } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import { changeRequestTermKind } from "./pullRequest/changeRequestTerm";
import { useDiffTotalFormat } from "./chat/DiffStatLabel";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { GitActionRow } from "./GitActionRow";
import { GitActionContextDialog } from "./GitActionContextDialog";
import { GitWorkflowProgressView } from "./GitWorkflowProgressView";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  CommandId,
  GitManagerError,
  SourceControlProviderKind,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  GitStackedAction,
  SourceControlCloneProtocol,
  SourceControlProviderDiscoveryItem,
  SourceControlPublishRepositoryResult,
  SourceControlRepositoryVisibility,
  VcsStatusResult,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { memo, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { useDeadlinePassed } from "../hooks/useDeadline";
import { flushSync } from "react-dom";
import {
  CheckIcon,
  ChevronDownIcon,
  CloudDownloadIcon,
  CloudUploadIcon,
  FileDiffIcon,
  GitBranchPlusIcon,
  GitCommitIcon,
  LockIcon,
  GlobeIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { Radio, RadioGroup } from "~/components/ui/radio-group";
import { Spinner } from "~/components/ui/spinner";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import {
  buildMenuItems,
  canRewriteCommitMessages,
  isDuplicatePendingThreadBranchSync,
  type PendingThreadBranchSync,
  GIT_ACTION_SUCCESS_VISIBLE_MS,
  hasUsableGitMenuContent,
  type GitActionIconName,
  type GitActionMenuItem,
  type DefaultBranchConfirmableAction,
  requiresDefaultBranchConfirmation,
  resolveChangesTotals,
  requiresForcePushConfirmation,
  resolveDefaultBranchActionDialogCopy,
  resolveFeatureBranchUnavailableReason,
  resolveGitActionProgressPresentation,
  resolveGitActionResultToastTiming,
  resolveLiveThreadBranchUpdate,
  getMenuActionDisabledReason,
  resolveThreadBranchMetadataPatch,
  resolveQuickAction,
  resolveRegeneratePullRequestCandidates,
  type RegeneratePullRequestCandidate,
  resolveThreadBranchUpdate,
} from "./GitActionsControl.logic";
import { toBranchActionErrorMessage } from "./BranchToolbar.logic";
import { WizardPopup, WizardHeader, WizardSteps, WizardPanel, WizardFooter } from "./ui/wizard";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Textarea } from "~/components/ui/textarea";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useOpenInPreferredEditor } from "~/editorPreferences";
import {
  useGitStackedAction,
  useSourceControlPublishRepositoryAction,
  useVcsInitAction,
  useVcsPullAction,
} from "../state/sourceControlActions";
import { useQuietThreadProjection, useQuietThreadShell } from "~/state/entities";
import { useProjectClone } from "~/state/projectClones";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useEnvironmentQuery } from "~/state/query";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { reviewEnvironment } from "~/state/review";
import {
  branchChangesStatusRevision,
  revisionedQuery,
} from "@t3tools/client-runtime/state/revisionedQuery";
import {
  selectThreadBranchBaseRef,
  useDiffPanelSessionStore,
  useDiffPanelStore,
} from "~/diffPanelStore";
import { useClientSettings } from "~/hooks/useSettings";
import { serverEnvironment } from "~/state/server";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { threadEnvironment } from "~/state/threads";
import { gitEnvironment } from "~/state/git";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsActionManager, vcsEnvironment, vcsStatusRevalidation } from "~/state/vcs";
import { randomUUID } from "~/lib/utils";
import { joinDiffFilePath } from "~/diffFileActions";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./chat/threadDetailsPanelStyles";
import { getSourceControlPresentation, sourceControlIcon } from "~/sourceControlPresentation";
import {
  isSourceControlProviderOffered,
  type OfferedSourceControlProviders,
} from "@t3tools/client-runtime/operations/projects";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { ChangeBreakdownGrid } from "./pullRequest/ChangeBreakdownGrid";
import { useOpenLink } from "~/browser/useOpenLink";
import { CommitFileSelection } from "./CommitFileSelection";
import { RewriteCommitsDialog } from "./RewriteCommitsDialog";
import { CommitWorkflowForm } from "./CommitWorkflowForm";
import { RegeneratePullRequestsDialog } from "./RegeneratePullRequestsDialog";

/** The folder a Git actions control acts on: a thread's own folder or a tracked repository. */
export interface GitActionsTarget {
  /** Tells the folder from the others shown beside it. */
  readonly key: string;
  readonly cwd: string;
  readonly name: string;
}

/** Whoever records the folder's branch as its own: the thread whose folder this is. */
export interface GitActionsBranchFollower {
  /** Read when a new branch is about to be made, so a lost permission stops it. */
  readonly canFollow: () => boolean;
  readonly follow: (branch: string) => void;
}

const isGitManagerError = Schema.is(GitManagerError);

interface GitActionsViewProps {
  compact?: boolean;
  showActions?: boolean;
  showChanges?: boolean;
  onOpenChanges?: () => void;
  workspaceMutationId?: string | null;
}

interface GitActionsControlProps extends GitActionsViewProps {
  target: GitActionsTarget | null;
  /** Picks the environment and where toasts and links open. */
  threadRef: ScopedThreadRef | null;
  /** The work the actions belong to: its settings apply, and a created pull request links to it. */
  owner?: { readonly threadId?: ThreadId; readonly projectId: ProjectId } | undefined;
  /** Absent when no thread's branch follows this folder; a new branch then needs no thread. */
  branchFollower?: GitActionsBranchFollower;
  /** Hides the action and changes rows until there is something to commit, push, or review. */
  quietUntilWork?: boolean;
  /** The ref the Changes row compares against, when the viewer picked one. */
  changesBaseRef?: string | null;
}

interface ThreadGitActionsControlProps extends GitActionsViewProps {
  gitCwd: string | null;
  name: string;
  activeThreadRef: ScopedThreadRef | null;
  draftId?: DraftId;
}

interface PendingDefaultBranchAction {
  action: DefaultBranchConfirmableAction;
  branchName: string;
  includesCommit: boolean;
  commitMessage?: string;
  instructions?: string;
  onConfirmed?: () => void;
  filePaths?: string[];
}

interface RunGitActionWithToastInput {
  splitCommits?: boolean;
  action: GitStackedAction;
  forceWithLease?: boolean;
  commitMessage?: string;
  instructions?: string;
  onConfirmed?: () => void;
  skipDefaultBranchPrompt?: boolean;
  expectedBranch?: string;
  statusOverride?: VcsStatusResult | null;
  featureBranch?: boolean;
  filePaths?: string[];
}

interface InlineGitActionSuccess {
  readonly title: string;
  readonly description: string | null;
  readonly expiresAtMs: number;
  readonly scopeKey?: string;
}

const inlineSuccessExpiresAt = () => Date.now() + GIT_ACTION_SUCCESS_VISIBLE_MS;

type RefreshVcsStatus = (target: {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly input: { readonly cwd: string; readonly omitResult?: boolean };
}) => Promise<unknown>;

function requestVcsStatusRefresh(
  refresh: RefreshVcsStatus,
  environmentId: ScopedThreadRef["environmentId"] | null,
  cwd: string | null,
): void {
  if (environmentId === null || cwd === null) {
    return;
  }
  void refresh({ environmentId, input: { cwd, omitResult: true } });
}

const PUBLISH_PROVIDER_OPTIONS = sourceControlClients.definitions.map((definition) => ({
  value: definition.kind,
  label: definition.pickerLabel,
  description: definition.publishDescription,
  pathPlaceholder: definition.repositoryPathHint,
  definition,
  Icon: sourceControlIcon(definition),
}));

function publishProviderOption(provider: SourceControlProviderKind) {
  return (
    PUBLISH_PROVIDER_OPTIONS.find((option) => option.value === provider) ??
    PUBLISH_PROVIDER_OPTIONS[0]!
  );
}

function getPublishProviderReadiness(
  input: {
    provider: SourceControlProviderKind;
    sourceControlProviders: ReadonlyArray<SourceControlProviderDiscoveryItem>;
  },
  resolve: MessageResolver = mSource,
): { readonly ready: boolean; readonly hint: string | null } {
  const discovered = input.sourceControlProviders.find(
    (provider) => provider.kind === input.provider,
  );
  if (!discovered) {
    return {
      ready: false,
      hint: resolve(
        msg("Provider status unavailable. Open Settings -> Source control & issues and rescan."),
      ),
    };
  }
  if (discovered.status !== "available") {
    return { ready: false, hint: sourceControlInstallHintText(discovered.installHint, resolve) };
  }
  if (discovered.auth.status === "unauthenticated") {
    return {
      ready: false,
      hint:
        Option.getOrNull(discovered.auth.detail) ??
        resolve(
          msg`${{ provider: discovered.label }} is not authenticated. Open Settings -> Source control & issues for setup guidance.`,
        ),
    };
  }
  return { ready: true, hint: null };
}

const COMMIT_DIALOG_TITLE = msg("Commit changes");
const COMMIT_DIALOG_DESCRIPTION = msg(
  "Choose files and create a single commit or a sequence of logical commits. Nothing is pushed.",
);

function GitActionItemIcon({
  icon,
  SourceControlIcon,
}: {
  icon: GitActionIconName;
  SourceControlIcon: ReturnType<typeof getSourceControlPresentation>["Icon"];
}) {
  if (icon === "branch") return <GitBranchPlusIcon />;
  if (icon === "commit") return <GitCommitIcon />;
  if (icon === "push") return <CloudUploadIcon />;
  return <SourceControlIcon />;
}

function GitQuickActionIcon({
  quickAction,
  SourceControlIcon,
  className = "size-3.5",
}: {
  quickAction: GitQuickAction;
  className?: string;
  SourceControlIcon: ReturnType<typeof getSourceControlPresentation>["Icon"];
}) {
  const messages = useMessages();
  if (quickAction.kind === "create_branch") return <GitBranchPlusIcon className={className} />;
  if (quickAction.kind === "open_publish") return <CloudUploadIcon className={className} />;
  if (quickAction.kind === "run_pull") return <CloudDownloadIcon className={className} />;
  if (quickAction.kind === "open_push_dialog") return <CloudUploadIcon className={className} />;
  if (quickAction.kind === "run_action") {
    if (quickAction.action === "commit") return <GitCommitIcon className={className} />;
    if (quickAction.action === "push" || quickAction.action === "commit_push") {
      return <CloudUploadIcon className={className} />;
    }
    return <SourceControlIcon className={className} />;
  }
  // show_hint carries no action, so match the label resolveQuickAction gave it.
  if (quickAction.label === messages(msg({ context: "verb, git action" })`Commit`)) {
    return <GitCommitIcon className={className} />;
  }
  if (quickAction.label === messages(msg({ context: "verb, git action" })`Push`)) {
    return <CloudUploadIcon className={className} />;
  }
  return <InfoIcon className={className} />;
}

function GitActionElapsedTime({ startedAtMs }: { startedAtMs: number }) {
  const messages = useMessages();
  const nowMs = useNowSecond();

  return (
    <p
      aria-live="off"
      className="col-start-3 row-start-1 text-2xs font-normal tabular-nums text-muted-foreground"
    >
      {formatGitActionElapsed(startedAtMs, nowMs, messages)}
    </p>
  );
}

function GitActionProgressButtonContent({
  progress,
  id,
  showElapsed,
}: {
  progress: GitActionProgressPresentation;
  id: string;
  showElapsed: boolean;
}) {
  const hasOutput = progress.output !== null;

  return (
    <div
      id={id}
      aria-atomic="false"
      aria-live="polite"
      className={cn(
        "grid min-w-0 flex-1 items-center",
        "grid-cols-[auto_minmax(0,1fr)_auto] grid-rows-[1.125rem] gap-x-2.5",
      )}
      role="status"
    >
      <Spinner aria-hidden="true" size="md" tone="muted" className="row-start-1" />
      <p className={cn("row-start-1 min-w-0 truncate text-left", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
        {progress.status}
      </p>
      {showElapsed && progress.startedAtMs !== null ? (
        <GitActionElapsedTime startedAtMs={progress.startedAtMs} />
      ) : null}
      <div
        className={cn(
          "col-start-2 grid min-w-0 transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
          hasOutput ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
        )}
      >
        <div className="min-h-0 overflow-hidden">
          <SharedTooltipTrigger
            render={
              <p className="truncate pt-0.5 text-left text-2xs font-normal text-muted-foreground" />
            }
            label={progress.output}
            side="bottom"
            className="max-w-96 break-words"
          >
            {progress.output}
          </SharedTooltipTrigger>
        </div>
      </div>
    </div>
  );
}

function GitActionSuccessButtonContent({ success }: { success: InlineGitActionSuccess }) {
  const hasDescription = success.description !== null;

  return (
    <div
      aria-live="polite"
      className="grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] grid-rows-[1.125rem] items-center gap-x-3"
      role="status"
    >
      <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
      <p className={cn("min-w-0 truncate text-left", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
        {success.title}
      </p>
      <div
        className={cn(
          "col-start-2 grid min-w-0 transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
          hasDescription ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
        )}
      >
        <div className="min-h-0 overflow-hidden">
          <SharedTooltipTrigger
            render={
              <p className="truncate pt-0.5 text-left text-2xs font-normal text-muted-foreground" />
            }
            label={success.description}
            side="bottom"
            className="max-w-96 break-words"
          >
            {success.description}
          </SharedTooltipTrigger>
        </div>
      </div>
    </div>
  );
}

interface PublishRepositoryDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: ScopedThreadRef["environmentId"] | null;
  readonly threadRef: ScopedThreadRef | null;
  readonly gitCwd: string;
  readonly offeredProviders: OfferedSourceControlProviders | undefined;
}

function PublishRepositoryDialog(props: PublishRepositoryDialogProps) {
  const gt = useGT();
  const messages = useMessages();
  const openLink = useOpenLink(props.threadRef);
  const navigate = useNavigate();
  const sourceControlDiscovery = useEnvironmentQuery(
    props.environmentId === null
      ? null
      : sourceControlEnvironment.discovery({
          environmentId: props.environmentId,
          input: {},
        }),
  );
  const [selectedPublishProvider, setSelectedPublishProvider] =
    useState<SourceControlProviderKind | null>(null);
  const [publishRepositoryOverride, setPublishRepositoryOverride] = useState<string | null>(null);
  const [publishVisibility, setPublishVisibility] =
    useState<SourceControlRepositoryVisibility>("private");
  const [publishRemoteName, setPublishRemoteName] = useState("origin");
  const [publishProtocol, setPublishProtocol] = useState<SourceControlCloneProtocol>("ssh");
  const [publishWizardStep, setPublishWizardStep] = useState(0);
  const repositoryInputRef = useRef<HTMLInputElement>(null);
  const openingRef = useRef(0);
  const [publishAdvancedOpen, setPublishAdvancedOpen] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [publishResult, setPublishResult] = useState<SourceControlPublishRepositoryResult | null>(
    null,
  );
  const sourceControlScope = {
    environmentId: props.environmentId,
    cwd: props.gitCwd,
  };
  const publishRepositoryAction = useSourceControlPublishRepositoryAction(sourceControlScope);
  const publishAccountByProvider = new Map<string, string | null>();
  for (const provider of sourceControlDiscovery.data?.sourceControlProviders ?? []) {
    publishAccountByProvider.set(provider.kind, Option.getOrNull(provider.auth.account));
  }
  const publishSourceControlProviders = sourceControlDiscovery.data?.sourceControlProviders ?? [];
  const publishReadinessByProvider = new Map(
    PUBLISH_PROVIDER_OPTIONS.map((option) => [
      option.value,
      getPublishProviderReadiness(
        {
          provider: option.value,
          sourceControlProviders: publishSourceControlProviders,
        },
        messages,
      ),
    ]),
  );
  const publishProviderReadiness = (provider: SourceControlProviderKind) =>
    publishReadinessByProvider.get(provider) ?? { ready: false, hint: null };
  const offeredPublishProviderOptions = PUBLISH_PROVIDER_OPTIONS.filter((option) =>
    isSourceControlProviderOffered(props.offeredProviders, option.value),
  );
  const hasReadyPublishProvider = offeredPublishProviderOptions.some(
    (option) => publishProviderReadiness(option.value).ready,
  );
  const sortedPublishProviderOptions = offeredPublishProviderOptions.toSorted((left, right) => {
    const leftReady = publishProviderReadiness(left.value).ready;
    const rightReady = publishProviderReadiness(right.value).ready;
    if (leftReady !== rightReady) {
      return leftReady ? -1 : 1;
    }
    return left.label.localeCompare(right.label);
  });
  const firstReadyPublishProvider = sortedPublishProviderOptions.find(
    (option) => publishProviderReadiness(option.value).ready,
  )?.value;
  // The dialog stays mounted, so a host turned off after it was picked must not stay selected.
  const offeredSelection =
    selectedPublishProvider !== null &&
    isSourceControlProviderOffered(props.offeredProviders, selectedPublishProvider)
      ? selectedPublishProvider
      : null;
  const publishProvider =
    offeredSelection !== null && publishProviderReadiness(offeredSelection).ready
      ? offeredSelection
      : (firstReadyPublishProvider ?? offeredSelection ?? sourceControlClients.get(undefined).kind);
  const selectedPublishProviderReadiness = publishProviderReadiness(publishProvider);
  const publishAccount = publishAccountByProvider.get(publishProvider) ?? null;
  const publishRepositoryPrefill = publishAccount ? `${publishAccount}/` : "";
  const publishRepository = publishRepositoryOverride ?? publishRepositoryPrefill;
  const currentPublishProvider = publishProviderOption(publishProvider);
  const definitionPublishHost = currentPublishProvider.definition.publishHost(
    Option.getOrNull(
      publishSourceControlProviders.find((provider) => provider.kind === publishProvider)?.auth
        .host ?? Option.none(),
    ),
  );
  // A definition without a fixed host leaves it to the checkout, as creation does.
  const checkoutPublishHost = useEnvironmentQuery(
    props.open && props.environmentId !== null && definitionPublishHost === null
      ? sourceControlEnvironment.publishHost({
          environmentId: props.environmentId,
          input: { cwd: props.gitCwd, provider: publishProvider },
        })
      : null,
  );
  const publishHost = definitionPublishHost ?? checkoutPublishHost.data?.host ?? null;
  const publishPathPlaceholder = currentPublishProvider.pathPlaceholder;
  const publishProviderLabel = currentPublishProvider.label;
  const publishedProvider = publishResult
    ? publishProviderOption(publishResult.repository.provider)
    : null;
  const publishWizardSteps = [gt`Provider`, gt`Repository`, gt`Summary`] as const;
  const publishWizardStepSummaries = [
    publishedProvider?.label ?? publishProviderLabel,
    publishResult?.repository.nameWithOwner ?? null,
    null,
  ] as const;

  const publishRepositoryParts = publishRepository.trim().split("/");
  const publishRepositoryOwner = publishRepositoryParts[0]?.trim() ?? "";
  const publishRepositoryName = publishRepositoryParts.slice(1).join("/").trim();
  const canSubmitPublishRepository =
    publishRepositoryAction.isAllowed &&
    hasReadyPublishProvider &&
    selectedPublishProviderReadiness.ready &&
    !checkoutPublishHost.isPending &&
    !publishRepositoryAction.isPending &&
    publishRepositoryOwner.length > 0 &&
    publishRepositoryName.length > 0;

  const submitPublishRepository = () => {
    if (!canSubmitPublishRepository) {
      return;
    }

    setPublishError(null);
    const opening = openingRef.current;

    void (async () => {
      const completion = publishRepositoryAction.run({
        provider: publishProvider,
        repository: publishRepository.trim(),
        visibility: publishVisibility,
        ...(definitionPublishHost === null && publishHost ? { expectedHost: publishHost } : {}),
        remoteName: publishRemoteName.trim() || "origin",
        protocol: publishProtocol,
      });
      handleOpenChange(false);
      const result = await completion;
      // A dismissed attempt must not leak its outcome into the next opening.
      if (opening !== openingRef.current) return;

      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          setPublishError(thrownErrorMessage(error, messages) ?? gt`An error occurred.`);
        }
        return;
      }

      flushSync(() => {
        setPublishResult(result.value);
        setPublishWizardStep(2);
      });
    })();
  };

  const resetState = () => {
    openingRef.current += 1;
    setPublishRemoteName("origin");
    setPublishRepositoryOverride(null);
    setPublishWizardStep(0);
    setPublishAdvancedOpen(false);
    setPublishError(null);
    setPublishResult(null);
  };

  const handleOpenChange = (open: boolean) => {
    props.onOpenChange(open);
    if (!open) {
      resetState();
    }
  };

  const openSourceControlSettings = () => {
    handleOpenChange(false);
    void navigate({ to: "/settings/source-control" });
  };

  return (
    <Dialog open={props.open} onOpenChange={handleOpenChange}>
      <WizardPopup>
        <WizardHeader
          title={gt`Publish repository`}
          description={gt`Pick where to host it, then point us at a repo to push to.`}
        >
          <WizardSteps
            steps={publishWizardSteps}
            currentStep={publishWizardStep}
            summaries={publishWizardStepSummaries}
            showSummaries
            isStepDisabled={(index) =>
              publishWizardStep === 2 ||
              index >= publishWizardSteps.length - 1 ||
              index > publishWizardStep
            }
            onStepChange={setPublishWizardStep}
          />
        </WizardHeader>

        <WizardPanel>
          <div className={cn("space-y-2", publishWizardStep !== 0 && "hidden")}>
            <span id="publish-provider-cards-label" className="text-xs font-medium text-foreground">
              <T>Provider</T>
            </span>
            <RadioGroup
              value={publishProvider}
              onValueChange={(value) => {
                setSelectedPublishProvider(value as SourceControlProviderKind);
                setPublishRepositoryOverride(null);
              }}
              aria-labelledby="publish-provider-cards-label"
              className="grid grid-cols-2"
            >
              {sortedPublishProviderOptions.map((option) => {
                const readiness = publishProviderReadiness(option.value);
                const isSelected = publishProvider === option.value && readiness.ready;
                if (!readiness.ready) {
                  return (
                    <div
                      key={option.value}
                      className="relative flex cursor-not-allowed items-center gap-3 rounded-lg border border-border bg-background px-3 py-3 text-left opacity-64 dark:border-transparent dark:bg-white/[0.035]"
                    >
                      <option.Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                        {option.label}
                      </span>
                      <SharedTooltipTrigger
                        render={
                          <Button
                            variant="warning-outline"
                            size="micro"
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              openSourceControlSettings();
                            }}
                          >
                            <T>Setup Required</T>
                          </Button>
                        }
                        label={
                          readiness.hint ??
                          gt`Open Settings -> Source control & issues to configure this provider.`
                        }
                        align="end"
                      />
                    </div>
                  );
                }

                return (
                  <RadioPrimitive.Root
                    key={option.value}
                    value={option.value}
                    className={cn(
                      "relative flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-3 text-left outline-none transition-[background-color,border-color,box-shadow]",
                      "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
                      isSelected
                        ? "border-primary bg-background shadow-sm ring-2 ring-inset ring-primary/35 dark:border-transparent dark:bg-primary/10 dark:shadow-none dark:ring-1 dark:ring-primary/30"
                        : "border-border bg-background hover:border-foreground/20 hover:bg-muted/50 dark:border-transparent dark:bg-white/[0.035] dark:hover:bg-accent",
                    )}
                  >
                    <option.Icon className="size-5 shrink-0" aria-hidden />
                    <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                      {option.label}
                    </span>
                  </RadioPrimitive.Root>
                );
              })}
            </RadioGroup>
          </div>

          <div className={cn("space-y-5", publishWizardStep !== 1 && "hidden")}>
            <div className="space-y-2">
              <label
                htmlFor="publish-repository-path"
                className="text-xs font-medium text-foreground"
              >
                <T>Repository</T>
              </label>
              <div className="flex items-stretch overflow-hidden rounded-md border border-input bg-background focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-ring">
                <span className="flex max-w-1/2 shrink-0 items-center gap-1.5 border-r border-input bg-muted/50 px-2.5 font-mono text-xs text-muted-foreground">
                  <currentPublishProvider.Icon className="size-3.5 shrink-0" />
                  {publishHost && (
                    <SharedTooltipTrigger
                      render={<span className="truncate" />}
                      label={publishHost}
                    >
                      {publishHost}/
                    </SharedTooltipTrigger>
                  )}
                </span>
                <input
                  ref={repositoryInputRef}
                  id="publish-repository-path"
                  name="publish-repository-path"
                  value={publishRepository}
                  onChange={(event) => {
                    setPublishRepositoryOverride(event.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") {
                      return;
                    }
                    if (event.nativeEvent.isComposing || event.keyCode === 229) {
                      return;
                    }
                    event.preventDefault();
                    submitPublishRepository();
                  }}
                  placeholder={publishPathPlaceholder}
                  disabled={publishRepositoryAction.isPending}
                  className="w-full bg-transparent px-3 py-2 font-mono text-sm placeholder:text-muted-foreground/60 focus:outline-none"
                />
              </div>
            </div>

            <div className="space-y-2">
              <span
                id="publish-visibility-cards-label"
                className="text-xs font-medium text-foreground"
              >
                <T>Visibility</T>
              </span>
              <RadioGroup
                value={publishVisibility}
                onValueChange={(value) =>
                  setPublishVisibility(value as SourceControlRepositoryVisibility)
                }
                aria-labelledby="publish-visibility-cards-label"
                disabled={publishRepositoryAction.isPending}
                className="grid grid-cols-2"
              >
                {[
                  {
                    value: "private" as const,
                    label: gt`Private`,
                    description: gt`Only invited people`,
                    Icon: LockIcon,
                  },
                  {
                    value: "public" as const,
                    label: gt`Public`,
                    description: gt`Anyone on the web`,
                    Icon: GlobeIcon,
                  },
                ].map((option) => {
                  const isSelected = publishVisibility === option.value;
                  return (
                    <RadioPrimitive.Root
                      key={option.value}
                      value={option.value}
                      className={cn(
                        "relative flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 text-left outline-none transition-[background-color,border-color,box-shadow]",
                        "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
                        isSelected
                          ? "border-primary bg-background shadow-sm ring-2 ring-inset ring-primary/35 dark:border-transparent dark:bg-primary/10 dark:shadow-none dark:ring-1 dark:ring-primary/30"
                          : "border-border bg-background hover:border-foreground/20 hover:bg-muted/50 dark:border-transparent dark:bg-white/[0.035] dark:hover:bg-accent",
                      )}
                    >
                      <option.Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-medium text-foreground">
                          {option.label}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {option.description}
                        </span>
                      </span>
                    </RadioPrimitive.Root>
                  );
                })}
              </RadioGroup>
            </div>

            <div>
              <button
                type="button"
                onClick={() => setPublishAdvancedOpen((prev) => !prev)}
                aria-expanded={publishAdvancedOpen}
                className="flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                <ChevronDownIcon
                  className={cn(
                    "size-3.5 transition-transform",
                    publishAdvancedOpen ? "" : "-rotate-90",
                  )}
                />
                <T context="publish dialog section of advanced options">Advanced</T>
              </button>
              {publishAdvancedOpen ? (
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1.5" htmlFor="publish-remote-name">
                    <span className="text-xs font-medium text-foreground">
                      <T context="git remote name">Remote</T>
                    </span>
                    <Input
                      id="publish-remote-name"
                      value={publishRemoteName}
                      onChange={(event) => setPublishRemoteName(event.target.value)}
                      placeholder="origin"
                      disabled={publishRepositoryAction.isPending}
                    />
                  </label>
                  <div className="space-y-1.5">
                    <span
                      id="publish-protocol-label"
                      className="text-xs font-medium text-foreground"
                    >
                      <T>Protocol</T>
                    </span>
                    <ToggleGroup
                      value={[publishProtocol]}
                      onValueChange={(next) => {
                        const protocol = next[0];
                        if (protocol === "ssh" || protocol === "https") {
                          setPublishProtocol(protocol);
                        }
                      }}
                      aria-labelledby="publish-protocol-label"
                      disabled={publishRepositoryAction.isPending}
                    >
                      <Toggle value="ssh">SSH</Toggle>
                      <Toggle value="https">HTTPS</Toggle>
                    </ToggleGroup>
                  </div>
                </div>
              ) : null}
            </div>

            {publishRepositoryAction.isPending ? (
              <div
                role="status"
                aria-live="polite"
                className="flex items-center gap-2 rounded-md border border-input bg-muted/40 px-3 py-2 text-xs text-muted-foreground dark:border-transparent dark:bg-white/[0.035]"
              >
                <Spinner size="sm" aria-hidden />
                <T>
                  Publishing repository to <Var>{publishProviderLabel}</Var>...
                </T>
              </div>
            ) : null}
            {publishError && !publishRepositoryAction.isPending ? (
              <div
                role="alert"
                className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                <p className="font-medium">
                  <T>Publish failed</T>
                </p>
                <p className="mt-0.5 text-destructive/90">{publishError}</p>
              </div>
            ) : null}
          </div>

          <div className={cn("space-y-4", publishWizardStep !== 2 && "hidden")}>
            {publishResult && publishedProvider ? (
              <>
                <div className="flex flex-col items-center gap-2 py-1 text-center">
                  <span className="grid size-8 place-items-center rounded-full bg-success/15 text-success">
                    <CheckIcon className="size-4" aria-hidden />
                  </span>
                  <h3 className="text-sm font-semibold text-foreground">
                    {publishResult.status === "pushed"
                      ? gt`Repository published`
                      : gt`Repository created`}
                  </h3>
                  <p className="max-w-xs text-pretty text-xs text-muted-foreground">
                    {publishResult.status === "pushed"
                      ? gt`${{ branch: publishResult.branch }} is now live on ${{ provider: publishedProvider.label }}.`
                      : gt`Remote "${{ remote: publishResult.remoteName }}" is set up. Make a commit and push it to share your code.`}
                  </p>
                </div>
                <div className="flex items-center gap-2 rounded-lg border border-input bg-muted/40 px-3 py-2 dark:border-transparent dark:bg-white/[0.035]">
                  <publishedProvider.Icon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                    {publishResult.repository.nameWithOwner}
                  </span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full"
                  onClick={() => {
                    void openLink(publishResult.repository.url).catch(() => undefined);
                  }}
                >
                  <T>
                    Open on <Var>{publishedProvider.label}</Var>
                  </T>
                </Button>
              </>
            ) : (
              <div className="rounded-md border border-input bg-background px-3 py-2 text-xs text-muted-foreground dark:border-transparent dark:bg-white/[0.035]">
                <T>Publish result unavailable.</T>
              </div>
            )}
          </div>
        </WizardPanel>

        <WizardFooter>
          {publishWizardStep === 2 ? (
            <Button onClick={() => handleOpenChange(false)}>
              <T context="button, closes the finished publish dialog">Done</T>
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                disabled={publishRepositoryAction.isPending}
                onClick={() => {
                  if (publishWizardStep === 0) {
                    handleOpenChange(false);
                    return;
                  }
                  setPublishWizardStep((step) => Math.max(0, step - 1));
                }}
              >
                {publishWizardStep === 0 ? <T>Cancel</T> : <T>Back</T>}
              </Button>
              {publishWizardStep < 1 ? (
                <Button
                  disabled={!hasReadyPublishProvider || !selectedPublishProviderReadiness.ready}
                  onClick={() => {
                    flushSync(() => setPublishWizardStep((step) => Math.min(1, step + 1)));
                    repositoryInputRef.current?.focus();
                  }}
                >
                  <T>Next</T>
                </Button>
              ) : (
                <Button disabled={!canSubmitPublishRepository} onClick={submitPublishRepository}>
                  {publishRepositoryAction.isPending ? (
                    <>
                      <Spinner size="sm" aria-hidden />
                      <T>Publishing...</T>
                    </>
                  ) : (
                    <T context="verb">Publish</T>
                  )}
                </Button>
              )}
            </>
          )}
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}

// Local state belongs to one checkout; a new key drops it when the target changes.
export const GitActionsControl = memo(function GitActionsControl(props: GitActionsControlProps) {
  const checkoutKey = JSON.stringify([
    props.threadRef?.environmentId ?? null,
    props.target?.key ?? null,
    props.target?.cwd ?? null,
  ]);
  return <CheckoutGitActionsControl key={checkoutKey} {...props} />;
});

function CheckoutGitActionsControl({
  target,
  threadRef: activeThreadRef,
  owner,
  branchFollower,
  quietUntilWork = false,
  changesBaseRef = null,
  compact = false,
  showActions = true,
  showChanges = true,
  onOpenChanges,
  workspaceMutationId = null,
}: GitActionsControlProps) {
  const gt = useGT();
  const formatDiffCount = new Intl.NumberFormat(useFormattingLocale()).format;
  const formatDiffTotal = useDiffTotalFormat();
  const messages = useMessages();
  const progressLabelId = useId();
  const gitCwd = target?.cwd ?? null;
  const cancelCommitWorkflow = useAtomCommand(
    gitEnvironment.cancelCommitWorkflow,
    "cancel commit splitting",
  );
  const activeEnvironmentId = activeThreadRef?.environmentId ?? null;
  const canWriteSourceControl = useEnvironmentScope(
    activeEnvironmentId,
    AuthSourceControlWriteScope,
  );
  const canOperateThread = useEnvironmentScope(activeEnvironmentId, AuthOrchestrationOperateScope);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(activeEnvironmentId));
  const openInPreferredEditor = useOpenInPreferredEditor(
    activeEnvironmentId,
    serverConfig?.availableEditors ?? [],
  );
  const threadToastData = activeThreadRef ? { threadRef: activeThreadRef } : undefined;
  const canCreateFeatureBranch = canWriteSourceControl && (branchFollower?.canFollow() ?? true);
  const createFeatureBranchOnMain = serverConfig
    ? resolveProjectSettings(serverConfig.settings, owner?.projectId ?? null).settings
        .createFeatureBranchOnMain
    : false;
  const [isCommitDialogOpen, setIsCommitDialogOpen] = useState(false);
  const [isRefreshingQuickAction, setIsRefreshingQuickAction] = useState(false);
  const [commitMode, setCommitMode] = useState("logical");
  const [dialogCommitMessage, setDialogCommitMessage] = useState("");
  const [excludedFiles, setExcludedFiles] = useState<ReadonlySet<string>>(new Set());
  const [featureCommitSelection, setFeatureCommitSelection] = useState<{
    readonly createdBranch: string | null;
  } | null>(null);
  const [isEditingFiles, setIsEditingFiles] = useState(false);
  const [isPublishDialogOpen, setIsPublishDialogOpen] = useState(false);
  const [isRewriteCommitsDialogOpen, setIsRewriteCommitsDialogOpen] = useState(false);
  const regenerateScopeKey = JSON.stringify([
    activeEnvironmentId,
    gitCwd,
    activeThreadRef?.threadId,
  ]);
  const [contextAction, setContextAction] = useState<GitActionMenuItem | null>(null);
  const [dialogInstructions, setDialogInstructions] = useState("");
  const [regenerateSelection, setRegenerateSelection] = useState<{
    readonly scopeKey: string;
    readonly candidates: ReadonlyArray<RegeneratePullRequestCandidate>;
  } | null>(null);
  if (regenerateSelection !== null && regenerateSelection.scopeKey !== regenerateScopeKey) {
    setRegenerateSelection(null);
  }
  const regenerateDescription = useAtomCommand(gitEnvironment.regeneratePullRequestDescription, {
    reportFailure: false,
  });
  const canRegenerateDescription = useAtomValue(
    gitEnvironment.regeneratePullRequestDescription.permissionAtom(activeEnvironmentId),
  );
  const projectId = owner?.projectId ?? null;
  const [inlineSuccess, setInlineSuccess] = useState<InlineGitActionSuccess | null>(null);
  const [forcePushAction, setForcePushAction] = useState<
    (RunGitActionWithToastInput & { stackConflict?: string }) | null
  >(null);
  const [pendingDefaultBranchAction, setPendingDefaultBranchAction] =
    useState<PendingDefaultBranchAction | null>(null);
  const pendingThreadBranchSyncRef = useRef<PendingThreadBranchSync | null>(null);
  const sourceControlScope = { environmentId: activeEnvironmentId, cwd: gitCwd };
  const vcsActionState = useAtomValue(vcsActionManager.stateAtom(sourceControlScope));
  const isRegeneratingDescription =
    vcsActionState.isRunning && vcsActionState.operation === "regenerate_change_request";
  const successScopeKey = regenerateScopeKey;
  const activeServerThread = useQuietThreadShell(activeThreadRef);
  const canChangeThreadBranch = canCreateFeatureBranch;
  const inlineSuccessExpired = useDeadlinePassed(inlineSuccess?.expiresAtMs ?? null);
  const visibleInlineSuccess = inlineSuccessExpired ? null : inlineSuccess;

  const workflowQuery = useEnvironmentQuery(
    activeEnvironmentId && gitCwd
      ? gitEnvironment.workflowProgress({
          environmentId: activeEnvironmentId,
          input: { cwd: gitCwd },
        })
      : null,
  );
  const workflow = workflowQuery.data;
  const isSourceControlActionRunning = useSourceControlActionRunning(
    sourceControlScope,
    RUNNING_SOURCE_CONTROL_ACTIONS,
  );
  const isGitActionRunning =
    isSourceControlActionRunning ||
    vcsActionState.isRunning ||
    isRegeneratingDescription ||
    workflow?.state === "running";

  const gitStatusQuery = useEnvironmentQuery(
    activeEnvironmentId !== null && gitCwd !== null
      ? vcsEnvironment.status({
          environmentId: activeEnvironmentId,
          input: { cwd: gitCwd },
        })
      : null,
  );
  const refreshVcsStatus = useAtomCommand(vcsEnvironment.refreshStatus, {
    reportFailure: false,
  });
  const { data: liveGitStatus, error: liveGitStatusError } = gitStatusQuery;
  const [idleGitStatus, setIdleGitStatus] = useState(liveGitStatus);
  if (!isGitActionRunning && idleGitStatus !== liveGitStatus) {
    setIdleGitStatus(liveGitStatus);
  }
  // Git workflows temporarily change the index and refs; keep the checkout steady until they finish.
  const gitStatus = isGitActionRunning ? idleGitStatus : liveGitStatus;
  const gitStatusError = isGitActionRunning
    ? null
    : (liveGitStatusError ?? gitStatus?.localStatusError);
  const sourceControlPresentation = getSourceControlPresentation(gitStatus?.sourceControlProvider);
  const changeRequestTerminology = sourceControlPresentation.terminology;
  const SourceControlIcon = sourceControlPresentation.Icon;
  const isRepo = gitStatus?.isRepo ?? true;
  const hasPrimaryRemote = gitStatus?.hasPrimaryRemote ?? false;
  const gitStatusForActions = gitStatus;
  const ignoreWhitespaceSetting = useClientSettings((settings) => settings.diffIgnoreWhitespace);
  const ignoreWhitespace =
    useDiffPanelSessionStore((state) => state.ignoreWhitespace) ?? ignoreWhitespaceSetting;
  const { canReadFiles } = useFilesystemReadAccess(activeEnvironmentId, messages);
  // Same input and workspace revision as the Diff panel's branch query, so both read one
  // cached result, under the same status detail.
  const changesStatusRevision = branchChangesStatusRevision(gitStatusForActions) ?? null;
  const changesPreview = useEnvironmentQuery(
    showChanges &&
      isRepo &&
      canReadFiles &&
      changesStatusRevision !== null &&
      activeEnvironmentId !== null &&
      gitCwd !== null
      ? revisionedQuery(
          reviewEnvironment.diffPreview({
            environmentId: activeEnvironmentId,
            input: {
              cwd: gitCwd,
              ...(changesBaseRef ? { baseRef: changesBaseRef } : {}),
              ignoreWhitespace,
              metadataOnly: true,
              sourceKind: "branch-range",
            },
          }),
          workspaceMutationId,
          { detail: changesStatusRevision },
        )
      : null,
  );
  const resolvedChangesTotals = resolveChangesTotals(
    gitStatusForActions,
    changesPreview.data?.sources.find((source) => source.kind === "branch-range"),
  );
  const changesTotals = resolvedChangesTotals ?? { insertions: 0, deletions: 0 };
  const changesBreakdown = resolvedChangesTotals?.breakdown ?? null;
  const changesBaseLabel = resolvedChangesTotals
    ? resolvedChangesTotals.baseRef === null
      ? gt`Uncommitted`
      : gt`vs ${{ ref: resolvedChangesTotals.baseRef }}`
    : null;

  const commitFilesStatusQuery = useEnvironmentQuery(
    isCommitDialogOpen && activeEnvironmentId !== null && gitCwd !== null
      ? vcsEnvironment.status({
          environmentId: activeEnvironmentId,
          input: { cwd: gitCwd, omitWorkingTreeFiles: false },
        })
      : null,
  );
  const fullCommitFilesStatus = isCommitDialogOpen ? commitFilesStatusQuery.data : null;
  // Retained full-file status can lag behind slim status across the idle TTL after a branch change.
  const hasStaleBranchFullStatus =
    fullCommitFilesStatus !== null &&
    gitStatusForActions !== null &&
    fullCommitFilesStatus.refName !== gitStatusForActions.refName;
  const commitFilesStatus = hasStaleBranchFullStatus
    ? gitStatusForActions
    : (fullCommitFilesStatus ?? gitStatusForActions);
  const commitDialogIsDefaultRef = commitFilesStatus?.isDefaultRef ?? false;
  const hasFullCommitFiles =
    commitFilesStatus !== null && commitFilesStatus.workingTree.filesOmitted !== true;
  const isAwaitingBranchCommitFiles = hasStaleBranchFullStatus && !hasFullCommitFiles;
  const [selectionBranch, setSelectionBranch] = useState(commitFilesStatus?.refName ?? null);
  // Status can announce the checkout before the commit action reports its outcome.
  if (
    !isAwaitingBranchCommitFiles &&
    commitFilesStatus &&
    selectionBranch !== commitFilesStatus.refName &&
    featureCommitSelection?.createdBranch !== null
  ) {
    setSelectionBranch(commitFilesStatus.refName);
    setFeatureCommitSelection(null);
    if (featureCommitSelection?.createdBranch !== commitFilesStatus.refName) {
      setExcludedFiles(new Set());
    }
  }
  const rawCommitFilesError = isCommitDialogOpen
    ? (commitFilesStatusQuery.error ?? (!hasFullCommitFiles ? gitStatusError : null) ?? null)
    : null;
  const isCommitFilesLoading =
    isCommitDialogOpen &&
    ((Boolean(commitFilesStatusQuery.isPending) &&
      (!hasFullCommitFiles || rawCommitFilesError !== null)) ||
      (commitFilesStatus !== null && !hasFullCommitFiles && rawCommitFilesError === null));
  const commitFilesError = isCommitFilesLoading ? null : rawCommitFilesError;
  const hasCurrentCommitFiles = hasFullCommitFiles && rawCommitFilesError === null;
  const allFiles = hasCurrentCommitFiles ? commitFilesStatus.workingTree.files : [];
  // Changed-file paths are repository-relative, so they must resolve against
  // the worktree root from the same status snapshot, not the project cwd.
  const workingTreeRoot = commitFilesStatus?.workingTree.rootPath ?? null;
  // A stash can temporarily hide excluded paths. Only current files affect the commit.
  const selectedFiles = allFiles.filter((f) => !excludedFiles.has(f.path));
  const allSelected = selectedFiles.length === allFiles.length;
  const noneSelected = selectedFiles.length === 0;
  const selectedInsertions = selectedFiles.reduce((sum, f) => sum + f.insertions, 0);
  const selectedDeletions = selectedFiles.reduce((sum, f) => sum + f.deletions, 0);

  const initAction = useVcsInitAction(sourceControlScope);
  const runImmediateGitAction = useGitStackedAction(sourceControlScope);
  const pullAction = useVcsPullAction(sourceControlScope);
  const regenerationThread = useQuietThreadShell(activeThreadRef);
  const availableRegenerateCandidates = resolveRegeneratePullRequestCandidates(regenerationThread);
  const runRegenerateDescriptions = async (
    candidates: ReadonlyArray<RegeneratePullRequestCandidate>,
    instructions?: string,
  ) => {
    if (
      !activeEnvironmentId ||
      !gitCwd ||
      !projectId ||
      !canRegenerateDescription ||
      isGitActionRunning ||
      candidates.length === 0
    ) {
      return candidates.map((candidate) => ({
        url: candidate.url,
        message: "Regeneration is unavailable.",
      }));
    }
    setInlineSuccess(null);
    const label = changeRequestTerminology.shortLabel;
    const failures: Array<{ url: string; message: string }> = [];
    let updatedCount = 0;
    for (const candidate of candidates) {
      const result = await regenerateDescription({
        environmentId: activeEnvironmentId,
        input: {
          cwd: gitCwd,
          projectId,
          reference: candidate.url,
          ...(instructions ? { instructions } : {}),
          ...(owner?.threadId ? { threadId: owner.threadId } : {}),
        },
      });
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        failures.push({
          url: candidate.url,
          message: `${candidate.repository} #${candidate.number}: ${error instanceof Error ? error.message : "An error occurred."}`,
        });
      } else {
        updatedCount += 1;
      }
    }
    if (updatedCount > 0) {
      requestVcsStatusRefresh(refreshVcsStatus, activeEnvironmentId, gitCwd);
    }
    if (updatedCount > 0) {
      setInlineSuccess({
        title: `Updated ${updatedCount} ${label} title${updatedCount === 1 ? "" : "s"} and description${updatedCount === 1 ? "" : "s"}`,
        description: failures.length > 0 ? `${failures.length} failed` : null,
        scopeKey: successScopeKey,
        expiresAtMs: inlineSuccessExpiresAt(),
      });
    }
    toastManager.add(
      failures.length > 0
        ? {
            type: "error",
            title:
              updatedCount > 0
                ? `Updated ${updatedCount} of ${candidates.length} ${label} titles and descriptions`
                : `Failed to regenerate ${label} titles and descriptions`,
            description: failures.map((failure) => failure.message).join("\n"),
          }
        : {
            type: "success",
            title:
              candidates.length === 1
                ? `${label} title and description updated`
                : `Updated ${candidates.length} ${label} titles and descriptions`,
          },
    );
    return failures;
  };
  const isDefaultRef = gitStatusForActions?.isDefaultRef ?? false;

  const stackQuery = useEnvironmentQuery(
    activeEnvironmentId && gitCwd
      ? gitEnvironment.stackStatus({ environmentId: activeEnvironmentId, input: { cwd: gitCwd } })
      : null,
  );
  const gitActionMenuItems = buildMenuItems(
    gitStatusForActions,
    isGitActionRunning,
    hasPrimaryRemote,
    stackQuery.data,
    createFeatureBranchOnMain,
    messages,
  );
  const quickAction = resolveQuickAction(
    gitStatusForActions,
    isGitActionRunning,
    isDefaultRef,
    hasPrimaryRemote,
    stackQuery.data,
    messages,
  );
  const gitActionProgress = resolveGitActionProgressPresentation(
    workflow?.state === "running"
      ? {
          ...vcsActionState,
          isRunning: true,
          currentLabel: workflow.activity?.label ?? workflow.label,
          phaseStartedAtMs: workflow.activity?.startedAtMs ?? workflow.startedAtMs,
          hookStartedAtMs: null,
        }
      : vcsActionState,
    messages,
  );
  const quickActionDisabledReason = !canWriteSourceControl
    ? gt`This connection cannot change source control.`
    : quickAction.disabled
      ? (quickAction.hint ?? gt`This action is currently unavailable.`)
      : null;
  // A fresh draft or a thread with no turns hides commit, push, and diff rows until there is work.
  const quietEmptyDraft =
    quietUntilWork &&
    gitActionProgress === null &&
    !gitStatusError &&
    quickAction.disabled &&
    !changesTotals.insertions &&
    !changesTotals.deletions;
  const forcePushBranches = getForcePushBranches(
    forcePushAction?.statusOverride ?? gitStatusForActions,
    stackQuery.data,
  );
  const forcePushesStack =
    forcePushAction?.stackConflict !== undefined ||
    (stackQuery.data?.layers.findIndex((layer) => layer.branch === gitStatusForActions?.refName) ??
      -1) > 0;
  const canForcePushWithLease =
    forcePushAction?.stackConflict !== undefined || forcePushBranches.length > 0;
  const pendingDefaultBranchActionCopy = pendingDefaultBranchAction
    ? resolveDefaultBranchActionDialogCopy(
        {
          action: pendingDefaultBranchAction.action,
          branchName: pendingDefaultBranchAction.branchName,
          includesCommit: pendingDefaultBranchAction.includesCommit,
          terminology: changeRequestTerminology,
        },
        messages,
      )
    : null;
  const isPushOnlyDialog =
    pendingDefaultBranchAction !== null &&
    !pendingDefaultBranchAction.includesCommit &&
    (pendingDefaultBranchAction.action === "push" ||
      pendingDefaultBranchAction.action === "commit_push");
  // Keep enabled until live status loads; the server rejects stale requests.
  const featureBranchUnavailableReason = pendingDefaultBranchAction
    ? resolveFeatureBranchUnavailableReason(
        {
          action: pendingDefaultBranchAction.action,
          branchName: pendingDefaultBranchAction.branchName,
          hasOutgoingCommits: (gitStatus?.aheadCount ?? 0) > 0,
          hasWorkingTreeChanges: gitStatus?.hasWorkingTreeChanges ?? true,
        },
        messages,
      )
    : null;

  useAtomMount(
    vcsStatusRevalidation(
      activeEnvironmentId !== null && gitCwd !== null
        ? { environmentId: activeEnvironmentId, cwd: gitCwd }
        : null,
    ),
  );

  async function runGitActionWithToast({
    splitCommits,
    action,
    forceWithLease = false,
    commitMessage,
    instructions,
    onConfirmed,
    skipDefaultBranchPrompt = false,
    expectedBranch,
    statusOverride,
    featureBranch: requestedFeatureBranch,
    filePaths,
  }: RunGitActionWithToastInput) {
    const featureBranch =
      requestedFeatureBranch ??
      (!forceWithLease &&
        !!((statusOverride ?? gitStatusForActions)?.isDefaultRef && createFeatureBranchOnMain));
    if (
      activeEnvironmentId === null ||
      !readEnvironmentScope(activeEnvironmentId, AuthSourceControlWriteScope) ||
      (featureBranch && branchFollower !== undefined && !branchFollower.canFollow())
    )
      return false;
    const actionStatus = statusOverride ?? gitStatusForActions;
    const actionBranch = actionStatus?.refName ?? null;
    const actionIsDefaultBranch = featureBranch ? false : (actionStatus?.isDefaultRef ?? false);
    const actionCanCommit =
      action === "commit" || action === "commit_push" || action === "commit_push_pr";
    const includesCommit =
      actionCanCommit &&
      (action === "commit" || !!actionStatus?.hasWorkingTreeChanges || featureBranch);
    if (
      !skipDefaultBranchPrompt &&
      createFeatureBranchOnMain &&
      requiresDefaultBranchConfirmation(action, actionIsDefaultBranch) &&
      actionBranch
    ) {
      if (
        action !== "push" &&
        action !== "create_pr" &&
        action !== "commit_push" &&
        action !== "commit_push_pr"
      ) {
        return false;
      }
      setPendingDefaultBranchAction({
        action,
        branchName: actionBranch,
        includesCommit,
        ...(commitMessage ? { commitMessage } : {}),
        ...(instructions ? { instructions } : {}),
        ...(onConfirmed ? { onConfirmed } : {}),
        ...(filePaths ? { filePaths } : {}),
      });
      return false;
    }
    onConfirmed?.();
    setInlineSuccess(null);

    const scopedToastData = threadToastData ? { ...threadToastData } : undefined;
    const actionId = randomUUID();
    const submittedSelection =
      action === "commit" && featureBranch && filePaths ? { createdBranch: null } : null;
    let createdBranch: string | undefined;
    if (submittedSelection) setFeatureCommitSelection(submittedSelection);

    const result = await runImmediateGitAction.run({
      ...(actionStatus ? { expectedBranch: actionBranch } : {}),
      ...(splitCommits !== undefined ? { splitCommits } : {}),
      actionId,
      action,
      ...(forceWithLease ? { forceWithLease: true } : {}),
      ...(commitMessage ? { commitMessage } : {}),
      ...(instructions ? { instructions } : {}),
      featureBranch,
      ...(expectedBranch !== undefined ? { expectedBranch } : {}),
      ...(filePaths ? { filePaths } : {}),
      ...(owner?.threadId ? { threadId: owner.threadId } : {}),
      ...(owner?.projectId ? { projectId: owner.projectId } : {}),
      onProgress: (event) => {
        if (action !== "commit_push" && event.kind !== "action_failed") return;
        if ("createdBranch" in event) createdBranch = event.createdBranch;
      },
    });

    if (submittedSelection) {
      setFeatureCommitSelection((current) =>
        current === submittedSelection
          ? createdBranch === undefined
            ? null
            : { createdBranch }
          : current,
      );
    }

    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) {
        if (featureBranch && createdBranch && gitCwd !== null && branchFollower?.canFollow()) {
          const status = await refreshVcsStatus({
            environmentId: activeEnvironmentId,
            input: { cwd: gitCwd, localOnly: true },
          });
          if (
            status._tag === "Success" &&
            !("omitted" in status.value) &&
            status.value.refName === createdBranch &&
            branchFollower.canFollow()
          ) {
            branchFollower.follow(createdBranch);
          }
        }
        return false;
      }

      const error = squashAtomCommandFailure(result);
      if (
        !forceWithLease &&
        !featureBranch &&
        actionBranch !== null &&
        isGitManagerError(error) &&
        error.reason === "force-push-required"
      ) {
        setForcePushAction({
          action,
          ...(splitCommits !== undefined ? { splitCommits } : {}),
          ...(commitMessage ? { commitMessage } : {}),
          ...(instructions ? { instructions } : {}),
          ...(filePaths ? { filePaths } : {}),
          expectedBranch: actionBranch,
          featureBranch: false,
          statusOverride: actionStatus,
          stackConflict: error.detail,
        });
        return false;
      }
      const errorToastTiming = resolveGitActionResultToastTiming("error");
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Action failed`,
          description: toBranchActionErrorMessage(error, messages),
          timeout: errorToastTiming.timeout,
          ...(scopedToastData !== undefined ? { data: scopedToastData } : {}),
        }),
      );
      return false;
    }

    const actionResult = result.value;
    if (actionResult.commit.status === "created") {
      setExcludedFiles((current) => (current === excludedFiles ? new Set() : current));
    }
    const branchUpdate = resolveThreadBranchUpdate(actionResult);
    if (branchUpdate) branchFollower?.follow(branchUpdate.branch);
    const createdPullRequest = actionResult.pr.status === "created";
    setInlineSuccess({
      title: createdPullRequest
        ? gt`Created ${select(
            { term: changeRequestTermKind(changeRequestTerminology) },
            {
              mr: "MR",
              cr: "change request",
              other: "PR",
            },
          )}`
        : actionResult.toast.title,
      description: createdPullRequest ? null : (actionResult.toast.description ?? null),
      expiresAtMs: inlineSuccessExpiresAt(),
    });
    return true;
  }

  const continuePendingDefaultBranchAction = (featureBranch: boolean) => {
    if (!pendingDefaultBranchAction || !canWriteSourceControl) return;
    if (featureBranch && (!canCreateFeatureBranch || featureBranchUnavailableReason !== null))
      return;
    const { action, branchName, commitMessage, instructions, onConfirmed, filePaths } =
      pendingDefaultBranchAction;
    setPendingDefaultBranchAction(null);
    void runGitActionWithToast({
      action: featureBranch
        ? action === "push"
          ? "commit_push"
          : action === "create_pr"
            ? "commit_push_pr"
            : action
        : action,
      ...(commitMessage ? { commitMessage } : {}),
      ...(instructions ? { instructions } : {}),
      ...(onConfirmed ? { onConfirmed } : {}),
      ...(filePaths ? { filePaths } : {}),
      featureBranch,
      skipDefaultBranchPrompt: true,
      expectedBranch: branchName,
    });
  };

  const runDialogAction = async (featureBranch: boolean) => {
    if (!isCommitDialogOpen || !hasCurrentCommitFiles || noneSelected) return;
    const commitMessage = dialogCommitMessage.trim();

    setIsCommitDialogOpen(false);
    setDialogCommitMessage("");
    setDialogInstructions("");
    setExcludedFiles(new Set());
    setIsEditingFiles(false);

    const committed = await runGitActionWithToast({
      action: "commit",
      splitCommits: false,
      ...(dialogInstructions.trim() ? { instructions: dialogInstructions.trim() } : {}),
      ...(commitMessage ? { commitMessage } : {}),
      ...(!allSelected ? { filePaths: selectedFiles.map((f) => f.path) } : {}),
      ...(commitFilesStatus?.refName ? { expectedBranch: commitFilesStatus.refName } : {}),
      statusOverride: commitFilesStatus,
      featureBranch,
      skipDefaultBranchPrompt: true,
    });
    if (!committed && commitMessage) {
      // Keep a typed message for the retry unless the user already started a new one.
      setDialogCommitMessage((current) => current || commitMessage);
    }
  };

  const runQuickAction = async () => {
    if (
      activeEnvironmentId === null ||
      gitCwd === null ||
      !canWriteSourceControl ||
      isGitActionRunning ||
      isRefreshingQuickAction
    ) {
      return;
    }

    setIsRefreshingQuickAction(true);
    const result = await refreshVcsStatus({
      environmentId: activeEnvironmentId,
      input: { cwd: gitCwd },
    }).finally(() => setIsRefreshingQuickAction(false));
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Git status refresh failed`,
        description: error instanceof Error ? error.message : gt`An error occurred.`,
        data: threadToastData,
      });
      return;
    }

    const status = result.value;
    if (status === undefined || !("isDefaultRef" in status)) return;
    const refreshedQuickAction = resolveQuickAction(
      status,
      false,
      status.isDefaultRef,
      status.hasPrimaryRemote,
      stackQuery.data,
    );
    if (refreshedQuickAction.kind === "open_commit_dialog") {
      setExcludedFiles(new Set());
      setIsEditingFiles(false);
      setCommitMode("logical");
      setIsCommitDialogOpen(true);
      return;
    }
    if (refreshedQuickAction.kind === "create_branch") {
      void runGitActionWithToast({
        action: "create_branch",
        featureBranch: true,
        skipDefaultBranchPrompt: true,
        statusOverride: status,
      });
      return;
    }
    if (refreshedQuickAction.kind === "open_publish") {
      setIsPublishDialogOpen(true);
      return;
    }
    if (refreshedQuickAction.kind === "open_push_dialog") {
      setForcePushAction({ action: "push" });
      return;
    }
    if (refreshedQuickAction.kind === "run_pull") {
      void (async () => {
        setInlineSuccess(null);
        const result = await pullAction.run();
        if (result._tag === "Failure") {
          if (isAtomCommandInterrupted(result)) {
            return;
          }
          const error = squashAtomCommandFailure(result);
          const errorToastTiming = resolveGitActionResultToastTiming("error");
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Pull failed`,
              description: toBranchActionErrorMessage(error, messages),
              timeout: errorToastTiming.timeout,
              ...(threadToastData !== undefined ? { data: threadToastData } : {}),
            }),
          );
          return;
        }

        const pullResult = result.value;
        const title = pullResult.status === "pulled" ? gt`Pulled` : gt`Already up to date`;
        const description =
          pullResult.status === "pulled"
            ? pullResult.upstreamRef
              ? gt`Updated ${{ ref: pullResult.refName }} from ${{ upstream: pullResult.upstreamRef }}`
              : gt`Updated ${{ ref: pullResult.refName }} from upstream`
            : gt`${{ ref: pullResult.refName }} is already synchronized.`;
        setInlineSuccess({
          title,
          description,
          expiresAtMs: inlineSuccessExpiresAt(),
        });
      })();
      return;
    }
    if (refreshedQuickAction.kind === "show_hint") {
      toastManager.add({
        type: "info",
        title: refreshedQuickAction.label,
        description: refreshedQuickAction.hint,
        data: threadToastData,
      });
      return;
    }
    if (refreshedQuickAction.action) {
      void runGitActionWithToast({
        action: refreshedQuickAction.action,
        statusOverride: status,
        featureBranch: status.isDefaultRef && createFeatureBranchOnMain,
      });
    }
  };

  const runMenuItem = (item: GitActionMenuItem, instructions?: string) => {
    if (item.disabled) return;
    if (item.kind === "run_action" && item.action) {
      void runGitActionWithToast({
        ...(instructions ? { instructions } : {}),
        action: item.action,
        featureBranch: item.featureBranch === true,
      });
      return;
    }
    if (item.dialogAction === "create_branch") {
      void runGitActionWithToast({
        ...(instructions ? { instructions } : {}),
        action: "create_branch",
        featureBranch: true,
        skipDefaultBranchPrompt: true,
      });
      return;
    }
    if (item.dialogAction === "push") {
      if (item.featureBranch !== true && requiresForcePushConfirmation(gitStatusForActions)) {
        setForcePushAction({
          action: gitStatusForActions?.hasWorkingTreeChanges ? "commit_push" : "push",
          featureBranch: false,
          ...(instructions ? { instructions } : {}),
        });
        return;
      }
      void runGitActionWithToast({
        ...(instructions ? { instructions } : {}),
        action: item.action ?? "commit_push",
        featureBranch: item.featureBranch === true,
      });
      return;
    }
    if (item.dialogAction === "create_pr") {
      void runGitActionWithToast({
        ...(instructions ? { instructions } : {}),
        action: item.action ?? "commit_push_pr",
        featureBranch: item.featureBranch === true,
      });
      return;
    }
    setIsEditingFiles(false);
    setCommitMode("logical");
    setIsCommitDialogOpen(true);
  };

  const openChangedFileInEditor = (filePath: string) => {
    if (workingTreeRoot === null) {
      toastManager.add({
        type: "error",
        title: gt`Editor opening is unavailable.`,
        data: threadToastData,
      });
      return;
    }
    const target = joinDiffFilePath(workingTreeRoot, filePath);
    void (async () => {
      const result = await openInPreferredEditor(target, { exactPath: true });
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Unable to open file`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          ...(threadToastData !== undefined ? { data: threadToastData } : {}),
        }),
      );
    })();
  };

  const canPublishRepository =
    canWriteSourceControl && isRepo && gitStatusForActions !== null && !hasPrimaryRemote;
  const isDetachedHead = gitStatusForActions?.refName === null;
  const isCleanAndBehind =
    gitStatusForActions !== null &&
    gitStatusForActions.refName !== null &&
    !gitStatusForActions.hasWorkingTreeChanges &&
    gitStatusForActions.behindCount > 0 &&
    gitStatusForActions.aheadCount === 0;
  const hasGitMenuContent = hasUsableGitMenuContent({
    menuItems: gitActionMenuItems,
    canWriteSourceControl,
    canPublishRepository,
    hasNotice: isDetachedHead || isCleanAndBehind || Boolean(gitStatusError),
  });

  // A disabled menu cannot refresh on open, and terminal edits or commits publish no status.
  const refreshStatusForEmptyMenu = () =>
    requestVcsStatusRefresh(refreshVcsStatus, activeEnvironmentId, gitCwd);

  const initializeGit = () => {
    void (async () => {
      const result = await initAction.run();
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Git initialization failed`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          ...(threadToastData !== undefined ? { data: threadToastData } : {}),
        }),
      );
    })();
  };
  const renderGitMenuItem = (item: GitActionMenuItem) => {
    const configure =
      item.id === "push" && isDefaultRef && !gitStatusForActions?.hasWorkingTreeChanges
        ? () =>
            setPendingDefaultBranchAction({
              action: "push",
              branchName: gitStatusForActions?.refName ?? "",
              includesCommit: false,
            })
        : item.id === "commit"
          ? () => {
              setExcludedFiles(new Set());
              setIsEditingFiles(false);
              setCommitMode("logical");
              setIsCommitDialogOpen(true);
            }
          : item.id === "branch" ||
              item.id === "pr" ||
              (item.id === "push" &&
                (gitStatusForActions?.hasWorkingTreeChanges || item.featureBranch))
            ? () => setContextAction(item)
            : undefined;
    const disabledReason = getMenuActionDisabledReason(
      {
        item,
        gitStatus: gitStatusForActions,
        isBusy: isGitActionRunning,
        hasPrimaryRemote,
      },
      messages,
    );
    if (item.disabled && disabledReason) {
      return (
        <Popover key={`${item.id}-${item.label}`}>
          <PopoverTrigger
            openOnHover
            nativeButton={false}
            render={<span className="block w-full cursor-not-allowed" />}
          >
            <GitActionRow label={item.label} disabled onRun={() => {}} onConfigure={configure}>
              <GitActionItemIcon icon={item.icon} SourceControlIcon={SourceControlIcon} />
              <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 truncate")}>
                {item.label}
              </span>
            </GitActionRow>
          </PopoverTrigger>
          <PopoverPopup tooltipStyle side="left" align="center">
            {disabledReason}
          </PopoverPopup>
        </Popover>
      );
    }

    return (
      <GitActionRow
        key={`${item.id}-${item.label}`}
        label={item.label}
        disabled={
          !canWriteSourceControl ||
          item.disabled ||
          (item.featureBranch === true && !canChangeThreadBranch)
        }
        onRun={() => runMenuItem(item)}
        onConfigure={configure}
      >
        <GitActionItemIcon icon={item.icon} SourceControlIcon={SourceControlIcon} />
        <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 truncate")}>
          {item.label}
        </span>
      </GitActionRow>
    );
  };
  const closeCommitDialog = () => {
    setIsCommitDialogOpen(false);
    setDialogCommitMessage("");
    setDialogInstructions("");
    setExcludedFiles(new Set());
    setIsEditingFiles(false);
  };
  const commitModeControls = (
    <RadioGroup
      aria-label="Commit mode"
      value={activeServerThread ? commitMode : "single"}
      onValueChange={(value) => setCommitMode(value === "logical" ? "logical" : "single")}
    >
      <label className="flex items-center gap-2 text-sm">
        <Radio value="single" />
        Single commit
      </label>
      <label className="flex items-center gap-2 text-sm">
        <Radio value="logical" disabled={!activeThreadRef || !activeServerThread} />
        Logical commits
      </label>
    </RadioGroup>
  );
  const gitItems = (
    <>
      {gitActionMenuItems
        .filter((item) => item.id !== "push" && item.id !== "pr")
        .map(renderGitMenuItem)}
      <ThreadDetailsControl
        variant="ghost"
        part="row"
        panel
        disabled={
          !canWriteSourceControl ||
          isGitActionRunning ||
          Boolean(gitStatusError) ||
          (!activeServerThread && !canRewriteCommitMessages(gitStatusForActions))
        }
        onClick={() => setIsRewriteCommitsDialogOpen(true)}
      >
        <GitCommitIcon />
        <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>
          <T>Rewrite commits</T>
        </span>
      </ThreadDetailsControl>
      {gitActionMenuItems
        .filter((item) => item.id === "push" || item.id === "pr")
        .map(renderGitMenuItem)}
      <GitActionRow
        label={`Regenerate ${changeRequestTerminology.shortLabel} title and description`}
        onConfigure={() =>
          setRegenerateSelection({
            scopeKey: regenerateScopeKey,
            candidates: availableRegenerateCandidates,
          })
        }
        disabled={
          !canRegenerateDescription ||
          isGitActionRunning ||
          !projectId ||
          availableRegenerateCandidates.length === 0
        }
        onRun={() => {
          if (availableRegenerateCandidates.length > 1) {
            setRegenerateSelection({
              scopeKey: regenerateScopeKey,
              candidates: availableRegenerateCandidates,
            });
          } else {
            void runRegenerateDescriptions(availableRegenerateCandidates);
          }
        }}
      >
        <SourceControlIcon />
        <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 truncate")}>
          {isRegeneratingDescription
            ? `Regenerating ${changeRequestTerminology.shortLabel} title and description...`
            : `Regenerate ${changeRequestTerminology.shortLabel} title and description${availableRegenerateCandidates.length > 1 ? "..." : ""}`}
        </span>
      </GitActionRow>
      {canPublishRepository ? (
        <ThreadDetailsControl
          variant="ghost"
          part="row"
          panel
          disabled={isGitActionRunning}
          onClick={() => {
            setIsPublishDialogOpen(true);
          }}
        >
          <CloudUploadIcon />
          <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>
            <T>Publish repository...</T>
          </span>
        </ThreadDetailsControl>
      ) : null}
      {gitStatusForActions &&
        gitStatusForActions.refName !== null &&
        !gitStatusForActions.hasWorkingTreeChanges &&
        gitStatusForActions.behindCount > 0 &&
        gitStatusForActions.aheadCount === 0 && (
          <p className="px-2 py-1.5 text-xs text-warning">{gt`Behind upstream. Pull/rebase first.`}</p>
        )}
      {gitStatusError && <p className="px-2 py-1.5 text-xs text-destructive">{gitStatusError}</p>}
    </>
  );

  if (!gitCwd) return null;

  return (
    <>
      {!showActions ? null : !isRepo ? (
        <ThreadDetailsControl
          size="xs"
          variant="ghost"
          part="row"
          panel
          disabled={!canWriteSourceControl || initAction.isPending}
          onClick={initializeGit}
        >
          <GitBranchPlusIcon className="size-3.5" aria-hidden />
          <span className={cn("ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
            {initAction.isPending ? <T>Initializing...</T> : <T>Initialize Git</T>}
          </span>
        </ThreadDetailsControl>
      ) : quietEmptyDraft || (compact && !gitActionProgress && !visibleInlineSuccess) ? null : (
        <div
          role="group"
          aria-label={target ? gt`Git actions for ${{ name: target.name }}` : gt`Git actions`}
          onPointerEnter={hasGitMenuContent ? undefined : refreshStatusForEmptyMenu}
          onFocus={hasGitMenuContent ? undefined : refreshStatusForEmptyMenu}
          className="flex w-full flex-col"
        >
          {gitActionProgress ? (
            <div className="flex items-start rounded-lg bg-black/[0.035] dark:bg-white/[0.055]">
              <ThreadDetailsControl
                aria-labelledby={progressLabelId}
                variant="ghost"
                multiline
                disabled
                part="row"
                panel
              >
                <GitActionProgressButtonContent
                  id={progressLabelId}
                  progress={gitActionProgress}
                  showElapsed={!vcsActionState.cancel}
                />
              </ThreadDetailsControl>
              {vcsActionState.cancel ? (
                <div className="flex h-8 shrink-0 items-center pe-2">
                  <Button
                    size="xs"
                    variant="ghost-destructive"
                    aria-describedby={progressLabelId}
                    onClick={vcsActionState.cancel}
                  >
                    <T>Cancel</T>
                  </Button>
                </div>
              ) : null}
            </div>
          ) : !vcsActionState.error && visibleInlineSuccess ? (
            <ThreadDetailsControl variant="ghost" multiline disabled part="row" panel>
              <GitActionSuccessButtonContent success={visibleInlineSuccess} />
            </ThreadDetailsControl>
          ) : null}
          {!vcsActionState.isRunning && vcsActionState.error ? (
            <p role="alert" className="px-2 py-1.5 text-xs text-destructive">
              {vcsActionState.error}
            </p>
          ) : null}
          {workflow ? <GitWorkflowProgressView progress={workflow} /> : null}
          {quickAction.kind === "run_pull" || quickAction.kind === "create_branch" ? (
            <ThreadDetailsControl
              variant="ghost"
              part="row"
              panel
              disabled={
                !canWriteSourceControl ||
                isRefreshingQuickAction ||
                isGitActionRunning ||
                quickAction.disabled
              }
              onClick={runQuickAction}
            >
              <GitQuickActionIcon
                quickAction={quickAction}
                SourceControlIcon={SourceControlIcon}
                className={THREAD_DETAILS_PANEL_ICON_CLASS}
              />
              <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>{quickAction.label}</span>
            </ThreadDetailsControl>
          ) : null}
          {gitItems}
        </div>
      )}

      {vcsActionState.isRunning &&
        vcsActionState.operation === "split_commits" &&
        vcsActionState.actionId &&
        activeEnvironmentId &&
        gitCwd && (
          <ThreadDetailsControl
            variant="ghost"
            size="sm"
            part="row"
            disabled={!canWriteSourceControl}
            onClick={() => {
              if (!vcsActionState.actionId) return;
              void cancelCommitWorkflow({
                environmentId: activeEnvironmentId,
                input: { cwd: gitCwd, commandId: CommandId.make(vcsActionState.actionId) },
              });
            }}
          >
            Cancel split
          </ThreadDetailsControl>
        )}
      {showChanges && isRepo && !quietEmptyDraft ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <ThreadDetailsControl
                type="button"
                variant="ghost"
                size="sm"
                part="row"
                disabled={!onOpenChanges}
                onClick={onOpenChanges}
              />
            }
          >
            <FileDiffIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
            <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
              <span className="shrink-0">
                <T>Changes</T>
              </span>
              {changesBaseLabel ? (
                <SharedTooltipTrigger
                  render={
                    <span className="pointer-events-auto min-w-0 truncate font-normal text-muted-foreground" />
                  }
                  label={changesBaseLabel}
                  className="max-w-96 break-words"
                >
                  {changesBaseLabel}
                </SharedTooltipTrigger>
              ) : null}
              <span
                role="group"
                aria-label={gt`${{ additions: changesTotals.insertions }} additions, ${{ deletions: changesTotals.deletions }} deletions`}
                className="ml-auto flex shrink-0 items-baseline gap-2 ps-2 font-mono tabular-nums"
              >
                <span
                  aria-hidden="true"
                  className={
                    changesTotals.insertions
                      ? "text-diff-addition-foreground"
                      : "text-muted-foreground"
                  }
                >
                  +{formatDiffTotal(changesTotals.insertions)}
                </span>
                <span
                  aria-hidden="true"
                  className={
                    changesTotals.deletions
                      ? "text-diff-deletion-foreground"
                      : "text-muted-foreground"
                  }
                >
                  -{formatDiffTotal(changesTotals.deletions)}
                </span>
              </span>
            </span>
          </TooltipTrigger>
          {changesBreakdown && (changesTotals.insertions > 0 || changesTotals.deletions > 0) ? (
            // Base UI fixes the popup width on open; remeasure when the breakdown changes.
            <TooltipPopup key={JSON.stringify(changesBreakdown)} side="bottom">
              <ChangeBreakdownGrid
                breakdown={changesBreakdown}
                total={{ additions: changesTotals.insertions, deletions: changesTotals.deletions }}
                formatCount={formatDiffCount}
              />
            </TooltipPopup>
          ) : null}
        </Tooltip>
      ) : null}

      <Dialog
        open={isCommitDialogOpen}
        onOpenChange={(open) => {
          if (!open) closeCommitDialog();
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{messages(COMMIT_DIALOG_TITLE)}</DialogTitle>
            <DialogDescription>{messages(COMMIT_DIALOG_DESCRIPTION)}</DialogDescription>
          </DialogHeader>
          {commitMode === "logical" && activeThreadRef && owner?.threadId && gitCwd ? (
            <CommitWorkflowForm
              threadRef={activeThreadRef}
              cwd={gitCwd}
              scope="working_tree"
              controls={commitModeControls}
              hasChanges={
                hasCurrentCommitFiles && (commitFilesStatus?.hasWorkingTreeChanges ?? false)
              }
              isDefaultRef={commitDialogIsDefaultRef}
              branch={commitFilesStatus?.refName ?? null}
              createFeatureBranchOnMain={createFeatureBranchOnMain}
              {...(!allSelected ? { filePaths: selectedFiles.map((file) => file.path) } : {})}
              fileSelection={
                <CommitFileSelection
                  files={allFiles}
                  excludedFiles={excludedFiles}
                  isEditing={isEditingFiles}
                  onExcludedFilesChange={setExcludedFiles}
                  onEditingChange={setIsEditingFiles}
                  onOpenFile={openChangedFileInEditor}
                  canOpenFile={canOperateThread && workingTreeRoot !== null}
                />
              }
              onClose={closeCommitDialog}
            />
          ) : (
            <>
              <DialogPanel>
                {commitModeControls}
                <div className="space-y-3 rounded-xl bg-zinc-25 p-3 text-sm ring-1 ring-black/5 dark:bg-white/[0.035] dark:ring-white/5">
                  <div className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1">
                    <span className="text-muted-foreground">
                      <T context="the folder Git actions run in">Folder</T>
                    </span>
                    <span className="min-w-0 truncate font-medium">{target?.name}</span>
                    <span className="text-muted-foreground">
                      <T context="git branch">Branch</T>
                    </span>
                    <span className="flex min-w-0 items-center justify-between gap-2">
                      <span className="min-w-0 font-medium wrap-anywhere">
                        {commitFilesStatus?.refName ?? gt`(detached HEAD)`}
                      </span>
                      {commitDialogIsDefaultRef && (
                        <span className="text-right text-warning">
                          <T>Default branch</T>
                        </span>
                      )}
                    </span>
                  </div>
                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        {isEditingFiles && allFiles.length > 0 && (
                          <Checkbox
                            aria-label={gt`Include all files`}
                            checked={allSelected}
                            indeterminate={!allSelected && !noneSelected}
                            onCheckedChange={() => {
                              setExcludedFiles(
                                allSelected ? new Set(allFiles.map((f) => f.path)) : new Set(),
                              );
                            }}
                          />
                        )}
                        <span className="text-muted-foreground">
                          <T>Files</T>
                        </span>
                        {!allSelected && !isEditingFiles && (
                          <span className="text-muted-foreground">
                            {gt`(${{ selected: selectedFiles.length }} of ${{ total: allFiles.length }})`}
                          </span>
                        )}
                      </div>
                      {allFiles.length > 0 && (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => setIsEditingFiles((prev) => !prev)}
                        >
                          {isEditingFiles ? (
                            <T context="button, finish editing the file list">Done</T>
                          ) : (
                            <T context="verb">Edit</T>
                          )}
                        </Button>
                      )}
                    </div>
                    {isCommitFilesLoading ? (
                      <div className="flex items-center py-2">
                        <Spinner size="sm" />
                      </div>
                    ) : commitFilesError !== null ? (
                      <div
                        role="alert"
                        className="flex items-center justify-between gap-2 rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive"
                      >
                        <span className="min-w-0 break-words">{commitFilesError}</span>
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() => {
                            commitFilesStatusQuery.refresh();
                            if (gitStatusError !== null) gitStatusQuery.refresh();
                          }}
                        >
                          <T>Retry</T>
                        </Button>
                      </div>
                    ) : !hasCurrentCommitFiles || allFiles.length === 0 ? (
                      <p className="font-medium">
                        <T context="no files">none</T>
                      </p>
                    ) : (
                      <div className="space-y-2">
                        <div className="h-44 rounded-lg bg-card ring-1 ring-black/5 dark:bg-white/[0.025] dark:ring-white/5">
                          <ScrollArea>
                            <div className="space-y-1 p-1">
                              {allFiles.map((file) => {
                                const isExcluded = excludedFiles.has(file.path);
                                return (
                                  <div
                                    key={file.path}
                                    className="flex w-full items-center gap-2 rounded-md px-2 py-1 font-mono hover:bg-accent/50"
                                  >
                                    {isEditingFiles && (
                                      <Checkbox
                                        aria-label={gt`Include ${{ path: file.path }}`}
                                        checked={!excludedFiles.has(file.path)}
                                        onCheckedChange={() => {
                                          setExcludedFiles((prev) => {
                                            const next = new Set(prev);
                                            if (next.has(file.path)) {
                                              next.delete(file.path);
                                            } else {
                                              next.add(file.path);
                                            }
                                            return next;
                                          });
                                        }}
                                      />
                                    )}
                                    <button
                                      type="button"
                                      className="flex min-w-0 flex-1 items-center justify-between gap-3 text-left enabled:cursor-pointer"
                                      disabled={!canOperateThread || workingTreeRoot === null}
                                      aria-label={gt`Open ${{ path: file.path }} in editor`}
                                      aria-description={
                                        isExcluded
                                          ? undefined
                                          : gt`${{ additions: file.insertions }} additions, ${{ deletions: file.deletions }} deletions`
                                      }
                                      onClick={() => openChangedFileInEditor(file.path)}
                                    >
                                      <StartTruncatedPath
                                        path={file.path}
                                        className={`flex-1${isExcluded ? " text-muted-foreground" : ""}`}
                                      />
                                      <span className="shrink-0">
                                        {isExcluded ? (
                                          <span className="text-muted-foreground">
                                            <T>Excluded</T>
                                          </span>
                                        ) : (
                                          <>
                                            <span className="text-diff-addition">
                                              +{formatDiffCount(file.insertions)}
                                            </span>
                                            <span className="text-muted-foreground"> / </span>
                                            <span className="text-diff-deletion">
                                              -{formatDiffCount(file.deletions)}
                                            </span>
                                          </>
                                        )}
                                      </span>
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          </ScrollArea>
                        </div>
                        <div
                          role="group"
                          aria-label={gt`${{ additions: selectedInsertions }} additions, ${{ deletions: selectedDeletions }} deletions`}
                          className="flex justify-end font-mono"
                        >
                          <span aria-hidden="true" className="text-diff-addition">
                            +{formatDiffCount(selectedInsertions)}
                          </span>
                          <span aria-hidden="true" className="text-muted-foreground">
                            {" "}
                            /{" "}
                          </span>
                          <span aria-hidden="true" className="text-diff-deletion">
                            -{formatDiffCount(selectedDeletions)}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
                <div className="space-y-1">
                  <p className="text-sm font-medium">
                    <T>Commit message (optional)</T>
                  </p>
                  <Textarea
                    dir="auto"
                    value={dialogCommitMessage}
                    onChange={(event) => setDialogCommitMessage(event.target.value)}
                    placeholder={gt`Leave empty to auto-generate`}
                    size="sm"
                  />
                </div>
                <label className="flex flex-col gap-2 text-sm font-medium">
                  Additional context (optional)
                  <Textarea
                    value={dialogInstructions}
                    maxLength={10_000}
                    onChange={(event) => setDialogInstructions(event.target.value)}
                    placeholder="Guidance for the generated commit message"
                    size="sm"
                  />
                </label>
              </DialogPanel>
              <DialogFooter variant="bare">
                <Button variant="outline" size="sm" onClick={closeCommitDialog}>
                  <T>Cancel</T>
                </Button>
                {isDefaultRef ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={
                      !canWriteSourceControl ||
                      noneSelected ||
                      (!createFeatureBranchOnMain && !canChangeThreadBranch)
                    }
                    onClick={() => runDialogAction(!createFeatureBranchOnMain)}
                  >
                    {createFeatureBranchOnMain
                      ? gt`Commit on current branch`
                      : gt`Create feature branch & commit`}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  disabled={
                    !canWriteSourceControl ||
                    (isDefaultRef && createFeatureBranchOnMain && !canCreateFeatureBranch) ||
                    noneSelected
                  }
                  onClick={() => runDialogAction(isDefaultRef && createFeatureBranchOnMain)}
                >
                  <T>Commit</T>
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogPopup>
      </Dialog>

      {contextAction ? (
        <GitActionContextDialog
          key={successScopeKey + contextAction.id}
          label={contextAction.label}
          onClose={() => setContextAction(null)}
          onRun={(instructions) => runMenuItem(contextAction, instructions)}
          {...(isDefaultRef &&
          (contextAction.id === "pr" || (contextAction.id === "push" && createFeatureBranchOnMain))
            ? {
                currentBranchAction: {
                  label: gitStatusForActions?.hasWorkingTreeChanges
                    ? "Commit & push on current branch"
                    : "Push on current branch",
                  ...(contextAction.id === "pr"
                    ? {
                        description: `Creating a ${changeRequestTerminology.shortLabel} requires a feature branch. The current-branch action skips ${changeRequestTerminology.shortLabel} creation.`,
                      }
                    : {}),
                  onRun: (instructions: string) => {
                    void runGitActionWithToast({
                      action: gitStatusForActions?.hasWorkingTreeChanges ? "commit_push" : "push",
                      featureBranch: false,
                      ...(instructions ? { instructions } : {}),
                      skipDefaultBranchPrompt: true,
                    });
                  },
                },
              }
            : {})}
        />
      ) : null}
      {regenerateSelection !== null ? (
        <RegeneratePullRequestsDialog
          key={regenerateScopeKey}
          candidates={regenerateSelection.candidates}
          shortLabel={changeRequestTerminology.shortLabel}
          canRegenerate={canRegenerateDescription}
          onRegenerate={runRegenerateDescriptions}
          onClose={() => setRegenerateSelection(null)}
        />
      ) : null}
      {isRewriteCommitsDialogOpen && gitCwd ? (
        <RewriteCommitsDialog
          key={JSON.stringify([activeEnvironmentId, gitCwd, owner?.threadId])}
          environmentId={activeEnvironmentId}
          cwd={gitCwd}
          workflow={
            activeThreadRef && owner?.threadId
              ? {
                  threadRef: activeThreadRef,
                  cwd: gitCwd,
                  hasChanges: gitStatusForActions?.hasWorkingTreeChanges ?? false,
                  isDefaultRef,
                  branch: gitStatusForActions?.refName ?? null,
                  onClose: () => setIsRewriteCommitsDialogOpen(false),
                }
              : null
          }
          onClose={() => setIsRewriteCommitsDialogOpen(false)}
        />
      ) : null}
      {/* Its discovery query should stop when the Git actions row that opens it is hidden. */}
      {showActions ? (
        <PublishRepositoryDialog
          open={isPublishDialogOpen}
          onOpenChange={setIsPublishDialogOpen}
          environmentId={activeEnvironmentId}
          threadRef={activeThreadRef}
          gitCwd={gitCwd}
          offeredProviders={serverConfig?.settings.offeredSourceControlProviders}
        />
      ) : null}

      <Dialog
        open={forcePushAction !== null}
        onOpenChange={(open) => {
          if (!open) setForcePushAction(null);
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>Force push with lease?</T>
            </DialogTitle>
            <DialogDescription>
              {forcePushAction?.stackConflict ??
                (forcePushBranches.length > 1
                  ? gt`The local and upstream histories have diverged, so a regular push cannot update these branches.`
                  : gt`The local and upstream histories have diverged, so a regular push cannot update this branch.`)}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="divide-y divide-border rounded-xl bg-zinc-25 px-3 text-sm ring-1 ring-black/5 dark:bg-white/[0.035] dark:ring-white/5">
              {(forcePushBranches.length > 0
                ? forcePushBranches
                : [{ branch: gitStatusForActions?.refName ?? "(detached HEAD)" }]
              ).map((branch) => (
                <dl
                  key={branch.branch}
                  className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 py-3"
                >
                  <dt className="text-muted-foreground">
                    <T>Branch</T>
                  </dt>
                  <dd className="break-all font-medium">{branch.branch}</dd>
                  {isDefaultRef && branch.branch === gitStatusForActions?.refName ? (
                    <>
                      <dt />
                      <dd className="text-warning">
                        <T>Warning: default branch</T>
                      </dd>
                    </>
                  ) : null}
                  {"aheadCount" in branch ? (
                    <>
                      <dt className="text-muted-foreground">
                        <T>Commits</T>
                      </dt>
                      <dd>
                        <T>
                          <Var>{branch.aheadCount}</Var> local, <Var>{branch.behindCount}</Var>{" "}
                          upstream
                        </T>
                      </dd>
                    </>
                  ) : null}
                </dl>
              ))}
            </div>
            <div className="flex gap-2 rounded-lg border border-warning/25 bg-warning/8 p-3 text-sm">
              <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
              <p>
                {forcePushesStack ? (
                  <T>
                    Force pushing rewrites remote history for the stack through this branch.
                    Publication stops if a remote branch changes again.
                  </T>
                ) : (
                  <>
                    {forcePushAction?.action === "commit_push"
                      ? gt`This commits pending changes and rewrites the upstream branch.`
                      : gt`This rewrites the upstream branch.`}{" "}
                    <T>
                      The lease prevents the push if it changed since this environment last fetched
                      it.
                    </T>
                  </>
                )}
              </p>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setForcePushAction(null)}>
              <T>Cancel</T>
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={!canWriteSourceControl || !canForcePushWithLease}
              onClick={() => {
                if (!forcePushAction) return;
                setForcePushAction(null);
                void runGitActionWithToast({
                  ...forcePushAction,
                  forceWithLease: true,
                  skipDefaultBranchPrompt: true,
                });
              }}
            >
              {forcePushAction?.action === "commit_push"
                ? gt`Commit & force push with lease`
                : gt`Force push with lease`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={pendingDefaultBranchAction !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDefaultBranchAction(null);
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {isPushOnlyDialog
                ? gt`Push commits`
                : (pendingDefaultBranchActionCopy?.title ?? gt`Run action on default branch?`)}
            </DialogTitle>
            <DialogDescription>
              {isPushOnlyDialog
                ? "Push existing commits on a new branch or the current branch."
                : pendingDefaultBranchActionCopy?.description}
            </DialogDescription>
            {featureBranchUnavailableReason && (
              <p className="text-xs text-muted-foreground">{featureBranchUnavailableReason}</p>
            )}
          </DialogHeader>
          {isPushOnlyDialog ? (
            <DialogPanel>
              <p className="text-sm">Branch: {pendingDefaultBranchAction?.branchName}</p>
              <p className="text-sm text-muted-foreground">
                {gitStatusForActions?.aheadCount ?? 0} outgoing{" "}
                {(gitStatusForActions?.aheadCount ?? 0) === 1 ? "commit" : "commits"}
              </p>
            </DialogPanel>
          ) : null}
          <DialogFooter variant="bare" className="sm:flex-wrap sm:items-center">
            <Button
              className="w-full sm:mr-auto sm:w-auto"
              variant="outline"
              size="sm"
              onClick={() => setPendingDefaultBranchAction(null)}
            >
              <T>Abort</T>
            </Button>
            <Button
              className="w-full max-w-full sm:w-auto"
              variant="outline"
              size="sm-multiline"
              onClick={() => continuePendingDefaultBranchAction(false)}
              disabled={!canWriteSourceControl}
            >
              {isPushOnlyDialog
                ? gt`Push on current branch`
                : (pendingDefaultBranchActionCopy?.continueLabel ?? gt`Continue`)}
            </Button>
            <Button
              className="w-full max-w-full sm:w-auto"
              size="sm-multiline"
              onClick={() => continuePendingDefaultBranchAction(true)}
              disabled={!canCreateFeatureBranch || featureBranchUnavailableReason !== null}
            >
              {isPushOnlyDialog ? gt`Push on new branch` : gt`Check out feature branch & continue`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

/** Git actions for a thread's own folder, whose branch the thread or its draft records. */
export default function ThreadGitActionsControl({
  gitCwd,
  name,
  activeThreadRef,
  draftId,
  ...view
}: ThreadGitActionsControlProps) {
  const updateThreadMetadata = useAtomCommand(
    threadEnvironment.updateMetadata,
    "thread branch metadata update",
  );
  const activeEnvironmentId = activeThreadRef?.environmentId ?? null;
  // Subscribed so a granted or revoked scope re-renders the control that reads it on demand.
  useEnvironmentScope(activeEnvironmentId, AuthOrchestrationOperateScope);
  const activeServerThreadShell = useQuietThreadShell(activeThreadRef);
  const draftTarget = draftId ?? activeThreadRef;
  const activeDraftThread = useComposerDraftStore((store) =>
    draftTarget ? store.getDraftThread(draftTarget) : null,
  );
  const activeServerThreadProjection = useQuietThreadProjection(
    activeServerThreadShell !== null || activeDraftThread !== null ? null : activeThreadRef,
  );
  const activeServerThread =
    activeServerThreadShell ?? activeServerThreadProjection?.projection.thread ?? null;
  const isLocalDraftThread = activeDraftThread !== null && activeServerThread === null;
  const threadRefreshKey = draftId ?? activeThreadRef?.threadId ?? null;
  const refreshDraftVcsStatus = useAtomCommand(vcsEnvironment.refreshStatus, {
    reportFailure: false,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- switching threads must refresh shared cached Git status after external checkouts
  useEffect(() => {
    if (threadRefreshKey !== null) {
      requestVcsStatusRefresh(refreshDraftVcsStatus, activeEnvironmentId, gitCwd);
    }
  }, [activeEnvironmentId, threadRefreshKey, gitCwd, refreshDraftVcsStatus]);

  const changesBaseRef = useDiffPanelStore((state) =>
    selectThreadBranchBaseRef(state, activeThreadRef),
  );
  const sourceControlScope = { environmentId: activeEnvironmentId, cwd: gitCwd };
  // The same subscription the control below holds, so this adds no read of its own.
  const { data: gitStatus } = useEnvironmentQuery(
    activeEnvironmentId !== null && gitCwd !== null
      ? vcsEnvironment.status({ environmentId: activeEnvironmentId, input: { cwd: gitCwd } })
      : null,
  );
  const isGitActionRunning = useSourceControlActionRunning(
    sourceControlScope,
    RUNNING_SOURCE_CONTROL_ACTIONS,
  );

  const persistThreadBranchSync = (branch: string | null, manualSelection = false) => {
    if (!activeThreadRef) {
      return;
    }

    if (activeServerThread) {
      if (
        !readEnvironmentScope(activeThreadRef.environmentId, AuthOrchestrationOperateScope) ||
        activeServerThread.branch === branch
      ) {
        return;
      }

      void updateThreadMetadata({
        environmentId: activeThreadRef.environmentId,
        input: {
          threadId: activeThreadRef.threadId,
          ...resolveThreadBranchMetadataPatch(branch, activeServerThread.branch),
        },
      });

      return;
    }

    if (!draftTarget || !activeDraftThread || activeDraftThread.branch === branch) {
      return;
    }

    const drafts = useComposerDraftStore.getState();
    const draft = drafts.getDraftThread(draftTarget);
    if (
      !draft ||
      draft.promotedTo ||
      draft.environmentId !== activeDraftThread.environmentId ||
      draft.projectId !== activeDraftThread.projectId ||
      draft.envMode !== activeDraftThread.envMode ||
      draft.worktreePath !== activeDraftThread.worktreePath ||
      draft.branch !== activeDraftThread.branch
    ) {
      return;
    }

    drafts.setDraftThreadContext(draftTarget, {
      branch,
      environmentSelection: manualSelection
        ? "manual"
        : (draft.environmentSelection ?? (draft.branch ? "manual" : "auto")),
    });
  };
  const persistLiveThreadBranch = useEffectEvent((branch: string | null) => {
    persistThreadBranchSync(branch);
  });

  const isSelectingWorktreeBase =
    !activeServerThread &&
    activeDraftThread?.envMode === "worktree" &&
    activeDraftThread.worktreePath === null;

  // Until a clone finishes, the status names an unborn HEAD that the repository may never have.
  const activeProjectClone = useProjectClone(
    activeDraftThread
      ? scopeProjectRef(activeDraftThread.environmentId, activeDraftThread.projectId)
      : null,
  );
  const isProjectCloning = activeProjectClone !== null && activeProjectClone.phase !== "done";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the draft thread branch when the live git status subscription reports a different branch
  useEffect(() => {
    if (isGitActionRunning || isSelectingWorktreeBase || activeServerThread || isProjectCloning) {
      return;
    }

    const branchUpdate = resolveLiveThreadBranchUpdate({
      threadBranch: activeDraftThread?.branch ?? null,
      gitStatus,
    });
    if (!branchUpdate) {
      return;
    }

    persistLiveThreadBranch(branchUpdate.branch);
  }, [
    activeServerThread,
    activeDraftThread?.branch,
    gitStatus,
    isGitActionRunning,
    isProjectCloning,
    isSelectingWorktreeBase,
  ]);

  return (
    <GitActionsControl
      {...view}
      target={gitCwd === null ? null : { key: gitCwd, cwd: gitCwd, name }}
      threadRef={activeThreadRef}
      owner={
        activeServerThread
          ? { threadId: activeServerThread.id, projectId: activeServerThread.projectId }
          : activeDraftThread
            ? { projectId: activeDraftThread.projectId }
            : undefined
      }
      branchFollower={{
        canFollow: () =>
          isLocalDraftThread ||
          (activeEnvironmentId !== null &&
            readEnvironmentScope(activeEnvironmentId, AuthOrchestrationOperateScope)),
        follow: (branch) => persistThreadBranchSync(branch, true),
      }}
      quietUntilWork={draftId !== undefined || activeServerThreadShell?.latestRun === null}
      changesBaseRef={changesBaseRef}
    />
  );
}
