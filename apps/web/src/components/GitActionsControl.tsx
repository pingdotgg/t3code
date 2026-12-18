import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import type { ThreadRepositoryTarget } from "@t3tools/contracts";
import { useUiTranslation } from "../hooks/useUiTranslation";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { sourceControlInstallHintText } from "@t3tools/client-runtime/contract-labels";
import { mSource, msg, T, useGT, useMessages, Var, select } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import { changeRequestTermKind } from "./pullRequest/changeRequestTerm";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { isMeituanServiceEnabled } from "@t3tools/contracts";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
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
import { memo, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { useDeadlinePassed } from "../hooks/useDeadline";
import { useNowSecond } from "../hooks/useNowSecond";
import { flushSync } from "react-dom";
import {
  CheckIcon,
  ChevronDownIcon,
  CloudDownloadIcon,
  CloudUploadIcon,
  FileDiffIcon,
  GitBranchPlusIcon,
  GitCommitIcon,
  InfoIcon,
  LockIcon,
  GlobeIcon,
} from "lucide-react";
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { PullRequestGlyph } from "./pullRequest/pullRequestIcons";
import { RadioGroup } from "~/components/ui/radio-group";
import { Spinner } from "~/components/ui/spinner";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { isSensitiveBranchName } from "~/privacy/privacyMode";
import {
  buildMenuItems,
  formatGitActionElapsed,
  GIT_ACTION_SUCCESS_VISIBLE_MS,
  hasUsableGitMenuContent,
  type GitActionProgressPresentation,
  type GitActionIconName,
  type GitActionMenuItem,
  type GitQuickAction,
  type DefaultBranchConfirmableAction,
  requiresDefaultBranchConfirmation,
  resolveChangesTotals,
  resolveDefaultBranchActionDialogCopy,
  resolveFeatureBranchUnavailableReason,
  resolveGitActionProgressPresentation,
  resolveGitActionResultToastTiming,
  resolveLiveThreadBranchUpdate,
  getMenuActionDisabledReason,
  resolveThreadBranchMetadataPatch,
  resolveQuickAction,
  resolveThreadBranchUpdate,
} from "./GitActionsControl.logic";
import { toBranchActionErrorMessage } from "./BranchToolbar.logic";
import { WizardPopup, WizardHeader, WizardSteps, WizardPanel, WizardFooter } from "./ui/wizard";
import { StartTruncatedPath } from "./StartTruncatedPath";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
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
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Textarea } from "~/components/ui/textarea";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useOpenInPreferredEditor } from "~/editorPreferences";
import {
  useGitStackedAction,
  useSourceControlActionRunning,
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
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsActionManager, vcsEnvironment, vcsStatusRevalidation } from "~/state/vcs";
import { randomUUID } from "~/lib/utils";
import { joinDiffFilePath } from "~/diffFileActions";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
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

interface GitActionsViewProps {
  inlinePart?: "changes" | "actions";
  compact?: boolean;
  showActions?: boolean;
  showChanges?: boolean;
  onOpenChanges?: () => void;
  workspaceMutationId?: string | null;
}

interface GitActionsControlProps extends GitActionsViewProps {
  repositoryTarget?: ThreadRepositoryTarget;
  target: GitActionsTarget | null;
  /** Picks the environment and where toasts and links open. */
  threadRef: ScopedThreadRef | null;
  /** The work the actions belong to: its settings apply, and a created pull request links to it. */
  owner?: { readonly threadId?: ThreadId; readonly projectId?: ProjectId };
  /** Absent when no thread's branch follows this folder; a new branch then needs no thread. */
  branchFollower?: GitActionsBranchFollower;
  /** Hides the action and changes rows until there is something to commit, push, or review. */
  quietUntilWork?: boolean;
  /** The ref the Changes row compares against, when the viewer picked one. */
  changesBaseRef?: string | null;
}

interface ThreadGitActionsControlProps extends GitActionsViewProps {
  repositoryTarget?: ThreadRepositoryTarget;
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
  onConfirmed?: () => void;
  filePaths?: string[];
}

interface RunGitActionWithToastInput {
  action: GitStackedAction;
  commitMessage?: string;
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
const RUNNING_SOURCE_CONTROL_ACTIONS = ["runStackedAction", "pull", "publishRepository"] as const;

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
  "Review and confirm your commit. Leave the message blank to auto-generate one.",
);

function GitActionItemIcon({
  icon,
  SourceControlIcon,
}: {
  icon: GitActionIconName;
  SourceControlIcon: ReturnType<typeof getSourceControlPresentation>["Icon"];
}) {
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
  if (quickAction.kind === "open_publish") return <CloudUploadIcon className={className} />;
  if (quickAction.kind === "run_pull") return <CloudDownloadIcon className={className} />;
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

function GitActionElapsedTime({
  startedAtMs,
  className,
}: {
  startedAtMs: number | null;
  className?: string;
}) {
  return startedAtMs === null ? null : (
    <RunningGitActionElapsedTime startedAtMs={startedAtMs} className={className} />
  );
}

function RunningGitActionElapsedTime({
  startedAtMs,
  className,
}: {
  startedAtMs: number;
  className: string | undefined;
}) {
  const messages = useMessages();
  const nowMs = useNowSecond();
  const elapsed = formatGitActionElapsed(startedAtMs, nowMs, messages);
  if (!elapsed) {
    return null;
  }

  return (
    <p aria-live="off" className={className}>
      {elapsed}
    </p>
  );
}

function GitActionProgressButtonContent({
  progress,
  id,
}: {
  progress: GitActionProgressPresentation;
  id: string;
}) {
  const hasOutput = progress.output !== null;

  return (
    <div
      id={id}
      aria-atomic="false"
      aria-live="polite"
      className={cn(
        "grid min-w-0 flex-1 items-center",
        "grid-cols-[auto_minmax(0,1fr)_auto] grid-rows-[1.125rem] gap-x-3",
      )}
      role="status"
    >
      <Spinner aria-hidden="true" className="row-start-1 -mx-0.5 shrink-0" />
      <p className={cn("row-start-1 min-w-0 truncate text-left", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
        {progress.status}
      </p>
      <GitActionElapsedTime
        startedAtMs={progress.startedAtMs}
        className="col-start-3 row-start-1 text-2xs font-normal tabular-nums text-muted-foreground"
      />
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

export function PublishRepositoryDialog(props: PublishRepositoryDialogProps) {
  const t = useUiTranslation();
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
      const result = await publishRepositoryAction.run({
        provider: publishProvider,
        repository: publishRepository.trim(),
        visibility: publishVisibility,
        ...(definitionPublishHost === null && publishHost ? { expectedHost: publishHost } : {}),
        remoteName: publishRemoteName.trim() || "origin",
        protocol: publishProtocol,
      });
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
          title={t("Publish repository")}
          description={t("Pick where to host it, then point us at a repo to push to.")}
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
              {t("Provider")}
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
                        {t(option.label)}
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
                            {t("Setup Required")}
                          </Button>
                        }
                        label={
                          readiness.hint ??
                          gt`Open Settings -> Source control & issues to configure this provider.`
                        }
                        side="top"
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
                      {t(option.label)}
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
                {t("Repository")}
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
                {t("Visibility")}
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
                    label: t("Private"),
                    description: t("Only invited people"),
                    Icon: LockIcon,
                  },
                  {
                    value: "public" as const,
                    label: t("Public"),
                    description: t("Anyone on the web"),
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
                          {t(option.label)}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {t(option.description)}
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
                {t("Advanced")}
              </button>
              {publishAdvancedOpen ? (
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1.5" htmlFor="publish-remote-name">
                    <span className="text-xs font-medium text-foreground">{t("Remote")}</span>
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
                      {t("Protocol")}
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
                <p className="font-medium">{t("Publish failed")}</p>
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
                      ? t("Repository published")
                      : t("Repository created")}
                  </h3>
                  <p className="max-w-xs text-pretty text-xs text-muted-foreground">
                    {publishResult.status === "pushed"
                      ? t("{branch} is now live on {name}.", {
                          branch: publishResult.branch,
                          name: publishedProvider.label,
                        })
                      : t(
                          'Remote "{name}" is set up. Make a commit and push it to share your code.',
                          { name: publishResult.remoteName },
                        )}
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
                  {t("Open on {name}", { name: publishedProvider.label })}
                </Button>
              </>
            ) : (
              <div className="rounded-md border border-input bg-background px-3 py-2 text-xs text-muted-foreground dark:border-transparent dark:bg-white/[0.035]">
                {t("Publish result unavailable.")}
              </div>
            )}
          </div>
        </WizardPanel>

        <WizardFooter>
          {publishWizardStep === 2 ? (
            <Button onClick={() => handleOpenChange(false)}>{t("Done")}</Button>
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
                {publishWizardStep === 0 ? t("Cancel") : t("Back")}
              </Button>
              {publishWizardStep < 1 ? (
                <Button
                  disabled={!hasReadyPublishProvider || !selectedPublishProviderReadiness.ready}
                  onClick={() => {
                    flushSync(() => setPublishWizardStep((step) => Math.min(1, step + 1)));
                    repositoryInputRef.current?.focus();
                  }}
                >
                  {t("Next")}
                </Button>
              ) : (
                <Button disabled={!canSubmitPublishRepository} onClick={submitPublishRepository}>
                  {publishRepositoryAction.isPending ? (
                    <>
                      <Spinner size="sm" aria-hidden />
                      {t("Publishing...")}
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

function useGitChanges(
  activeEnvironmentId: ScopedThreadRef["environmentId"] | null,
  gitCwd: string | null,
  gitStatusForActions: VcsStatusResult | null,
  showChanges: boolean,
  changesBaseRef: string | null,
  workspaceMutationId: string | null,
) {
  const gt = useGT();
  const messages = useMessages();
  const isRepo = gitStatusForActions?.isRepo ?? true;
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
  const changesBaseRefSensitive = isSensitiveBranchName(resolvedChangesTotals?.baseRef);
  const changesBaseLabel = resolvedChangesTotals
    ? resolvedChangesTotals.baseRef === null
      ? gt`Uncommitted`
      : gt`vs ${{ ref: resolvedChangesTotals.baseRef }}`
    : null;
  return { changesTotals, changesBreakdown, changesBaseRefSensitive, changesBaseLabel };
}

function InlineGitChanges({
  gitCwd,
  threadRef,
  repositoryTarget,
  changesBaseRef,
  workspaceMutationId = null,
  onOpenChanges,
  showChanges = true,
}: GitActionsViewProps & {
  gitCwd: string | null;
  threadRef: ScopedThreadRef | null;
  repositoryTarget?: ThreadRepositoryTarget;
  changesBaseRef?: string | null;
}) {
  const gt = useGT();
  const t = useUiTranslation();
  const formatCount = new Intl.NumberFormat(useFormattingLocale()).format;
  const environmentId = threadRef?.environmentId ?? null;
  const selectedBase = useDiffPanelStore((state) =>
    selectThreadBranchBaseRef(state, threadRef, repositoryTarget?.resourceId),
  );
  const { data: status } = useEnvironmentQuery(
    showChanges && environmentId && gitCwd
      ? vcsEnvironment.status({ environmentId, input: { cwd: gitCwd } })
      : null,
  );
  const { changesTotals, changesBaseRefSensitive, changesBaseLabel } = useGitChanges(
    environmentId,
    gitCwd,
    status,
    showChanges,
    changesBaseRef === undefined ? selectedBase : changesBaseRef,
    workspaceMutationId,
  );
  if (!status?.isRepo) return null;
  const { insertions, deletions } = changesTotals;
  return (
    <SharedTooltipTrigger
      label={
        <span data-privacy={changesBaseRefSensitive ? "title" : undefined}>{changesBaseLabel}</span>
      }
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          disabled={!onOpenChanges}
          aria-label={`${t("Changes")} ${gt`${{ additions: insertions }} additions, ${{ deletions }} deletions`}`}
          onClick={onOpenChanges}
        />
      }
    >
      {insertions || deletions ? (
        <span className="flex gap-1 font-mono tabular-nums">
          <span className="text-diff-addition-foreground">+{formatCount(insertions)}</span>
          <span className="text-diff-deletion-foreground">−{formatCount(deletions)}</span>
        </span>
      ) : (
        t("No changes")
      )}
    </SharedTooltipTrigger>
  );
}

// Local state belongs to one checkout; a new key drops it when the target changes.
export const GitActionsControl = memo(function GitActionsControl(props: GitActionsControlProps) {
  const checkoutKey = JSON.stringify([
    props.threadRef?.environmentId ?? null,
    props.target?.key ?? null,
    props.target?.cwd ?? null,
    props.repositoryTarget ?? null,
  ]);
  if (props.inlinePart === "changes") {
    return <InlineGitChanges {...props} gitCwd={props.target?.cwd ?? null} />;
  }
  return <CheckoutGitActionsControl key={checkoutKey} {...props} />;
});

function CheckoutGitActionsControl({
  target,
  threadRef: activeThreadRef,
  owner,
  branchFollower,
  quietUntilWork = false,
  changesBaseRef = null,
  repositoryTarget: requestedRepositoryTarget,
  compact = false,
  inlinePart,
  showActions = true,
  showChanges = true,
  onOpenChanges,
  workspaceMutationId = null,
}: GitActionsControlProps) {
  const gt = useGT();
  const formatDiffCount = new Intl.NumberFormat(useFormattingLocale()).format;
  const messages = useMessages();
  const progressLabelId = useId();
  const t = useUiTranslation();
  const requestedGitCwd = target?.cwd ?? null;
  const panelAnchorRef = useRef<HTMLDivElement | null>(null);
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
  const activeServerThreadShell = useQuietThreadShell(activeThreadRef);
  const activeServerThreadProjection = useQuietThreadProjection(
    activeServerThreadShell === null ? activeThreadRef : null,
  );
  const activeServerThread =
    activeServerThreadShell ?? activeServerThreadProjection?.projection.thread ?? null;
  const scopedResource = activeServerThread?.workspace?.resources.find(
    (resource) =>
      requestedGitCwd !== null &&
      workspaceRelativeFilePath(requestedGitCwd, resource.checkoutRoot) !== null,
  );
  const gitCwd = scopedResource?.checkoutRoot ?? requestedGitCwd;
  const repositoryTarget =
    requestedRepositoryTarget ??
    (scopedResource && activeServerThread?.workspace && activeThreadRef
      ? {
          threadId: activeThreadRef.threadId,
          workspaceRevisionId: activeServerThread.workspace.id,
          resourceId: scopedResource.id,
        }
      : undefined);
  const canCreateFeatureBranch = canWriteSourceControl && (branchFollower?.canFollow() ?? true);
  const [isCommitDialogOpen, setIsCommitDialogOpen] = useState(false);
  const [dialogCommitMessage, setDialogCommitMessage] = useState("");
  const [excludedFiles, setExcludedFiles] = useState<ReadonlySet<string>>(new Set());
  const [isEditingFiles, setIsEditingFiles] = useState(false);
  const [isPublishDialogOpen, setIsPublishDialogOpen] = useState(false);
  const [inlineSuccess, setInlineSuccess] = useState<InlineGitActionSuccess | null>(null);
  const [pendingDefaultBranchAction, setPendingDefaultBranchAction] =
    useState<PendingDefaultBranchAction | null>(null);
  const sourceControlScope = {
    environmentId: activeEnvironmentId,
    cwd: gitCwd,
    ...(repositoryTarget === undefined ? {} : { repositoryTarget }),
  };
  const vcsActionState = useAtomValue(vcsActionManager.stateAtom(sourceControlScope));
  const inlineSuccessExpired = useDeadlinePassed(inlineSuccess?.expiresAtMs ?? null);
  const visibleInlineSuccess = inlineSuccessExpired ? null : inlineSuccess;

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
  const { data: gitStatus, error: gitStatusError } = gitStatusQuery;
  const sourceControlPresentation = getSourceControlPresentation(gitStatus?.sourceControlProvider);
  const changeRequestTerminology = sourceControlPresentation.terminology;
  const SourceControlIcon = sourceControlPresentation.Icon;
  const isRepo = gitStatus?.isRepo ?? true;
  const hasPrimaryRemote = gitStatus?.hasPrimaryRemote ?? false;
  const gitStatusForActions = gitStatus;
  const { changesTotals, changesBreakdown, changesBaseRefSensitive, changesBaseLabel } =
    useGitChanges(
      activeEnvironmentId,
      gitCwd,
      gitStatus,
      showChanges && !inlinePart,
      changesBaseRef,
      workspaceMutationId,
    );
  const openLink = useOpenLink(activeThreadRef);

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
  const allFiles =
    hasCurrentCommitFiles && commitFilesStatus !== null ? commitFilesStatus.workingTree.files : [];
  // Changed-file paths are repository-relative, so they must resolve against
  // the worktree root from the same status snapshot, not the project cwd.
  const workingTreeRoot = commitFilesStatus?.workingTree.rootPath ?? null;
  const selectionScope = JSON.stringify([
    activeEnvironmentId,
    gitCwd,
    repositoryTarget,
    workingTreeRoot,
  ]);
  const [previousSelectionScope, setPreviousSelectionScope] = useState(selectionScope);
  const [selectionBranch, setSelectionBranch] = useState(commitFilesStatus?.refName ?? null);
  const [preserveBranchSwitchExclusions, setPreserveBranchSwitchExclusions] = useState<{
    readonly scope: string;
    readonly fromRefName: string | null;
    readonly toRefName?: string | null;
  } | null>(null);
  if (commitFilesStatus && previousSelectionScope !== selectionScope) {
    setPreviousSelectionScope(selectionScope);
    setSelectionBranch(commitFilesStatus.refName);
    setPreserveBranchSwitchExclusions(null);
    setExcludedFiles(new Set());
    setDialogCommitMessage("");
    setIsCommitDialogOpen(false);
    setIsEditingFiles(false);
  } else if (
    !isAwaitingBranchCommitFiles &&
    commitFilesStatus &&
    selectionBranch !== commitFilesStatus.refName
  ) {
    setSelectionBranch(commitFilesStatus.refName);
    // A feature-branch action may switch branches before the commit fails. Keep
    // exclusions once for that retry, but reset on any other branch switch.
    const keepForFeatureBranchRetry =
      preserveBranchSwitchExclusions !== null &&
      preserveBranchSwitchExclusions.scope === selectionScope &&
      preserveBranchSwitchExclusions.fromRefName === selectionBranch &&
      (preserveBranchSwitchExclusions.toRefName === undefined ||
        preserveBranchSwitchExclusions.toRefName === commitFilesStatus.refName);
    setPreserveBranchSwitchExclusions(null);
    if (!keepForFeatureBranchRetry) {
      setExcludedFiles(new Set());
    }
  }
  // A stash can temporarily hide excluded paths. Only current files affect the commit.
  const selectedFiles = allFiles.filter((f) => !excludedFiles.has(f.path));
  const allSelected = selectedFiles.length === allFiles.length;
  const noneSelected = selectedFiles.length === 0;
  const selectedInsertions = selectedFiles.reduce((sum, f) => sum + f.insertions, 0);
  const selectedDeletions = selectedFiles.reduce((sum, f) => sum + f.deletions, 0);

  const initAction = useVcsInitAction(sourceControlScope);
  const runImmediateGitAction = useGitStackedAction(sourceControlScope);
  const pullAction = useVcsPullAction(sourceControlScope);
  const isGitActionRunning = useSourceControlActionRunning(
    sourceControlScope,
    RUNNING_SOURCE_CONTROL_ACTIONS,
  );
  const isDefaultRef = gitStatusForActions?.isDefaultRef ?? false;
  const pullRequestsEnabled =
    gitStatusForActions?.sourceControlProvider?.kind !== "meituan" ||
    isMeituanServiceEnabled(serverConfig?.settings, "sourceControl");

  const gitActionMenuItems = buildMenuItems(
    gitStatusForActions,
    isGitActionRunning,
    hasPrimaryRemote,
    pullRequestsEnabled,
    messages,
  );
  const quickAction = resolveQuickAction(
    gitStatusForActions,
    isGitActionRunning,
    isDefaultRef,
    hasPrimaryRemote,
    pullRequestsEnabled,
    messages,
  );
  const quickActionDisabledReason = !canWriteSourceControl
    ? gt`This connection cannot change source control.`
    : quickAction.disabled
      ? (quickAction.hint ?? gt`This action is currently unavailable.`)
      : null;
  const gitActionProgress = resolveGitActionProgressPresentation(vcsActionState, messages);
  // A fresh draft or a thread with no turns hides commit, push, and diff rows until there is work.
  const quietEmptyDraft =
    quietUntilWork &&
    gitActionProgress === null &&
    !gitStatusError &&
    quickAction.disabled &&
    !changesTotals.insertions &&
    !changesTotals.deletions;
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
  // Keep enabled until live status loads; the server rejects stale requests.
  const featureBranchUnavailableReason = pendingDefaultBranchAction
    ? resolveFeatureBranchUnavailableReason(
        {
          action: pendingDefaultBranchAction.action,
          branchName: pendingDefaultBranchAction.branchName,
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
    action,
    commitMessage,
    onConfirmed,
    skipDefaultBranchPrompt = false,
    expectedBranch,
    statusOverride,
    featureBranch = false,
    filePaths,
  }: RunGitActionWithToastInput) {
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
        ...(onConfirmed ? { onConfirmed } : {}),
        ...(filePaths ? { filePaths } : {}),
      });
      return false;
    }
    onConfirmed?.();
    setInlineSuccess(null);

    const scopedToastData = threadToastData ? { ...threadToastData } : undefined;
    const actionId = randomUUID();
    const pendingBranchSwitch =
      featureBranch && includesCommit && excludedFiles.size > 0
        ? { scope: selectionScope, fromRefName: actionBranch }
        : null;
    setPreserveBranchSwitchExclusions(pendingBranchSwitch);
    let createdBranch: string | undefined;

    const result = await runImmediateGitAction.run({
      actionId,
      action,
      ...(commitMessage ? { commitMessage } : {}),
      ...(featureBranch ? { featureBranch } : {}),
      ...(expectedBranch !== undefined ? { expectedBranch } : {}),
      ...(filePaths ? { filePaths } : {}),
      ...(owner?.threadId ? { threadId: owner.threadId } : {}),
      ...(owner?.projectId ? { projectId: owner.projectId } : {}),
      onProgress: (event) => {
        if (event.kind === "action_failed") createdBranch = event.createdBranch;
      },
    });

    if (result._tag === "Failure") {
      if (pendingBranchSwitch && gitCwd !== null) {
        // Older hosts omit createdBranch on failure; read the exact checkout as a fallback.
        const refreshed =
          createdBranch === undefined
            ? await refreshVcsStatus({
                environmentId: activeEnvironmentId,
                input: { cwd: gitCwd, localOnly: true },
              })
            : null;
        const leftOn =
          createdBranch ??
          (refreshed?._tag === "Success" && !("omitted" in refreshed.value)
            ? refreshed.value.refName
            : null);
        setPreserveBranchSwitchExclusions((current) =>
          current !== pendingBranchSwitch
            ? current
            : leftOn !== null && leftOn !== actionBranch
              ? { ...pendingBranchSwitch, toRefName: leftOn }
              : null,
        );
      }
      if (isAtomCommandInterrupted(result)) {
        return false;
      }

      const error = squashAtomCommandFailure(result);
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
    setPreserveBranchSwitchExclusions(null);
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
    const { action, branchName, commitMessage, onConfirmed, filePaths } =
      pendingDefaultBranchAction;
    setPendingDefaultBranchAction(null);
    void runGitActionWithToast({
      action,
      ...(commitMessage ? { commitMessage } : {}),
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
    setIsEditingFiles(false);

    const committed = await runGitActionWithToast({
      action: "commit",
      ...(commitMessage ? { commitMessage } : {}),
      ...(!allSelected ? { filePaths: selectedFiles.map((f) => f.path) } : {}),
      ...(commitFilesStatus?.refName ? { expectedBranch: commitFilesStatus.refName } : {}),
      statusOverride: commitFilesStatus,
      featureBranch,
      skipDefaultBranchPrompt: featureBranch,
    });
    if (!committed && commitMessage) {
      // Keep a typed message for the retry unless the user already started a new one.
      setDialogCommitMessage((current) => current || commitMessage);
    }
  };

  const runQuickAction = () => {
    if (quickAction.kind === "open_publish") {
      setIsPublishDialogOpen(true);
      return;
    }
    if (quickAction.kind === "run_pull") {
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
    if (quickAction.kind === "show_hint") {
      toastManager.add({
        type: "info",
        title: quickAction.label,
        description: quickAction.hint,
        data: threadToastData,
      });
      return;
    }
    if (quickAction.action) {
      void runGitActionWithToast({ action: quickAction.action });
    }
  };

  const openDialogForMenuItem = (item: GitActionMenuItem) => {
    if (item.disabled) return;
    if (item.dialogAction === "push") {
      void runGitActionWithToast({ action: "push" });
      return;
    }
    if (item.dialogAction === "create_pr") {
      void runGitActionWithToast({ action: "create_pr" });
      return;
    }
    setIsEditingFiles(false);
    setIsCommitDialogOpen(true);
  };

  const openChangedFileInEditor = (filePath: string) => {
    if (workingTreeRoot === null) {
      toastManager.add({
        type: "error",
        title: t("Editor opening is unavailable."),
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
  const gitItems = (
    <>
      {gitActionMenuItems.map((item) => {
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
            <Popover key={`${item.id}-${t(item.label)}`}>
              <PopoverTrigger
                openOnHover
                nativeButton={false}
                render={<span className="block w-full cursor-not-allowed" />}
              >
                <MenuItem className="w-full" disabled>
                  <GitActionItemIcon icon={item.icon} SourceControlIcon={SourceControlIcon} />
                  <MenuItemLabel>{t(item.label)}</MenuItemLabel>
                </MenuItem>
              </PopoverTrigger>
              <PopoverPopup tooltipStyle side="left" align="center">
                {disabledReason}
              </PopoverPopup>
            </Popover>
          );
        }

        return (
          <MenuItem
            key={`${item.id}-${item.label}`}
            disabled={!canWriteSourceControl || item.disabled}
            onClick={() => {
              openDialogForMenuItem(item);
            }}
          >
            <GitActionItemIcon icon={item.icon} SourceControlIcon={SourceControlIcon} />
            <MenuItemLabel>{t(item.label)}</MenuItemLabel>
          </MenuItem>
        );
      })}
      {canPublishRepository ? (
        <MenuItem
          disabled={isGitActionRunning}
          onClick={() => {
            setIsPublishDialogOpen(true);
          }}
        >
          <CloudUploadIcon />
          <MenuItemLabel>{t("Publish repository...")}</MenuItemLabel>
        </MenuItem>
      ) : null}
      {isDetachedHead && (
        <p className="px-2 py-1.5 text-xs text-warning">
          {gt`Detached HEAD: create and check out a branch to enable push and ${select(
            { term: changeRequestTermKind(changeRequestTerminology) },
            {
              mr: "merge request",
              cr: "change request",
              other: "pull request",
            },
          )} actions.`}
        </p>
      )}
      {isCleanAndBehind && (
        <p className="px-2 py-1.5 text-xs text-warning">
          <T>Behind upstream. Pull/rebase first.</T>
        </p>
      )}
      {gitStatusError && <p className="px-2 py-1.5 text-xs text-destructive">{gitStatusError}</p>}
    </>
  );

  if (!gitCwd) return null;

  const openPr = pullRequestsEnabled && gitStatus?.pr?.state === "open" ? gitStatus.pr : null;
  const createPr = gitActionMenuItems.find(
    (item) => item.id === "pr" && (!item.disabled || quickAction.action === "commit_push_pr"),
  );
  const inlinePr = !openPr && canWriteSourceControl ? createPr : undefined;
  const showQuickAction =
    !quickActionDisabledReason &&
    (quickAction.kind === "run_pull" ||
      quickAction.action === "commit_push_pr" ||
      quickAction.action === "commit_push");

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
            {initAction.isPending ? t("Initializing...") : t("Initialize Git")}
          </span>
        </ThreadDetailsControl>
      ) : inlinePart === "actions" ? (
        <>
          {openPr ? (
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => void openLink(openPr.url).catch(() => undefined)}
            >
              <PullRequestGlyph.pullRequest aria-hidden />
              <span data-privacy="title">#{openPr.number}</span>
            </Button>
          ) : null}
          {gitActionProgress ? (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              disabled
              aria-label={gitActionProgress.status}
            >
              <Spinner />
            </Button>
          ) : hasGitMenuContent || showQuickAction ? (
            <Menu
              onOpenChange={(open) => {
                if (open) requestVcsStatusRefresh(refreshVcsStatus, activeEnvironmentId, gitCwd);
              }}
            >
              <MenuTrigger
                disabled={isGitActionRunning}
                aria-label={inlinePr ? undefined : gt`Git actions`}
                title={inlinePr ? undefined : gt`Git actions`}
                render={<Button size={inlinePr ? "xs" : "icon-xs"} variant="ghost-muted" />}
              >
                {openPr ? (
                  <ChevronDownIcon aria-hidden />
                ) : inlinePr ? (
                  <>
                    <PullRequestGlyph.pullRequest aria-hidden />
                    {t(inlinePr.label)}
                  </>
                ) : (
                  <GitCommitIcon aria-hidden />
                )}
              </MenuTrigger>
              <MenuPopup align="end">
                {showQuickAction ? (
                  <MenuItem onClick={runQuickAction}>
                    <GitQuickActionIcon
                      quickAction={quickAction}
                      SourceControlIcon={SourceControlIcon}
                    />
                    <MenuItemLabel>{t(quickAction.label)}</MenuItemLabel>
                  </MenuItem>
                ) : null}
                {gitItems}
              </MenuPopup>
            </Menu>
          ) : null}
        </>
      ) : quietEmptyDraft || (compact && !gitActionProgress && !visibleInlineSuccess) ? null : (
        <div
          role="group"
          aria-label={target ? gt`Git actions for ${{ name: target.name }}` : gt`Git actions`}
          ref={panelAnchorRef}
          onPointerEnter={hasGitMenuContent ? undefined : refreshStatusForEmptyMenu}
          onFocus={hasGitMenuContent ? undefined : refreshStatusForEmptyMenu}
          className={cn(
            "shrink-0",
            THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
            gitActionProgress && "bg-black/[0.035] dark:bg-white/[0.055]",
          )}
        >
          {gitActionProgress ? (
            <ThreadDetailsControl
              aria-labelledby={progressLabelId}
              part="primary"
              panel
              multiline
              disabled
              size="xs"
              variant="ghost"
            >
              <GitActionProgressButtonContent id={progressLabelId} progress={gitActionProgress} />
            </ThreadDetailsControl>
          ) : visibleInlineSuccess ? (
            <ThreadDetailsControl part="primary" multiline disabled size="xs" variant="ghost">
              <GitActionSuccessButtonContent success={visibleInlineSuccess} />
            </ThreadDetailsControl>
          ) : quickActionDisabledReason ? (
            <Popover>
              <PopoverTrigger
                openOnHover
                render={
                  <ThreadDetailsControl
                    aria-disabled="true"
                    part="primary"
                    panel
                    size="xs"
                    variant="ghost"
                  />
                }
              >
                <GitQuickActionIcon
                  quickAction={quickAction}
                  SourceControlIcon={SourceControlIcon}
                  className={THREAD_DETAILS_PANEL_ICON_CLASS}
                />
                <span
                  className={cn(
                    "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
                    cn("not-sr-only ml-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS),
                  )}
                >
                  {t(quickAction.label)}
                </span>
              </PopoverTrigger>
              <PopoverPopup tooltipStyle side="bottom" align="start">
                {quickActionDisabledReason}
              </PopoverPopup>
            </Popover>
          ) : (
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  data-toolbar-control=""
                  variant="ghost"
                  size="xs"
                  part="primary"
                  panel
                  disabled={!canWriteSourceControl || isGitActionRunning || quickAction.disabled}
                  onClick={runQuickAction}
                />
              }
              label={t(quickAction.label)}
            >
              <GitQuickActionIcon
                quickAction={quickAction}
                SourceControlIcon={SourceControlIcon}
                className={THREAD_DETAILS_PANEL_ICON_CLASS}
              />
              <span
                className={cn(
                  "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
                  cn("not-sr-only ml-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS),
                )}
              >
                {t(quickAction.label)}
              </span>
            </SharedTooltipTrigger>
          )}
          {!gitActionProgress ? (
            <>
              <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
              <Menu
                onOpenChange={(open) => {
                  if (open) {
                    requestVcsStatusRefresh(refreshVcsStatus, activeEnvironmentId, gitCwd);
                  }
                }}
              >
                <SharedTooltipTrigger
                  render={
                    <MenuTrigger
                      render={
                        <ThreadDetailsControl
                          aria-label={gt`Git action options`}
                          data-toolbar-control=""
                          size="sm"
                          variant="ghost"
                          part="secondary"
                          panel
                        />
                      }
                      disabled={isGitActionRunning || !hasGitMenuContent}
                    />
                  }
                  label={
                    <>
                      <T>Git action options</T>
                    </>
                  }
                >
                  <ChevronDownIcon
                    aria-hidden="true"
                    className={THREAD_DETAILS_PANEL_CHEVRON_CLASS}
                  />
                </SharedTooltipTrigger>
                <MenuPopup align="end" anchor={panelAnchorRef} className="w-(--anchor-width)">
                  {gitItems}
                </MenuPopup>
              </Menu>
            </>
          ) : null}
        </div>
      )}

      {showChanges && !inlinePart && isRepo && !quietEmptyDraft ? (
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
            <span
              className={cn(
                "flex min-w-0 flex-1 items-baseline gap-1.5 text-left",
                THREAD_DETAILS_PANEL_LABEL_CLASS,
              )}
            >
              <span className="shrink-0">{t("Changes")}</span>
              {changesBaseLabel ? (
                <SharedTooltipTrigger
                  render={
                    <span
                      data-privacy={changesBaseRefSensitive ? "title" : undefined}
                      className="pointer-events-auto min-w-0 truncate font-normal text-muted-foreground"
                    />
                  }
                  label={
                    changesBaseRefSensitive ? (
                      <span data-privacy="title">{changesBaseLabel}</span>
                    ) : (
                      changesBaseLabel
                    )
                  }
                  className="max-w-96 break-words"
                >
                  {changesBaseLabel}
                </SharedTooltipTrigger>
              ) : null}
              <span
                role="group"
                aria-label={gt`${{ additions: changesTotals.insertions }} additions, ${{ deletions: changesTotals.deletions }} deletions`}
                className="ml-auto flex shrink-0 items-baseline gap-2 ps-2 font-mono text-xs tabular-nums"
              >
                <span
                  aria-hidden="true"
                  className={
                    changesTotals.insertions
                      ? "text-diff-addition-foreground"
                      : "text-muted-foreground"
                  }
                >
                  +{formatDiffCount(changesTotals.insertions)}
                </span>
                <span
                  aria-hidden="true"
                  className={
                    changesTotals.deletions
                      ? "text-diff-deletion-foreground"
                      : "text-muted-foreground"
                  }
                >
                  -{formatDiffCount(changesTotals.deletions)}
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
          if (!open) {
            setIsCommitDialogOpen(false);
            setDialogCommitMessage("");
            setExcludedFiles(new Set());
            setIsEditingFiles(false);
          }
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{messages(COMMIT_DIALOG_TITLE)}</DialogTitle>
            <DialogDescription>{messages(COMMIT_DIALOG_DESCRIPTION)}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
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
                    {commitFilesStatus?.refName ?? t("(detached HEAD)")}
                  </span>
                  {commitDialogIsDefaultRef && (
                    <span className="text-right text-warning">{t("Default branch")}</span>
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
                    <span className="text-muted-foreground">{t("Files")}</span>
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
                      {isEditingFiles ? t("Done") : t("Edit")}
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
                      {t("Retry")}
                    </Button>
                  </div>
                ) : !hasCurrentCommitFiles || allFiles.length === 0 ? (
                  <p className="font-medium">{t("none")}</p>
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
                                      <span className="text-muted-foreground">{t("Excluded")}</span>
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
              <p className="text-sm font-medium">{t("Commit message (optional)")}</p>
              <Textarea
                dir="auto"
                value={dialogCommitMessage}
                onChange={(event) => setDialogCommitMessage(event.target.value)}
                placeholder={t("Leave empty to auto-generate")}
                size="sm"
              />
            </div>
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setIsCommitDialogOpen(false);
                setDialogCommitMessage("");
                setExcludedFiles(new Set());
                setIsEditingFiles(false);
              }}
            >
              {t("Cancel")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!canCreateFeatureBranch || noneSelected}
              onClick={() => void runDialogAction(true)}
            >
              {t("Commit on new branch")}
            </Button>
            <Button
              size="sm"
              disabled={!canWriteSourceControl || noneSelected}
              onClick={() => void runDialogAction(false)}
            >
              {t("Commit")}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {/* Its discovery query should stop when the Git actions row that opens it is hidden. */}
      {showActions ? (
        <PublishRepositoryDialog
          open={isPublishDialogOpen}
          onOpenChange={setIsPublishDialogOpen}
          environmentId={activeEnvironmentId}
          threadRef={activeThreadRef}
          gitCwd={gitCwd}
          offeredProviders={{
            ...serverConfig?.settings.offeredSourceControlProviders,
            meituan: isMeituanServiceEnabled(serverConfig?.settings, "sourceControl"),
          }}
        />
      ) : null}

      <Dialog
        open={pendingDefaultBranchAction !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDefaultBranchAction(null);
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {pendingDefaultBranchActionCopy?.title ?? gt`Run action on default branch?`}
            </DialogTitle>
            <DialogDescription>{pendingDefaultBranchActionCopy?.description}</DialogDescription>
            {featureBranchUnavailableReason && (
              <p className="text-xs text-muted-foreground">{featureBranchUnavailableReason}</p>
            )}
          </DialogHeader>
          <DialogFooter variant="bare" className="sm:items-center">
            <Button
              className="w-full sm:mr-auto sm:w-auto"
              variant="outline"
              size="sm"
              onClick={() => setPendingDefaultBranchAction(null)}
            >
              {t("Abort")}
            </Button>
            <Button
              className="w-full max-w-full sm:w-auto"
              variant="outline"
              size="sm-multiline"
              onClick={() => continuePendingDefaultBranchAction(false)}
              disabled={!canWriteSourceControl}
            >
              {pendingDefaultBranchActionCopy?.continueLabel ?? t("Continue")}
            </Button>
            <Button
              className="w-full max-w-full sm:w-auto"
              size="sm-multiline"
              onClick={() => continuePendingDefaultBranchAction(true)}
              disabled={!canCreateFeatureBranch || featureBranchUnavailableReason !== null}
            >
              {t("Check out feature branch & continue")}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

/** Git actions for a thread's own folder, whose branch the thread or its draft records. */
export default function ThreadGitActionsControl(props: ThreadGitActionsControlProps) {
  if (props.inlinePart === "changes") {
    return <InlineGitChanges {...props} threadRef={props.activeThreadRef} />;
  }
  return <ThreadGitActionsWithBranchSync {...props} />;
}

function ThreadGitActionsWithBranchSync({
  gitCwd,
  repositoryTarget,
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
  const activeDraftThread = useComposerDraftStore((store) =>
    draftId
      ? store.getDraftSession(draftId)
      : activeThreadRef
        ? store.getDraftThreadByRef(activeThreadRef)
        : null,
  );
  const activeServerThreadProjection = useQuietThreadProjection(
    activeDraftThread !== null && activeServerThreadShell === null ? null : activeThreadRef,
  );
  const activeServerThread =
    activeServerThreadShell ?? activeServerThreadProjection?.projection.thread ?? null;
  const isLocalDraftThread = activeDraftThread !== null && activeServerThread === null;
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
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
    if (
      !activeThreadRef ||
      repositoryTarget !== undefined ||
      activeServerThread?.workspace?.resources.some(
        (resource) =>
          gitCwd !== null && workspaceRelativeFilePath(gitCwd, resource.checkoutRoot) !== null,
      )
    ) {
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

    if (!activeDraftThread || activeDraftThread.branch === branch) {
      return;
    }

    setDraftThreadContext(draftId ?? activeThreadRef, {
      branch,
      worktreePath: activeDraftThread.worktreePath,
      environmentSelection: manualSelection
        ? "manual"
        : (activeDraftThread.environmentSelection ??
          (activeDraftThread.branch ? "manual" : "auto")),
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
      {...(repositoryTarget === undefined ? {} : { repositoryTarget })}
      target={gitCwd === null ? null : { key: gitCwd, cwd: gitCwd, name }}
      threadRef={activeThreadRef}
      owner={{
        ...(activeServerThread ? { threadId: activeServerThread.id } : {}),
        ...(activeDraftThread ? { projectId: activeDraftThread.projectId } : {}),
      }}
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
