import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { resolveDefaultWarmUpModel } from "@t3tools/client-runtime/state/warm-up";
import {
  AuthOrchestrationReadScope,
  WARM_UP_DEFAULT_PROMPT,
  WARM_UP_MAX_PROMPT_CHARS,
  type EnvironmentId,
  type ProviderInstanceId,
  type WarmUpDeleteEntryInput,
  type WarmUpEntry,
  type WarmUpEntryId,
  type WarmUpEntryStatus,
  type WarmUpRunNowInput,
  type WarmUpSetAllSelectedInput,
  type WarmUpSetPromptInput,
  type WarmUpSnapshot,
  type WarmUpUpsertEntryInput,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useLocale, useMessages, Var, type Msg } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  BotIcon,
  CheckSquareIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  FlameIcon,
  InfoIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  Trash2Icon,
} from "lucide-react";
import { useRef, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import {
  hasInstanceBadge,
  providerInstanceEntriesFor,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import {
  useEnvironment,
  useEnvironmentProvidersIgnoringCheckedAt,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { warmUpEnvironment } from "../../state/warmUp";
import {
  formatDateTimeTimestamp,
  formatShortTimestamp,
  formatUpcomingTimestamp,
} from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { useOptionalSettingsScope } from "../settings/SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import { Alert, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const FALSE_PERMISSION_ATOM = Atom.make(false).pipe(Atom.withLabel("warm-up:no-permission"));

const STATUS_LABELS: Readonly<Record<WarmUpEntryStatus, string | Msg>> = {
  idle: msg({ context: "warm-up entry status" })`Idle`,
  running: msg({ context: "warm-up entry status" })`Running`,
  succeeded: msg({ context: "warm-up entry status" })`Succeeded`,
  failed: msg({ context: "warm-up entry status" })`Failed`,
};

function statusBadgeVariant(status: WarmUpEntryStatus) {
  switch (status) {
    case "running":
      return "info";
    case "succeeded":
      return "success";
    case "failed":
      return "error";
    case "idle":
      return "outline";
  }
}

export function isWarmUpEntryEligible(entry: WarmUpEntry): boolean {
  return entry.unsupportedReason === undefined && entry.disabled !== true && entry.missing !== true;
}

export function resolveEntryModelLabel(
  entry: WarmUpEntry,
  providerEntry: ProviderInstanceEntry | undefined,
): string {
  return providerEntry?.models.find((model) => model.slug === entry.model)?.name ?? entry.model;
}

export interface WarmUpPoolPanelProps {
  readonly variant?: "full" | "compact";
  readonly environmentId?: EnvironmentId | null;
  readonly expanded?: boolean | undefined;
  readonly onExpandedChange?: ((expanded: boolean) => void) | undefined;
}

export interface WarmUpPoolActions {
  readonly setPrompt: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: WarmUpSetPromptInput;
  }) => Promise<
    { readonly _tag: "Success" } | { readonly _tag: "Failure"; readonly cause: unknown }
  >;
  readonly upsertEntry: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: WarmUpUpsertEntryInput;
  }) => Promise<
    { readonly _tag: "Success" } | { readonly _tag: "Failure"; readonly cause: unknown }
  >;
  readonly deleteEntry: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: WarmUpDeleteEntryInput;
  }) => Promise<
    { readonly _tag: "Success" } | { readonly _tag: "Failure"; readonly cause: unknown }
  >;
  readonly setAllSelected: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: WarmUpSetAllSelectedInput;
  }) => Promise<
    { readonly _tag: "Success" } | { readonly _tag: "Failure"; readonly cause: unknown }
  >;
  readonly runNow: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: WarmUpRunNowInput;
  }) => Promise<
    { readonly _tag: "Success" } | { readonly _tag: "Failure"; readonly cause: unknown }
  >;
}

export function WarmUpPoolPanel({
  variant = "full",
  environmentId: environmentIdProp,
  expanded,
  onExpandedChange,
}: WarmUpPoolPanelProps) {
  const messages = useMessages();
  const settingsScope = useOptionalSettingsScope();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const targetEnvironmentId =
    environmentIdProp !== undefined
      ? environmentIdProp
      : (settingsScope?.environment?.environmentId ?? primaryEnvironmentId);

  const environment = useEnvironment(targetEnvironmentId);
  const isConnected =
    environment !== null &&
    environment.connection.phase === "connected" &&
    environment.serverConfig !== null;
  const readDenied = useEnvironmentScopeDenied(targetEnvironmentId, AuthOrchestrationReadScope);
  const canOperate = useAtomValue(
    targetEnvironmentId !== null
      ? warmUpEnvironment.runNow.permissionAtom(targetEnvironmentId)
      : FALSE_PERMISSION_ATOM,
  );
  const warmUpQuery = useEnvironmentQuery(
    targetEnvironmentId !== null && isConnected && !readDenied
      ? warmUpEnvironment.live({ environmentId: targetEnvironmentId, input: {} })
      : null,
    messages,
  );

  const setPrompt = useAtomCommand(warmUpEnvironment.setPrompt, { reportFailure: false });
  const upsertEntry = useAtomCommand(warmUpEnvironment.upsertEntry, { reportFailure: false });
  const deleteEntry = useAtomCommand(warmUpEnvironment.deleteEntry, { reportFailure: false });
  const setAllSelected = useAtomCommand(warmUpEnvironment.setAllSelected, {
    reportFailure: false,
  });
  const runNow = useAtomCommand(warmUpEnvironment.runNow, { reportFailure: false });

  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const rawProviders =
    targetEnvironmentId !== null ? (providersByEnvironment.get(targetEnvironmentId) ?? []) : [];
  const serverSettings = environment?.serverConfig?.settings;
  const providerEntries =
    serverSettings === undefined
      ? []
      : providerInstanceEntriesFor(rawProviders, serverSettings, null);

  return (
    <WarmUpPoolView
      variant={variant}
      environmentId={targetEnvironmentId}
      environmentLabel={environment?.label}
      isConnected={isConnected}
      readDenied={readDenied}
      canOperate={canOperate}
      snapshot={warmUpQuery.data}
      error={warmUpQuery.error}
      isPending={warmUpQuery.isPending}
      onRetry={warmUpQuery.refresh}
      providerEntries={providerEntries}
      actions={{ setPrompt, upsertEntry, deleteEntry, setAllSelected, runNow }}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
    />
  );
}

export function WarmUpPoolView(props: WarmUpViewProps & { readonly variant?: "full" | "compact" }) {
  if (props.variant === "compact") {
    return <CompactWarmUpCard {...props} />;
  }
  return <FullWarmUpSettingsView {...props} />;
}

interface WarmUpViewProps {
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel?: string | undefined;
  readonly isConnected: boolean;
  readonly readDenied: boolean;
  readonly canOperate: boolean;
  readonly snapshot: WarmUpSnapshot | null;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly onRetry: () => void;
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly actions: WarmUpPoolActions;
  readonly expanded?: boolean | undefined;
  readonly onExpandedChange?: ((expanded: boolean) => void) | undefined;
}

function FullWarmUpSettingsView({
  environmentId,
  environmentLabel,
  isConnected,
  readDenied,
  canOperate,
  snapshot,
  error,
  onRetry,
  providerEntries,
  actions,
}: WarmUpViewProps) {
  const gt = useGT();
  const setting = useSearchableSetting();

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("warm-up")}
        variant="plain"
        icon={<FlameIcon className="size-4 text-muted-foreground" />}
        description={gt`Keep selected provider accounts and models warm with a plain-text ping manually, on daemon startup, or every 5 hours without creating chat threads or falling back to other accounts.`}
      >
        {environmentId === null ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <FlameIcon />
              </EmptyMedia>
              <EmptyTitle>
                <T>No environment available</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Connect an environment to configure its provider warm-up pool.</T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : !isConnected ? (
          <SettingsSection title={gt`Warm-up pool`}>
            <SettingsRow
              title={gt`Environment disconnected`}
              description={
                environmentLabel ? (
                  <T>
                    Reconnect <Var>{environmentLabel}</Var> to manage its warm-up pool.
                  </T>
                ) : (
                  gt`Reconnect this environment to manage its warm-up pool.`
                )
              }
            />
          </SettingsSection>
        ) : readDenied ? (
          <SettingsSection title={gt`Warm-up pool`}>
            <SettingsRow
              title={gt`Access restricted`}
              description={
                environmentLabel ? (
                  <T>
                    This connection lacks permission to view the warm-up pool on{" "}
                    <Var>{environmentLabel}</Var>.
                  </T>
                ) : (
                  gt`This connection lacks permission to view the warm-up pool on this environment.`
                )
              }
            />
          </SettingsSection>
        ) : snapshot === null ? (
          error !== null ? (
            <Alert variant="error">
              <AlertTriangleIcon />
              <AlertTitle>{error}</AlertTitle>
              <Button size="xs" variant="outline" onClick={onRetry}>
                <T>Retry</T>
              </Button>
            </Alert>
          ) : (
            <WarmUpSkeleton />
          )
        ) : (
          <WarmUpPoolBody
            key={environmentId}
            variant="full"
            environmentId={environmentId}
            canOperate={canOperate}
            snapshot={snapshot}
            providerEntries={providerEntries}
            actions={actions}
          />
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function CompactWarmUpCard({
  environmentId,
  environmentLabel,
  isConnected,
  readDenied,
  canOperate,
  snapshot,
  error,
  isPending,
  onRetry,
  providerEntries,
  actions,
  expanded,
  onExpandedChange,
}: WarmUpViewProps) {
  const gt = useGT();
  const [internalExpanded, setInternalExpanded] = useState(true);
  const isExpanded = expanded ?? internalExpanded;
  const handleExpandedChange = (next: boolean) => {
    if (expanded === undefined) setInternalExpanded(next);
    onExpandedChange?.(next);
  };

  if (environmentId !== null && isConnected && !readDenied && snapshot !== null) {
    return (
      <section
        aria-label={gt`Warm-up pool`}
        className="flex flex-col gap-3 rounded-xl border border-border/60 bg-card/40 p-4 shadow-xs/5"
      >
        <WarmUpPoolBody
          key={environmentId}
          variant="compact"
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          canOperate={canOperate}
          snapshot={snapshot}
          providerEntries={providerEntries}
          actions={actions}
          expanded={isExpanded}
          onExpandedChange={handleExpandedChange}
        />
      </section>
    );
  }

  return (
    <section
      aria-label={gt`Warm-up pool`}
      className="flex flex-col gap-3 rounded-xl border border-border/60 bg-card/40 p-4 shadow-xs/5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <FlameIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <h2 className="text-sm font-medium text-foreground">
              <T>Warm-up pool</T>
            </h2>
            {environmentLabel ? (
              <p className="truncate text-2xs text-muted-foreground">{environmentLabel}</p>
            ) : null}
          </div>
        </div>
        <Button
          size="xs"
          variant="ghost-muted"
          render={
            <Link
              to="/settings/warm-up"
              {...(environmentId ? { search: { machine: environmentId } } : {})}
            />
          }
        >
          <span>
            <T>Settings</T>
          </span>
          <ArrowRightIcon className="size-3" aria-hidden />
        </Button>
      </div>

      {environmentId === null || !isConnected ? (
        <p className="text-xs text-muted-foreground">
          {environmentId === null ? (
            <T>Connect an environment to warm up provider accounts.</T>
          ) : environmentLabel ? (
            <T>
              Reconnect <Var>{environmentLabel}</Var> to view its warm-up pool.
            </T>
          ) : (
            <T>Reconnect this environment to view its warm-up pool.</T>
          )}
        </p>
      ) : readDenied ? (
        <p className="text-xs text-muted-foreground">
          <T>This connection lacks permission to view the warm-up pool.</T>
        </p>
      ) : error !== null ? (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-destructive-foreground">{error}</p>
          <div>
            <Button size="xs" variant="outline" onClick={onRetry}>
              <T>Retry</T>
            </Button>
          </div>
        </div>
      ) : isPending ? (
        <div className="space-y-2">
          <Skeleton className="h-7 w-full" />
        </div>
      ) : null}
    </section>
  );
}

function WarmUpPoolBody({
  variant,
  environmentId,
  environmentLabel,
  canOperate,
  snapshot,
  providerEntries,
  actions,
  expanded = true,
  onExpandedChange,
}: {
  readonly variant: "full" | "compact";
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | undefined;
  readonly canOperate: boolean;
  readonly snapshot: WarmUpSnapshot;
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly actions: WarmUpPoolActions;
  readonly expanded?: boolean | undefined;
  readonly onExpandedChange?: ((expanded: boolean) => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);

  const { setPrompt, upsertEntry, deleteEntry, setAllSelected, runNow } = actions;

  const savedPrompt = snapshot.config.prompt || WARM_UP_DEFAULT_PROMPT;
  const [promptDraft, setPromptDraft] = useState<string | null>(null);
  const [seenSavedPrompt, setSeenSavedPrompt] = useState(savedPrompt);
  if (savedPrompt !== seenSavedPrompt) {
    setSeenSavedPrompt(savedPrompt);
    if (promptDraft !== null && promptDraft.trim() === savedPrompt) {
      setPromptDraft(null);
    }
  }

  const [savingPrompt, setSavingPrompt] = useState(false);
  const [addingAccount, setAddingAccount] = useState(false);
  const [bulkUpdating, setBulkUpdating] = useState(false);
  const [sendingNow, setSendingNow] = useState(false);
  const [pendingEntryIds, setPendingEntryIds] = useState<ReadonlySet<WarmUpEntryId>>(
    () => new Set(),
  );
  const promptSavePromiseRef = useRef<Promise<boolean> | null>(null);

  const promptValue = promptDraft ?? savedPrompt;
  const trimmedPrompt = promptValue.trim();
  const isPromptEmpty = trimmedPrompt.length === 0;
  const isPromptTooLong = trimmedPrompt.length > WARM_UP_MAX_PROMPT_CHARS;
  const isPromptDirty = promptDraft !== null && trimmedPrompt !== savedPrompt;

  const entries = snapshot.entries;
  const eligibleEntries = entries.filter(isWarmUpEntryEligible);
  const checkedEligibleEntries = eligibleEntries.filter((entry) => entry.selected);
  const providerEntryById = new Map(providerEntries.map((entry) => [entry.instanceId, entry]));
  const showProviderBadge = hasInstanceBadge(providerEntries);

  const reportFailure = (title: string, cause: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(cause, messages) ?? gt`An error occurred.`,
      }),
    );
  };

  const savePrompt = async (): Promise<boolean> => {
    if (!canOperate || isPromptEmpty || isPromptTooLong) return false;
    if (trimmedPrompt === savedPrompt) {
      setPromptDraft(null);
      return true;
    }
    if (promptSavePromiseRef.current !== null) {
      return promptSavePromiseRef.current;
    }
    const promise = (async () => {
      setSavingPrompt(true);
      const result = await setPrompt({
        environmentId,
        input: { prompt: trimmedPrompt },
      });
      setSavingPrompt(false);
      promptSavePromiseRef.current = null;
      if (result._tag === "Failure") {
        reportFailure(gt`Failed to save warm-up prompt`, result.cause);
        return false;
      }
      setPromptDraft(null);
      return true;
    })();
    promptSavePromiseRef.current = promise;
    return promise;
  };

  const handleAddAccount = async (instanceId: ProviderInstanceId) => {
    if (!canOperate || addingAccount) return;
    const providerEntry = providerEntryById.get(instanceId);
    const defaultModel = providerEntry
      ? resolveDefaultWarmUpModel({
          driver: providerEntry.driverKind,
          models: providerEntry.models,
        })
      : undefined;
    setAddingAccount(true);
    const result = await upsertEntry({
      environmentId,
      input: {
        instanceId,
        ...(defaultModel !== undefined ? { model: defaultModel } : {}),
      },
    });
    setAddingAccount(false);
    if (result._tag === "Failure") {
      reportFailure(gt`Failed to add warm-up account`, result.cause);
    }
  };

  const updateEntry = async (
    entry: WarmUpEntry,
    patch: {
      readonly model?: string;
      readonly selected?: boolean;
      readonly warmOnStart?: boolean;
      readonly warmEvery5h?: boolean;
    },
  ) => {
    if (!canOperate || pendingEntryIds.has(entry.entryId)) return;
    setPendingEntryIds((current) => new Set(current).add(entry.entryId));
    const result = await upsertEntry({
      environmentId,
      input: {
        entryId: entry.entryId,
        instanceId: entry.instanceId,
        ...patch,
      },
    });
    setPendingEntryIds((current) => {
      const next = new Set(current);
      next.delete(entry.entryId);
      return next;
    });
    if (result._tag === "Failure") {
      reportFailure(gt`Failed to update warm-up entry`, result.cause);
    }
  };

  const removeEntry = async (entryId: WarmUpEntryId) => {
    if (!canOperate || pendingEntryIds.has(entryId)) return;
    setPendingEntryIds((current) => new Set(current).add(entryId));
    const result = await deleteEntry({
      environmentId,
      input: { entryId },
    });
    setPendingEntryIds((current) => {
      const next = new Set(current);
      next.delete(entryId);
      return next;
    });
    if (result._tag === "Failure") {
      reportFailure(gt`Failed to remove warm-up entry`, result.cause);
    }
  };

  const handleSetAllSelected = async (selected: boolean) => {
    if (!canOperate || bulkUpdating || eligibleEntries.length === 0) return;
    setBulkUpdating(true);
    const result = await setAllSelected({
      environmentId,
      input: { selected },
    });
    setBulkUpdating(false);
    if (result._tag === "Failure") {
      reportFailure(gt`Failed to update selection`, result.cause);
    }
  };

  const handleSendNow = async () => {
    if (!canOperate || sendingNow || isPromptEmpty || isPromptTooLong) return;
    if (checkedEligibleEntries.length === 0) return;
    if (isPromptDirty) {
      const saved = await savePrompt();
      if (!saved) return;
    }
    setSendingNow(true);
    const result = await runNow({
      environmentId,
      input: { entryIds: checkedEligibleEntries.map((entry) => entry.entryId) },
    });
    setSendingNow(false);
    if (result._tag === "Failure") {
      reportFailure(gt`Failed to send warm-up prompt`, result.cause);
    }
  };

  const formatRunTimestamp = (iso: string) =>
    formatRelativeTimeLabel(iso, messages, nowMs) ||
    formatShortTimestamp(iso, timestampFormat, locale);

  const formatNextTimestamp = (iso: string) => {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed) && parsed <= nowMs) {
      return gt`due now`;
    }
    return formatUpcomingTimestamp(iso, timestampFormat, nowMs, undefined, messages);
  };

  const sendDisabled =
    !canOperate ||
    sendingNow ||
    isPromptEmpty ||
    isPromptTooLong ||
    checkedEligibleEntries.length === 0;

  const promptControls = (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <Input
          size={variant === "compact" ? "compact" : "default"}
          aria-label={gt`Warm-up prompt`}
          placeholder={WARM_UP_DEFAULT_PROMPT}
          maxLength={WARM_UP_MAX_PROMPT_CHARS}
          disabled={!canOperate || savingPrompt}
          value={promptValue}
          onChange={(event) => setPromptDraft(event.currentTarget.value)}
          onBlur={() => {
            if (isPromptDirty && !isPromptEmpty && !isPromptTooLong) {
              void savePrompt();
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void savePrompt();
            }
          }}
        />
        <Button
          size={variant === "compact" ? "xs" : "sm"}
          variant="outline"
          disabled={
            !canOperate || savingPrompt || !isPromptDirty || isPromptEmpty || isPromptTooLong
          }
          onClick={() => void savePrompt()}
        >
          {savingPrompt ? gt`Saving…` : gt`Save`}
        </Button>
      </div>
      {isPromptEmpty ? (
        <p className="text-xs text-destructive-foreground">
          <T>Enter a non-empty warm-up prompt before sending.</T>
        </p>
      ) : isPromptTooLong ? (
        <p className="text-xs text-destructive-foreground">
          <T>
            Prompt must be at most <Var>{WARM_UP_MAX_PROMPT_CHARS}</Var> characters.
          </T>
        </p>
      ) : null}
    </div>
  );

  const selectionToolbar = (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="xs"
        variant="outline"
        disabled={!canOperate || bulkUpdating || eligibleEntries.length === 0}
        onClick={() => void handleSetAllSelected(true)}
      >
        <CheckSquareIcon className="size-3.5" aria-hidden />
        <T>Select all</T>
      </Button>
      <Button
        size="xs"
        variant="outline"
        disabled={!canOperate || bulkUpdating || eligibleEntries.length === 0}
        onClick={() => void handleSetAllSelected(false)}
      >
        <SquareIcon className="size-3.5" aria-hidden />
        <T>Deselect all</T>
      </Button>
      <Button
        size="xs"
        variant="default"
        disabled={sendDisabled}
        onClick={() => void handleSendNow()}
        className="ms-auto"
      >
        <PlayIcon className="size-3.5" aria-hidden />
        {sendingNow ? gt`Sending…` : gt`Send now`}
      </Button>
    </div>
  );

  const readOnlyNotice = !canOperate ? (
    <Alert variant="info" size="compact">
      <InfoIcon />
      <AlertTitle>
        <T>Read-only session: editing the warm-up pool or sending requests is disabled.</T>
      </AlertTitle>
    </Alert>
  ) : null;

  if (variant === "compact") {
    return (
      <Collapsible open={expanded} onOpenChange={(open) => onExpandedChange?.(open)}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <FlameIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <h2 className="text-sm font-medium text-foreground">
                <T>Warm-up pool</T>
              </h2>
              {environmentLabel ? (
                <p className="truncate text-2xs text-muted-foreground">{environmentLabel}</p>
              ) : null}
              <Badge size="sm" variant="outline">
                {entries.length === 0
                  ? gt`0 accounts`
                  : gt`${{ selected: checkedEligibleEntries.length }}/${{ total: entries.length }} selected`}
              </Badge>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <CollapsibleTrigger render={<Button size="xs" variant="ghost-muted" />}>
              <span>{expanded ? gt`Hide accounts` : gt`Show accounts`}</span>
              {expanded ? (
                <ChevronUpIcon className="size-3.5" aria-hidden />
              ) : (
                <ChevronDownIcon className="size-3.5" aria-hidden />
              )}
            </CollapsibleTrigger>
            <Button
              size="xs"
              variant="ghost-muted"
              render={<Link to="/settings/warm-up" search={{ machine: environmentId }} />}
            >
              <span>
                <T>Settings</T>
              </span>
              <ArrowRightIcon className="size-3" aria-hidden />
            </Button>
          </div>
        </div>

        <div className="flex flex-col gap-3 pt-3">
          {readOnlyNotice}
          <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
            <div className="md:w-80 md:max-w-full">{promptControls}</div>
            {selectionToolbar}
          </div>
        </div>

        <CollapsiblePanel>
          <div className="pt-3">
            {entries.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  No accounts in pool yet. Open{" "}
                  <Link
                    to="/settings/warm-up"
                    search={{ machine: environmentId }}
                    className="underline underline-offset-2 hover:text-foreground"
                  >
                    Settings → Warm-up
                  </Link>{" "}
                  to add provider accounts.
                </T>
              </p>
            ) : (
              <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {entries.map((entry) => {
                  const providerEntry = providerEntryById.get(entry.instanceId);
                  const accountLabel = providerEntry?.displayName ?? entry.instanceId;
                  const modelLabel = resolveEntryModelLabel(entry, providerEntry);
                  const eligible = isWarmUpEntryEligible(entry);
                  const isRowPending = pendingEntryIds.has(entry.entryId);
                  const statusLabel = messages(STATUS_LABELS[entry.lastStatus]);
                  return (
                    <li
                      key={entry.entryId}
                      className="flex flex-col gap-1.5 rounded-lg border border-border/50 bg-background/40 px-3 py-2"
                    >
                      <div className="flex items-center gap-2">
                        <Checkbox
                          aria-label={gt`Select ${{ account: accountLabel }}`}
                          checked={eligible && entry.selected}
                          disabled={!canOperate || !eligible || isRowPending}
                          onCheckedChange={(checked) =>
                            void updateEntry(entry, { selected: checked === true })
                          }
                        />
                        <EntryAccountIcon
                          entry={entry}
                          providerEntry={providerEntry}
                          showBadge={showProviderBadge}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-medium text-foreground">
                            {accountLabel}
                          </p>
                          <p className="truncate text-2xs text-muted-foreground">{modelLabel}</p>
                        </div>
                        <Badge size="sm" variant={statusBadgeVariant(entry.lastStatus)}>
                          {statusLabel}
                        </Badge>
                      </div>
                      {entry.unsupportedReason ? (
                        <p className="text-2xs text-warning-foreground">
                          {entry.unsupportedReason}
                        </p>
                      ) : null}
                      {entry.lastStatus === "failed" && entry.lastError ? (
                        <p className="text-2xs text-destructive-foreground">{entry.lastError}</p>
                      ) : null}
                      {entry.lastRunAt || (entry.warmEvery5h && entry.nextRunAt) ? (
                        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-2xs text-muted-foreground">
                          {entry.lastRunAt ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <span>
                                    <T>
                                      Last run <Var>{formatRunTimestamp(entry.lastRunAt)}</Var>
                                    </T>
                                  </span>
                                }
                              />
                              <TooltipPopup>
                                {formatDateTimeTimestamp(entry.lastRunAt, timestampFormat)}
                              </TooltipPopup>
                            </Tooltip>
                          ) : null}
                          {entry.warmEvery5h && entry.nextRunAt ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <span>
                                    <T>
                                      Next <Var>{formatNextTimestamp(entry.nextRunAt)}</Var>
                                    </T>
                                  </span>
                                }
                              />
                              <TooltipPopup>
                                {formatDateTimeTimestamp(entry.nextRunAt, timestampFormat)}
                              </TooltipPopup>
                            </Tooltip>
                          ) : null}
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    );
  }

  return (
    <div className="space-y-6">
      {readOnlyNotice}

      <SettingsSection
        id="warm-up-prompt"
        title={gt`Warm-up prompt`}
        description={gt`Sent directly as plain text to each selected account. Defaults to "ping".`}
      >
        <SettingsRow
          title={gt`Remembered prompt`}
          description={gt`Saved per environment and reused for manual, startup, and 5-hour warm-ups.`}
        >
          <div className="pb-2">{promptControls}</div>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection
        id="warm-up-pool"
        title={gt`Account pool`}
        description={gt`Add provider accounts, pick the model to ping, and choose startup or 5-hour schedules.`}
        headerAction={
          <AddWarmUpAccountMenu
            providerEntries={providerEntries}
            showBadge={showProviderBadge}
            disabled={!canOperate || providerEntries.length === 0}
            busy={addingAccount}
            onSelect={(instanceId) => void handleAddAccount(instanceId)}
          />
        }
      >
        {entries.length > 0 ? <div className="px-3 py-2.5 sm:px-4">{selectionToolbar}</div> : null}
        {entries.length === 0 ? (
          <SettingsRow
            title={gt`No provider accounts in warm-up pool`}
            description={
              providerEntries.length === 0
                ? gt`Configure a provider account in Settings → Providers first.`
                : gt`Use Add provider account above to add one or more accounts to the pool.`
            }
          />
        ) : (
          entries.map((entry) => {
            const providerEntry = providerEntryById.get(entry.instanceId);
            const accountLabel = providerEntry?.displayName ?? entry.instanceId;
            const eligible = isWarmUpEntryEligible(entry);
            const isRowPending = pendingEntryIds.has(entry.entryId);
            const advertisedModels = providerEntry?.models ?? [];
            const hasCurrentModel = advertisedModels.some((model) => model.slug === entry.model);
            const modelOptions = hasCurrentModel
              ? advertisedModels
              : [{ slug: entry.model, name: entry.model }, ...advertisedModels];
            const currentModelLabel = resolveEntryModelLabel(entry, providerEntry);
            const statusLabel = messages(STATUS_LABELS[entry.lastStatus]);

            return (
              <div
                key={entry.entryId}
                data-slot="warm-up-entry-row"
                className="flex flex-col gap-3 px-3 py-3 sm:px-4"
              >
                <div className="flex flex-wrap items-center gap-3">
                  <Checkbox
                    aria-label={gt`Select ${{ account: accountLabel }}`}
                    checked={eligible && entry.selected}
                    disabled={!canOperate || !eligible || isRowPending}
                    onCheckedChange={(checked) =>
                      void updateEntry(entry, { selected: checked === true })
                    }
                  />
                  <EntryAccountIcon
                    entry={entry}
                    providerEntry={providerEntry}
                    showBadge={showProviderBadge}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {accountLabel}
                      </span>
                      <Badge size="sm" variant={statusBadgeVariant(entry.lastStatus)}>
                        {statusLabel}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                      {entry.lastRunAt ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <span>
                                <T>
                                  Last run: <Var>{formatRunTimestamp(entry.lastRunAt)}</Var>
                                </T>
                              </span>
                            }
                          />
                          <TooltipPopup>
                            {formatDateTimeTimestamp(entry.lastRunAt, timestampFormat)}
                          </TooltipPopup>
                        </Tooltip>
                      ) : (
                        <span>
                          <T>Never run</T>
                        </span>
                      )}
                      {entry.lastSuccessAt ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <span>
                                <T>
                                  Last success: <Var>{formatRunTimestamp(entry.lastSuccessAt)}</Var>
                                </T>
                              </span>
                            }
                          />
                          <TooltipPopup>
                            {formatDateTimeTimestamp(entry.lastSuccessAt, timestampFormat)}
                          </TooltipPopup>
                        </Tooltip>
                      ) : null}
                      {entry.warmEvery5h && entry.nextRunAt ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <span>
                                <T>
                                  Next run: <Var>{formatNextTimestamp(entry.nextRunAt)}</Var>
                                </T>
                              </span>
                            }
                          />
                          <TooltipPopup>
                            {formatDateTimeTimestamp(entry.nextRunAt, timestampFormat)}
                          </TooltipPopup>
                        </Tooltip>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="w-48 max-w-full">
                      <Select
                        value={entry.model}
                        disabled={
                          !canOperate ||
                          entry.missing === true ||
                          entry.disabled === true ||
                          isRowPending
                        }
                        onValueChange={(nextModel) => {
                          if (nextModel && nextModel !== entry.model) {
                            void updateEntry(entry, { model: nextModel });
                          }
                        }}
                      >
                        <SelectTrigger
                          size="compact"
                          aria-label={gt`Model for ${{ account: accountLabel }}`}
                        >
                          <SelectValue>{currentModelLabel}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="end">
                          {modelOptions.map((model) => (
                            <SelectItem key={model.slug} value={model.slug}>
                              {model.name}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                    <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Switch
                        size="sm"
                        aria-label={gt`Warm ${{ account: accountLabel }} on daemon start`}
                        checked={entry.warmOnStart}
                        disabled={!canOperate || !eligible || isRowPending}
                        onCheckedChange={(checked) =>
                          void updateEntry(entry, { warmOnStart: checked })
                        }
                      />
                      <span>
                        <T>On daemon start</T>
                      </span>
                    </label>
                    <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Switch
                        size="sm"
                        aria-label={gt`Warm ${{ account: accountLabel }} every 5 hours`}
                        checked={entry.warmEvery5h}
                        disabled={!canOperate || !eligible || isRowPending}
                        onCheckedChange={(checked) =>
                          void updateEntry(entry, { warmEvery5h: checked })
                        }
                      />
                      <span>
                        <T>Every 5 hours</T>
                      </span>
                    </label>
                    <Button
                      size="icon-xs"
                      variant="ghost-destructive"
                      aria-label={gt`Remove ${{ account: accountLabel }}`}
                      disabled={!canOperate || isRowPending}
                      onClick={() => void removeEntry(entry.entryId)}
                    >
                      <Trash2Icon aria-hidden />
                    </Button>
                  </div>
                </div>

                {entry.unsupportedReason ? (
                  <Alert variant="warning" size="compact">
                    <AlertTriangleIcon />
                    <AlertTitle>{entry.unsupportedReason}</AlertTitle>
                  </Alert>
                ) : null}
                {entry.lastStatus === "failed" && entry.lastError ? (
                  <Alert variant="error" size="compact">
                    <AlertTriangleIcon />
                    <AlertTitle>{entry.lastError}</AlertTitle>
                  </Alert>
                ) : null}
              </div>
            );
          })
        )}
      </SettingsSection>
    </div>
  );
}

function AddWarmUpAccountMenu({
  providerEntries,
  showBadge,
  disabled,
  busy,
  onSelect,
}: {
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly showBadge: boolean;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly onSelect: (instanceId: ProviderInstanceId) => void;
}) {
  const gt = useGT();
  return (
    <Menu>
      <MenuTrigger
        disabled={disabled || busy}
        render={
          <Button size="xs" variant="outline" aria-busy={busy}>
            <PlusIcon className="size-3.5" aria-hidden />
            {busy ? gt`Adding…` : gt`Add provider account`}
          </Button>
        }
      />
      <MenuPopup align="end">
        {providerEntries.map((provider) => (
          <MenuItem key={provider.instanceId} onClick={() => onSelect(provider.instanceId)}>
            <ProviderInstanceIcon
              driverKind={provider.driverKind}
              displayName={provider.displayName}
              accentColor={provider.accentColor}
              acpRegistryAgentId={provider.acpRegistryAgentId}
              acpRegistryIconUrl={provider.acpRegistryIconUrl}
              showBadge={showBadge}
              size="compact"
            />
            <span className="truncate">{provider.displayName}</span>
            {!provider.enabled ? (
              <span className="ms-auto text-xs text-muted-foreground">
                <T>Disabled</T>
              </span>
            ) : null}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function EntryAccountIcon({
  entry,
  providerEntry,
  showBadge,
}: {
  readonly entry: WarmUpEntry;
  readonly providerEntry: ProviderInstanceEntry | undefined;
  readonly showBadge: boolean;
}) {
  if (!providerEntry) {
    return (
      <span className="inline-flex size-5 shrink-0 items-center justify-center text-muted-foreground">
        <BotIcon className="size-4" aria-hidden />
      </span>
    );
  }
  return (
    <ProviderInstanceIcon
      driverKind={providerEntry.driverKind}
      displayName={providerEntry.displayName}
      accentColor={providerEntry.accentColor}
      acpRegistryAgentId={providerEntry.acpRegistryAgentId}
      acpRegistryIconUrl={providerEntry.acpRegistryIconUrl}
      showBadge={showBadge}
      size="compact"
      {...(entry.disabled ? { className: "opacity-50" } : {})}
    />
  );
}

function WarmUpSkeleton() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-36 w-full" />
    </div>
  );
}
