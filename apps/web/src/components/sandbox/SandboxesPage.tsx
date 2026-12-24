import { useAtomValue } from "@effect/atom-react";
import type { ConnectionCatalogEntry } from "@t3tools/client-runtime/connection";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  selectEnvironmentQueryData,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type SandboxPluginCatalog } from "@t3tools/client-runtime/state/sandbox-marks";
import {
  buildSandboxTree,
  resolveSandboxPluginDecorations,
  type ResolvedSandboxPluginAction,
  type ResolvedSandboxPluginTag,
} from "@t3tools/client-runtime/state/sandbox-plugin-ui";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  SandboxControlPlaneSignInState,
  SandboxEntry,
  SandboxProfileInfo,
  SandboxStatusResult,
} from "@t3tools/contracts/sandbox";
import {
  formatSandboxUrlDisplayHost,
  normalizeSandboxPublishedUrls,
} from "@t3tools/shared/sandbox/controlPlane";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import { useNavigate } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  BoxIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CopyIcon,
  GitBranchIcon,
  GlobeIcon,
  LoaderCircleIcon,
  LogInIcon,
  MessageSquareIcon,
  MoonIcon,
  PlayIcon,
  PlusIcon,
  ServerIcon,
  SquarePenIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react";
import { type Dispatch, type SetStateAction, useRef, useState } from "react";

import { SidebarInset } from "~/components/ui/sidebar";
import { composerDraftHasUserContent, DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { environmentCatalog } from "~/connection/catalog";
import { isElectron } from "~/env";
import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { getClientSettings, updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProjects, useQuietThreadShells } from "~/state/entities";
import {
  connectAndPrepareSandboxEnvironment,
  invalidateSandboxStatus,
  isSandboxCancelledError,
  matchSandboxConnectedEnvironment,
  recordSandboxEnvironmentId,
  sandboxEnvironment,
  SandboxCancelledError,
  streamSandboxEnsure,
  useLastCreatedSandboxName,
  useSandboxDefaultProfileOverride,
  useSandboxHostEnvironmentId,
} from "~/state/sandbox";
import {
  collectConnectedChatsForSandbox,
  isSandboxOwnedByUser,
  partitionSandboxesByStatus,
  partitionT3Sandboxes,
  selectDisconnectedConnectableSandboxes,
  summarizeSandboxUsage,
  type SandboxConnectedChat,
  type SandboxConnectedChatDraftLike,
  type SandboxOwnerIdentity,
} from "~/state/sandbox.logic";
import { SandboxMark, SandboxProviderLabel, useSandboxPluginCatalog } from "./SandboxMark";
import { SandboxUsageSummary } from "./SandboxUsageSummary";
import { serverEnvironment } from "~/state/server";
import { environmentShell } from "~/state/shell";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "~/threadRoutes";
import { usePendingChatProviderSignIns } from "../chat/providerSignInStore";
import { useActiveSandboxDispatches } from "../chat/sandboxDispatchStore";
import {
  rankSandboxesForProject,
  resolveEffectiveDefaultProfile,
  resolveEffectiveProfile,
  validateDraftSandboxName,
} from "../BranchToolbarSandboxSelector.logic";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ControlPlaneSignInButton } from "../settings/SandboxControlPlaneSettings";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { SandboxNameInput } from "./SandboxNameInput";
import { randomUUID } from "~/lib/utils";
import { Input } from "../ui/input";
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Separator } from "../ui/separator";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

type StatusFilter = "all" | "awake" | "asleep";

interface ActiveSandboxOperation {
  readonly targetLabel: string;
  readonly stageLabel: string;
  readonly logs: ReadonlyArray<string>;
  readonly error: string | null;
  readonly running: boolean;
}

const MAX_LOG_LINES = 80;
const CONNECT_ALL_CONCURRENCY = 3;
const DEFAULT_VISIBLE_CONNECTED_CHATS = 3;
const PLUGIN_TAG_TONE_VARIANT = {
  neutral: "secondary",
  info: "info",
  success: "success",
  warning: "warning",
  danger: "destructive",
} as const satisfies Record<ResolvedSandboxPluginTag["tone"], string>;
const EMPTY_SANDBOX_STATUS_INPUT = {};
const NO_SANDBOX_STATUS_ATOM = Atom.make<AsyncResult.AsyncResult<SandboxStatusResult, unknown>>(
  AsyncResult.initial(true),
).pipe(Atom.withLabel("sandboxes-page:no-host"));
const NO_CONTROL_PLANE_SIGN_IN_ATOM = Atom.make<
  AsyncResult.AsyncResult<SandboxControlPlaneSignInState | null, unknown>
>(AsyncResult.success(null));

function appendLogLine(existing: ReadonlyArray<string>, line: string | undefined) {
  if (!line) return existing;
  const trimmed = line.trimEnd();
  if (!trimmed) return existing;
  const next = [...existing, trimmed];
  return next.length > MAX_LOG_LINES ? next.slice(-MAX_LOG_LINES) : next;
}

function SandboxCard({
  sandbox,
  profiles,
  pluginCatalog,
  depth = 0,
  parentName = null,
  descendantCount = 0,
  isConnectedLive,
  isOwnedByCurrentUser,
  isRecentlyCreated,
  isMutating,
  isBusyOpening,
  copiedKey,
  connectedChats,
  isExpandedChats,
  onToggleExpandedChats,
  onOpenConnectedChat,
  onCopySshCommand,
  onSleep,
  onRemove,
  onRunPluginAction,
  onOpenExisting,
}: {
  readonly sandbox: SandboxEntry;
  readonly profiles: ReadonlyArray<SandboxProfileInfo>;
  readonly pluginCatalog: SandboxPluginCatalog;
  readonly depth?: number;
  readonly parentName?: string | null;
  readonly descendantCount?: number;
  readonly isConnectedLive: boolean;
  readonly isOwnedByCurrentUser: boolean;
  readonly isRecentlyCreated: boolean;
  readonly isMutating: boolean;
  readonly isBusyOpening: boolean;
  readonly copiedKey: string | null;
  readonly connectedChats: ReadonlyArray<SandboxConnectedChat>;
  readonly isExpandedChats: boolean;
  readonly onToggleExpandedChats: (sandboxName: string) => void;
  readonly onOpenConnectedChat: (chat: SandboxConnectedChat) => void;
  readonly onCopySshCommand: (command: string, sandboxName: string) => void;
  readonly onSleep: (sandbox: SandboxEntry) => void;
  readonly onRemove: (
    sandbox: SandboxEntry,
    options?: { readonly tree?: boolean; readonly descendantCount?: number },
  ) => void;
  readonly onRunPluginAction: (sandbox: SandboxEntry, action: ResolvedSandboxPluginAction) => void;
  readonly onOpenExisting: (sandbox: SandboxEntry) => void;
}) {
  const gt = useGT();
  const sandboxNameScript = useClientSettings((settings) => settings.sandboxNameScript);
  const displayName = displaySandboxName(sandbox.name, sandboxNameScript);
  const sshCommand = sandbox.sshHost ? `ssh ${sandbox.sshHost}` : null;
  const urls = normalizeSandboxPublishedUrls(sandbox.urls);
  const decorations = resolveSandboxPluginDecorations(sandbox, profiles, pluginCatalog);
  const visibleChats = isExpandedChats
    ? connectedChats
    : connectedChats.slice(0, DEFAULT_VISIBLE_CONNECTED_CHATS);
  const extraChatCount = connectedChats.length - DEFAULT_VISIBLE_CONNECTED_CHATS;

  return (
    <div
      data-sandbox-highlighted={isRecentlyCreated ? "true" : undefined}
      style={depth > 0 ? { marginLeft: `${Math.min(depth, 4) * 20}px` } : undefined}
      className={cn(
        "flex flex-col justify-between gap-3 rounded-xl border p-4 transition-colors",
        depth > 0 && "border-l-2 border-l-primary/35",
        isRecentlyCreated
          ? "border-primary/60 bg-primary/[0.07] ring-1 ring-primary/35 shadow-xs hover:border-primary/80 dark:bg-primary/[0.12]"
          : "border-border bg-card/55 hover:border-border/90",
      )}
    >
      <div className="flex flex-col gap-2">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className={cn(
                "size-2 shrink-0 rounded-full",
                sandbox.status === "awake" ? "bg-success" : "bg-warning",
              )}
            />
            {decorations.mark ? (
              <SandboxMark mark={decorations.mark} className="size-3.5 shrink-0" />
            ) : null}
            <span className="truncate font-medium text-foreground text-sm">{displayName}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {isRecentlyCreated ? (
              <Badge size="sm" variant="info">
                <T>New</T>
              </Badge>
            ) : null}
            <Badge size="sm" variant="outline">
              {sandbox.profile}
            </Badge>
            {sandbox.provider ? (
              <Badge size="sm" variant="secondary">
                {sandbox.provider}
              </Badge>
            ) : null}
            {isConnectedLive ? (
              <Badge size="sm" variant="success">
                <T>Connected</T>
              </Badge>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span>
            {sandbox.status === "awake" ? gt`Awake` : gt`Asleep`}
            {sandbox.since ? ` · ${sandbox.since}` : ""}
            {sandbox.owner ? ` · ${sandbox.owner}` : ""}
          </span>
          {isOwnedByCurrentUser && sandbox.owner ? (
            <Badge size="sm" variant="secondary">
              <T>You</T>
            </Badge>
          ) : null}
          {connectedChats.length > 0 ? (
            <Badge size="sm" variant="secondary">
              <MessageSquareIcon className="size-3" aria-hidden="true" />
              {gt`${plural(
                { count: connectedChats.length },
                {
                  one: part`${{ count: connectedChats.length }} chat`,
                  other: part`${{ count: connectedChats.length }} chats`,
                },
              )}`}
            </Badge>
          ) : (
            <span className="text-muted-foreground/70">
              · <T>No chats</T>
            </span>
          )}
          {sandbox.hasT3Plugin ? (
            <Badge size="sm" variant="info">
              t3
            </Badge>
          ) : null}
          {sandbox.hasSshPlugin ? (
            <Badge size="sm" variant="secondary">
              ssh
            </Badge>
          ) : null}
          {parentName ? (
            <Badge size="sm" variant="outline">
              {gt`Parent: ${{ parent: displaySandboxName(parentName, sandboxNameScript) }}`}
            </Badge>
          ) : null}
          {decorations.tags.map((tag) => (
            <Badge
              key={tag.key}
              size="sm"
              variant={PLUGIN_TAG_TONE_VARIANT[tag.tone]}
              title={`${tag.label}: ${tag.value}`}
            >
              {`${tag.label}: ${tag.value}`}
            </Badge>
          ))}
        </div>

        {sandbox.repo || sandbox.branch ? (
          <div className="flex flex-col gap-1 rounded-lg border border-border/50 bg-background/45 px-2.5 py-2 text-xs">
            {sandbox.repo ? (
              <div className="truncate font-mono text-2xs text-foreground/85">{sandbox.repo}</div>
            ) : null}
            {sandbox.branch ? (
              <div className="flex items-center gap-1 font-mono text-2xs text-muted-foreground">
                <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{sandbox.branch}</span>
              </div>
            ) : null}
          </div>
        ) : null}

        {connectedChats.length > 0 ? (
          <div
            data-testid="sandbox-connected-chats"
            className="flex flex-col gap-1 rounded-lg border border-border/50 bg-background/45 p-2 text-xs"
          >
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="font-medium text-2xs text-muted-foreground">
                <T>Connected chats</T>
              </span>
              {extraChatCount > 0 ? (
                <Button
                  size="xs"
                  variant="ghost-muted"
                  onClick={() => onToggleExpandedChats(sandbox.name)}
                >
                  {isExpandedChats ? (
                    <>
                      <ChevronUpIcon className="size-3" aria-hidden="true" />
                      <T>Show less</T>
                    </>
                  ) : (
                    <>
                      <ChevronDownIcon className="size-3" aria-hidden="true" />
                      {gt`Show ${{ count: extraChatCount }} more`}
                    </>
                  )}
                </Button>
              ) : null}
            </div>
            <div className="flex flex-col gap-0.5">
              {visibleChats.map((chat) => (
                <button
                  key={chat.key}
                  type="button"
                  onClick={() => onOpenConnectedChat(chat)}
                  className="group flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-xs transition-colors outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    {chat.status === "running" ? (
                      <span
                        aria-hidden="true"
                        className="size-1.75 shrink-0 rounded-full bg-primary motion-safe:animate-status-pulse"
                      />
                    ) : chat.status === "waiting_auth" ? (
                      <LogInIcon
                        className="size-3 shrink-0 text-info-foreground"
                        aria-hidden="true"
                      />
                    ) : chat.status === "active" ? (
                      <span
                        aria-hidden="true"
                        className="size-1.75 shrink-0 rounded-full bg-success"
                      />
                    ) : chat.status === "draft" ? (
                      <SquarePenIcon
                        className="size-3 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                    ) : (
                      <span
                        aria-hidden="true"
                        className="size-1.75 shrink-0 rounded-full bg-muted-foreground/45"
                      />
                    )}
                    <span className="truncate font-medium text-foreground">{chat.title}</span>
                    {chat.status === "waiting_auth" ? (
                      <Badge size="sm" variant="info">
                        <T>Sign in</T>
                      </Badge>
                    ) : chat.status === "draft" ? (
                      <Badge size="sm" variant="outline">
                        <T>Draft</T>
                      </Badge>
                    ) : chat.status === "settled" ? (
                      <Badge size="sm" variant="outline">
                        <T>Settled</T>
                      </Badge>
                    ) : null}
                  </span>
                  <ArrowUpRightIcon
                    className="size-3 shrink-0 text-muted-foreground/70 transition-colors group-hover:text-foreground"
                    aria-hidden="true"
                  />
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {sshCommand ? (
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => onCopySshCommand(sshCommand, sandbox.name)}
            >
              {copiedKey === sandbox.name ? (
                <CheckIcon className="size-3 text-success-foreground" aria-hidden="true" />
              ) : (
                <CopyIcon className="size-3" aria-hidden="true" />
              )}
              <span className="font-mono text-2xs">{sshCommand}</span>
            </Button>
          ) : null}
          {urls.map((entry) => {
            const host = formatSandboxUrlDisplayHost(entry.url);
            const label = urls.length > 1 ? `${entry.name} · ${host}` : host;
            return (
              <Button
                key={entry.url}
                size="xs"
                variant="ghost-muted"
                title={entry.url}
                aria-label={gt`Open ${{ url: label }}`}
                render={<a href={entry.url} target="_blank" rel="noopener noreferrer" />}
              >
                <GlobeIcon className="size-3" aria-hidden="true" />
                <span className="max-w-48 truncate font-mono text-2xs">{label}</span>
                <ArrowUpRightIcon className="size-3" aria-hidden="true" />
              </Button>
            );
          })}
          {decorations.links.map((link) => (
            <Button
              key={`${link.label}:${link.url}`}
              size="xs"
              variant="ghost-muted"
              title={link.url}
              aria-label={gt`${{ label: link.label }} (${{ value: link.value }})`}
              render={<a href={link.url} target="_blank" rel="noopener noreferrer" />}
            >
              <span className="max-w-44 truncate text-2xs">{link.label}</span>
              <ArrowUpRightIcon className="size-3" aria-hidden="true" />
            </Button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {decorations.actions.map((action) => (
            <Button
              key={action.command}
              size="xs"
              variant={action.tone === "danger" ? "ghost-destructive" : "ghost-muted"}
              disabled={isMutating || isBusyOpening}
              onClick={() => onRunPluginAction(sandbox, action)}
            >
              {action.label}
            </Button>
          ))}
          {sandbox.status === "awake" ? (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              disabled={isMutating || isBusyOpening}
              aria-label={gt`Sleep ${{ sandbox: displayName }}`}
              title={gt`Sleep sandbox`}
              onClick={() => onSleep(sandbox)}
            >
              <MoonIcon className="size-3.5" aria-hidden="true" />
            </Button>
          ) : null}
          <Button
            size="icon-xs"
            variant="ghost-destructive"
            disabled={isMutating || isBusyOpening}
            aria-label={gt`Remove ${{ sandbox: displayName }}`}
            title={gt`Remove sandbox`}
            onClick={() =>
              onRemove(sandbox, {
                tree: descendantCount > 0,
                descendantCount,
              })
            }
          >
            <Trash2Icon className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            size="xs"
            variant={isConnectedLive ? "outline" : "default"}
            disabled={isMutating || isBusyOpening}
            onClick={() => onOpenExisting(sandbox)}
          >
            {isConnectedLive ? (
              <>
                <T>Open</T>
                <ArrowUpRightIcon className="size-3" aria-hidden="true" />
              </>
            ) : (
              <>
                <PlayIcon className="size-3" aria-hidden="true" />
                <T>Wake & open</T>
              </>
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}

function SandboxCardGrid({
  sandboxes,
  allSandboxes,
  profiles,
  pluginCatalog,
  mode,
  className,
  catalogEntries,
  lastCreatedSandboxName,
  mutatingSandbox,
  isBusyOpening,
  copiedKey,
  connectedChatsBySandboxName,
  expandedChatSandboxes,
  currentOwnerIdentity,
  onToggleExpandedChats,
  onOpenConnectedChat,
  onCopySshCommand,
  onSleep,
  onRemove,
  onRunPluginAction,
  onOpenExisting,
}: {
  readonly sandboxes: ReadonlyArray<SandboxEntry>;
  readonly allSandboxes: ReadonlyArray<SandboxEntry>;
  readonly profiles: ReadonlyArray<SandboxProfileInfo>;
  readonly pluginCatalog: SandboxPluginCatalog;
  readonly mode: "page" | "panel";
  readonly className?: string;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly lastCreatedSandboxName: string | null;
  readonly mutatingSandbox: string | null;
  readonly isBusyOpening: boolean;
  readonly copiedKey: string | null;
  readonly connectedChatsBySandboxName: ReadonlyMap<string, ReadonlyArray<SandboxConnectedChat>>;
  readonly expandedChatSandboxes: ReadonlySet<string>;
  readonly currentOwnerIdentity: SandboxOwnerIdentity;
  readonly onToggleExpandedChats: (sandboxName: string) => void;
  readonly onOpenConnectedChat: (chat: SandboxConnectedChat) => void;
  readonly onCopySshCommand: (command: string, sandboxName: string) => void;
  readonly onSleep: (sandbox: SandboxEntry) => void;
  readonly onRemove: (
    sandbox: SandboxEntry,
    options?: { readonly tree?: boolean; readonly descendantCount?: number },
  ) => void;
  readonly onRunPluginAction: (sandbox: SandboxEntry, action: ResolvedSandboxPluginAction) => void;
  readonly onOpenExisting: (sandbox: SandboxEntry) => void;
}) {
  const treeNodes = buildSandboxTree(sandboxes, profiles, pluginCatalog, allSandboxes);
  const hasHierarchy = treeNodes.some((node) => node.depth > 0);
  return (
    <div
      className={cn(
        mode === "panel" || hasHierarchy
          ? "flex flex-col gap-3"
          : "grid gap-3 md:grid-cols-2 xl:grid-cols-3",
        className,
      )}
    >
      {treeNodes.map((node) => {
        const sandbox = node.sandbox;
        const connectedEnvId = matchSandboxConnectedEnvironment(sandbox, catalogEntries);
        const isConnectedLive =
          connectedEnvId !== null &&
          sandbox.status === "awake" &&
          appAtomRegistry.get(environmentShell.statusAtom(connectedEnvId)) === "live";
        return (
          <SandboxCard
            key={sandbox.name}
            sandbox={sandbox}
            profiles={profiles}
            pluginCatalog={pluginCatalog}
            depth={node.depth}
            parentName={node.parentName}
            descendantCount={node.descendantCount}
            isConnectedLive={isConnectedLive}
            isOwnedByCurrentUser={isSandboxOwnedByUser(sandbox, currentOwnerIdentity)}
            isRecentlyCreated={
              lastCreatedSandboxName !== null && sandbox.name === lastCreatedSandboxName
            }
            isMutating={mutatingSandbox === sandbox.name}
            isBusyOpening={isBusyOpening}
            copiedKey={copiedKey}
            connectedChats={connectedChatsBySandboxName.get(sandbox.name) ?? []}
            isExpandedChats={expandedChatSandboxes.has(sandbox.name)}
            onToggleExpandedChats={onToggleExpandedChats}
            onOpenConnectedChat={onOpenConnectedChat}
            onCopySshCommand={onCopySshCommand}
            onSleep={onSleep}
            onRemove={onRemove}
            onRunPluginAction={onRunPluginAction}
            onOpenExisting={onOpenExisting}
          />
        );
      })}
    </div>
  );
}

async function executeOpenSandboxFlow(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly targetLabel: string;
  readonly displayLabel: string;
  readonly mode: "new" | "existing";
  readonly name?: string;
  readonly nameSeed?: string;
  readonly profile?: string;
  readonly provider?: string;
  readonly repo?: string;
  readonly branch?: string;
  readonly creatingLabel: string;
  readonly startingLabel: string;
  readonly failedLabel: string;
  readonly abortControllerRef: { current: AbortController | null };
  readonly setOperation: Dispatch<SetStateAction<ActiveSandboxOperation | null>>;
  readonly handleNewThread: ReturnType<typeof useNewThreadHandler>;
  readonly onCreated?: () => void;
}) {
  const { hostEnvironmentId, abortControllerRef, setOperation, handleNewThread, onCreated } = input;
  const controller = new AbortController();
  abortControllerRef.current = controller;
  setOperation({
    targetLabel: input.displayLabel,
    stageLabel: input.mode === "new" ? input.creatingLabel : input.startingLabel,
    logs: [],
    error: null,
    running: true,
  });

  try {
    const ensureEvent = await streamSandboxEnsure({
      environmentId: hostEnvironmentId,
      rpcInput: {
        mode: input.mode,
        ...(input.name ? { name: input.name } : input.nameSeed ? { nameSeed: input.nameSeed } : {}),
        ...(input.profile ? { profile: input.profile } : {}),
        ...(input.mode === "new" && input.provider ? { provider: input.provider } : {}),
        ...(input.repo ? { repo: input.repo } : {}),
        ...(input.branch ? { branch: input.branch } : {}),
      },
      signal: controller.signal,
      onEvent: (event) => {
        if (controller.signal.aborted) return;
        setOperation((previous) => ({
          targetLabel: event.sandboxName
            ? displaySandboxName(event.sandboxName, getClientSettings().sandboxNameScript)
            : (previous?.targetLabel ?? input.displayLabel),
          stageLabel: event.message,
          logs: appendLogLine(previous?.logs ?? [], event.logLine),
          error: event.stage === "error" ? (event.error ?? event.message) : null,
          running: event.stage !== "error",
        }));
      },
    });

    const prepared = await connectAndPrepareSandboxEnvironment({
      connection: ensureEvent.connection!,
      sandboxName: ensureEvent.sandboxName ?? input.targetLabel,
      sourceEnvironmentId: hostEnvironmentId,
      signal: controller.signal,
      onStage: (_stage, message) => {
        if (controller.signal.aborted) return;
        setOperation((previous) =>
          previous
            ? {
                ...previous,
                stageLabel: message,
              }
            : null,
        );
      },
    });

    if (controller.signal.aborted) {
      throw new SandboxCancelledError({});
    }

    setOperation(null);
    if (input.mode === "new") {
      onCreated?.();
    }
    await handleNewThread(scopeProjectRef(prepared.environmentId, prepared.project.id), {
      preserveEnvironment: true,
    });
  } catch (error) {
    if (isSandboxCancelledError(error) || controller.signal.aborted) {
      setOperation(null);
      return;
    }
    const message =
      error instanceof Error
        ? error.message
        : (await getMessages())(msg("Could not open sandbox in S3 Code."));
    setOperation((previous) => ({
      targetLabel: previous?.targetLabel ?? input.displayLabel,
      stageLabel: input.failedLabel,
      logs: previous?.logs ?? [],
      error: message,
      running: false,
    }));
  } finally {
    if (abortControllerRef.current === controller) {
      abortControllerRef.current = null;
    }
  }
}

async function executeConnectAllSandboxesFlow(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxes: ReadonlyArray<SandboxEntry>;
  readonly abortControllerRef: { current: AbortController | null };
  readonly setOperation: Dispatch<SetStateAction<ActiveSandboxOperation | null>>;
  readonly targetLabel: string;
  readonly initialStageLabel: string;
  readonly formatProgressLabel: (completed: number, total: number) => string;
  readonly formatFailureStageLabel: (failedCount: number, total: number) => string;
  readonly formatSuccessTitle: (count: number) => string;
  readonly fallbackErrorLabel: string;
}) {
  const { hostEnvironmentId, sandboxes, abortControllerRef, setOperation } = input;
  if (sandboxes.length === 0) return;

  const controller = new AbortController();
  abortControllerRef.current = controller;
  setOperation({
    targetLabel: input.targetLabel,
    stageLabel: input.initialStageLabel,
    logs: [],
    error: null,
    running: true,
  });

  const total = sandboxes.length;
  let nextIndex = 0;
  let completed = 0;
  let connectedCount = 0;
  const failures: Array<{ readonly name: string; readonly message: string }> = [];
  const sandboxNameScript = getClientSettings().sandboxNameScript;

  const appendProgress = (line: string) => {
    setOperation((previous) => ({
      targetLabel: previous?.targetLabel ?? input.targetLabel,
      stageLabel: input.formatProgressLabel(completed, total),
      logs: appendLogLine(previous?.logs ?? [], line),
      error: null,
      running: true,
    }));
  };

  const runWorker = async () => {
    while (!controller.signal.aborted) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= sandboxes.length) return;
      const sandbox = sandboxes[index]!;
      const displayName = displaySandboxName(sandbox.name, sandboxNameScript);
      let lastStageMessage = "";
      try {
        const ensureEvent = await streamSandboxEnsure({
          environmentId: hostEnvironmentId,
          rpcInput: {
            mode: "existing",
            name: sandbox.name,
            profile: sandbox.profile,
          },
          signal: controller.signal,
          onEvent: (event) => {
            if (controller.signal.aborted) return;
            if (event.message && event.message !== lastStageMessage) {
              lastStageMessage = event.message;
              appendProgress(`[${displayName}] ${event.message}`);
            }
          },
        });
        await connectAndPrepareSandboxEnvironment({
          connection: ensureEvent.connection!,
          sandboxName: ensureEvent.sandboxName ?? sandbox.name,
          sourceEnvironmentId: hostEnvironmentId,
          signal: controller.signal,
          onStage: (_stage, message) => {
            if (controller.signal.aborted) return;
            if (message && message !== lastStageMessage) {
              lastStageMessage = message;
              appendProgress(`[${displayName}] ${message}`);
            }
          },
        });
        connectedCount += 1;
        completed += 1;
        appendProgress((await getMessages())(msg`[${{ sandbox: displayName }}] Connected`));
      } catch (error) {
        if (isSandboxCancelledError(error) || controller.signal.aborted) {
          return;
        }
        const message = error instanceof Error ? error.message : input.fallbackErrorLabel;
        failures.push({ name: displayName, message });
        completed += 1;
        appendProgress(
          (await getMessages())(msg`[${{ sandbox: displayName }}] Failed: ${{ message }}`),
        );
      }
    }
  };

  try {
    const workerCount = Math.min(CONNECT_ALL_CONCURRENCY, sandboxes.length);
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    if (controller.signal.aborted) {
      setOperation(null);
      return;
    }

    invalidateSandboxStatus(hostEnvironmentId, true);
    if (failures.length === 0) {
      setOperation(null);
      toastManager.add({
        type: "success",
        title: input.formatSuccessTitle(connectedCount),
      });
    } else {
      const errorSummary = failures
        .map((failure) => `${failure.name}: ${failure.message}`)
        .join("; ");
      setOperation((previous) => ({
        targetLabel: previous?.targetLabel ?? input.targetLabel,
        stageLabel: input.formatFailureStageLabel(failures.length, total),
        logs: previous?.logs ?? [],
        error: errorSummary,
        running: false,
      }));
    }
  } finally {
    if (abortControllerRef.current === controller) {
      abortControllerRef.current = null;
    }
  }
}

export function SandboxesPage({
  mode = "page",
  initialSearch = "",
}: {
  readonly initialSearch?: string;
  readonly mode?: "page" | "panel";
} = {}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();
  const threadShells = useQuietThreadShells();
  const draftThreadsByThreadKey = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const draftsByThreadKey = useComposerDraftStore((store) => store.draftsByThreadKey);
  const activeDispatches = useActiveSandboxDispatches();
  const pendingSignIns = usePendingChatProviderSignIns();
  const [expandedChatSandboxes, setExpandedChatSandboxes] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [copiedSandbox, setCopiedSandbox] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<string>({
    target: namedClipboardTarget("SSH command"),
    onCopy: (name) => setCopiedSandbox(name),
  });
  const copiedKey = isCopied ? copiedSandbox : null;

  const hostEnvironmentId = useSandboxHostEnvironmentId();

  const statusResult = useAtomValue(
    hostEnvironmentId
      ? sandboxEnvironment.status({
          environmentId: hostEnvironmentId,
          input: EMPTY_SANDBOX_STATUS_INPUT,
        })
      : NO_SANDBOX_STATUS_ATOM,
  );
  const sandboxNameScript = useClientSettings((settings) => settings.sandboxNameScript);
  const controlPlaneUrl = useClientSettings((settings) =>
    settings.sandboxControlPlaneUrl.trim().replace(/\/+$/, ""),
  );
  const controlPlaneSignIn = useAtomValue(
    hostEnvironmentId && controlPlaneUrl
      ? sandboxEnvironment.controlPlaneSignInState({
          environmentId: hostEnvironmentId,
          input: { url: controlPlaneUrl },
        })
      : NO_CONTROL_PLANE_SIGN_IN_ATOM,
  );
  const controlPlaneSignInData = selectEnvironmentQueryData(controlPlaneSignIn);
  const controlPlaneSignedOut = controlPlaneSignInData?.signedIn === false;
  const statusData: SandboxStatusResult | null = selectEnvironmentQueryData(statusResult);
  const currentOwnerIdentity: SandboxOwnerIdentity = {
    owner: statusData?.currentOwner,
    person: controlPlaneSignInData?.person,
    email: controlPlaneSignInData?.email,
  };
  const statusError = AsyncResult.isFailure(statusResult)
    ? thrownErrorMessage(Cause.squash(statusResult.cause), messages)
    : (statusData?.error ?? null);

  const catalogEntries = useAtomValue(environmentCatalog.catalogValueAtom).entries;
  const pluginCatalog = useSandboxPluginCatalog();

  const sleepSandbox = useAtomCommand(sandboxEnvironment.sleep, { reportFailure: false });
  const removeSandbox = useAtomCommand(sandboxEnvironment.remove, { reportFailure: false });
  const runPluginAction = useAtomCommand(sandboxEnvironment.runPluginAction, {
    reportFailure: false,
  });
  const syncSessions = useAtomCommand(sandboxEnvironment.syncSessions, { reportFailure: false });

  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [profileFilter, setProfileFilter] = useState<string>("__all__");
  const [searchQuery, setSearchQuery] = useState(initialSearch);
  const [sleepingSandboxesOpen, setSleepingSandboxesOpen] = useState(false);
  const [sleepingSandboxesToggledQuery, setSleepingSandboxesToggledQuery] = useState<string | null>(
    null,
  );
  const [otherSandboxesOpen, setOtherSandboxesOpen] = useState(false);
  const [otherSandboxesToggledQuery, setOtherSandboxesToggledQuery] = useState<string | null>(null);
  const [configuredProfilesOpen, setConfiguredProfilesOpen] = useState(false);
  const [createPanelOpen, setCreatePanelOpen] = useState(false);

  const [createProfile, setCreateProfile] = useState<string | undefined>(undefined);
  const [createProvider, setCreateProvider] = useState<string | undefined>(undefined);
  const [createNameSeed, setCreateNameSeed] = useState(randomUUID);
  const [createName, setCreateName] = useState("");
  const [createRepo, setCreateRepo] = useState("");
  const [createBranch, setCreateBranch] = useState("");
  const [mutatingSandbox, setMutatingSandbox] = useState<string | null>(null);
  const [settingDefaultProfile, setSettingDefaultProfile] = useState<string | null>(null);
  const [syncingSessions, setSyncingSessions] = useState(false);
  const [operation, setOperation] = useState<ActiveSandboxOperation | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const defaultProfileOverride = useSandboxDefaultProfileOverride();
  const profiles = statusData?.profiles ?? [];
  const sandboxes = statusData?.sandboxes ?? [];
  const defaultProfile = resolveEffectiveDefaultProfile(
    profiles,
    statusData?.defaultProfile ?? null,
    defaultProfileOverride,
  );
  const effectiveCreateProfile = resolveEffectiveProfile(profiles, defaultProfile, createProfile);
  // Where a new sandbox of that profile can be made: the profile's own provider first.
  const createProviders =
    profiles.find((profile) => profile.name === effectiveCreateProfile)?.providers ?? [];
  const effectiveCreateProvider = createProviders.some(
    (provider) => provider.name === createProvider,
  )
    ? createProvider
    : createProviders[0]?.name;

  const lastCreatedSandboxName = useLastCreatedSandboxName();

  const createNameError = validateDraftSandboxName(createName, messages);

  const draftChats: SandboxConnectedChatDraftLike[] = Object.entries(draftThreadsByThreadKey).map(
    ([draftId, session]) => {
      const composerDraft = draftsByThreadKey[draftId];
      return {
        draftId,
        environmentId: session.environmentId,
        ...(session.sandboxTarget ? { sandboxTarget: session.sandboxTarget } : {}),
        branch: session.branch,
        createdAt: session.createdAt,
        promotedTo: session.promotedTo ?? null,
        prompt: composerDraft?.prompt ?? "",
        hasUserContent: composerDraftHasUserContent(composerDraft),
      };
    },
  );

  const connectedChatsBySandboxName = new Map<string, ReadonlyArray<SandboxConnectedChat>>();
  for (const sandbox of sandboxes) {
    connectedChatsBySandboxName.set(
      sandbox.name,
      collectConnectedChatsForSandbox(
        {
          sandbox,
          catalogEntries,
          hostEnvironmentId,
          threads: threadShells,
          drafts: draftChats,
          activeDispatches,
          pendingSignIns,
        },
        messages,
      ),
    );
  }

  const toggleExpandedChats = (sandboxName: string) => {
    setExpandedChatSandboxes((previous) => {
      const next = new Set(previous);
      if (next.has(sandboxName)) {
        next.delete(sandboxName);
      } else {
        next.add(sandboxName);
      }
      return next;
    });
  };

  const openConnectedChat = (chat: SandboxConnectedChat) => {
    if (chat.kind === "thread" && chat.threadId) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(chat.environmentId, chat.threadId)),
      });
      return;
    }
    if (chat.kind === "draft" && chat.draftId) {
      void navigate({
        to: "/draft/$draftId",
        params: buildDraftThreadRouteParams(DraftId.make(chat.draftId)),
      });
    }
  };

  const rankedSandboxes = rankSandboxesForProject({
    sandboxes,
    preferredSandboxName: lastCreatedSandboxName,
    preferredOwner: currentOwnerIdentity,
  });
  const usageSummary = summarizeSandboxUsage({
    sandboxes,
    currentOwner: currentOwnerIdentity,
  });

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredSandboxes = rankedSandboxes.filter((sandbox) => {
    if (statusFilter !== "all" && sandbox.status !== statusFilter) return false;
    if (profileFilter !== "__all__" && sandbox.profile !== profileFilter) return false;
    if (!normalizedQuery) return true;
    if (initialSearch && searchQuery === initialSearch) return sandbox.name === initialSearch;
    const connectedChats = connectedChatsBySandboxName.get(sandbox.name) ?? [];
    return (
      sandbox.name.toLowerCase().includes(normalizedQuery) ||
      sandbox.profile.toLowerCase().includes(normalizedQuery) ||
      (sandbox.provider?.toLowerCase().includes(normalizedQuery) ?? false) ||
      (sandbox.owner?.toLowerCase().includes(normalizedQuery) ?? false) ||
      (sandbox.repo?.toLowerCase().includes(normalizedQuery) ?? false) ||
      (sandbox.branch?.toLowerCase().includes(normalizedQuery) ?? false) ||
      (sandbox.sshHost?.toLowerCase().includes(normalizedQuery) ?? false) ||
      Object.entries(sandbox.tags ?? {}).some(
        ([key, value]) =>
          key.toLowerCase().includes(normalizedQuery) ||
          value.toLowerCase().includes(normalizedQuery),
      ) ||
      connectedChats.some((chat) => chat.title.toLowerCase().includes(normalizedQuery))
    );
  });

  const { t3Sandboxes: filteredT3Sandboxes, otherSandboxes: filteredOtherSandboxes } =
    partitionT3Sandboxes(
      filteredSandboxes,
      (sandbox) => (connectedChatsBySandboxName.get(sandbox.name)?.length ?? 0) > 0,
    );
  const { awakeSandboxes: awakeT3Sandboxes, sleepingSandboxes: sleepingT3Sandboxes } =
    partitionSandboxesByStatus(filteredT3Sandboxes);
  const primaryT3Sandboxes = statusFilter === "asleep" ? sleepingT3Sandboxes : awakeT3Sandboxes;
  const collapsibleSleepingT3Sandboxes = statusFilter === "all" ? sleepingT3Sandboxes : [];
  const hasActiveFilters =
    statusFilter !== "all" || profileFilter !== "__all__" || normalizedQuery.length > 0;
  const autoExpandSleeping =
    normalizedQuery.length > 0 &&
    primaryT3Sandboxes.length === 0 &&
    collapsibleSleepingT3Sandboxes.length > 0;
  const effectiveSleepingSandboxesOpen =
    autoExpandSleeping && sleepingSandboxesToggledQuery !== normalizedQuery
      ? true
      : sleepingSandboxesOpen;
  const autoExpandOther =
    normalizedQuery.length > 0 &&
    primaryT3Sandboxes.length === 0 &&
    collapsibleSleepingT3Sandboxes.length === 0 &&
    filteredOtherSandboxes.length > 0;
  const effectiveOtherSandboxesOpen =
    autoExpandOther && otherSandboxesToggledQuery !== normalizedQuery ? true : otherSandboxesOpen;

  const awakeCount = sandboxes.filter((sandbox) => sandbox.status === "awake").length;
  const sleepingYoursCount = collapsibleSleepingT3Sandboxes.filter((sandbox) =>
    isSandboxOwnedByUser(sandbox, currentOwnerIdentity),
  ).length;
  const otherAwakeCount = filteredOtherSandboxes.filter(
    (sandbox) => sandbox.status === "awake",
  ).length;
  const otherYoursCount = filteredOtherSandboxes.filter((sandbox) =>
    isSandboxOwnedByUser(sandbox, currentOwnerIdentity),
  ).length;
  const disconnectedSandboxes = selectDisconnectedConnectableSandboxes({
    sandboxes: filteredT3Sandboxes,
    catalogEntries,
    hostEnvironmentId,
  });
  const disconnectedAsleepCount = disconnectedSandboxes.filter(
    (sandbox) => sandbox.status !== "awake",
  ).length;
  const isBusyOpening = Boolean(operation?.running);

  const cancelOperation = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setOperation(null);
  };

  const runOpenFlow = async (input: {
    readonly targetLabel: string;
    readonly mode: "new" | "existing";
    readonly name?: string;
    readonly nameSeed?: string;
    readonly profile?: string;
    readonly provider?: string;
    readonly repo?: string;
    readonly branch?: string;
  }) => {
    if (!hostEnvironmentId || isBusyOpening) return;
    const displayLabel = input.name
      ? displaySandboxName(input.name, sandboxNameScript)
      : input.targetLabel;
    await executeOpenSandboxFlow({
      hostEnvironmentId,
      targetLabel: input.targetLabel,
      displayLabel,
      mode: input.mode,
      ...(input.name ? { name: input.name } : input.nameSeed ? { nameSeed: input.nameSeed } : {}),
      ...(input.profile ? { profile: input.profile } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.repo ? { repo: input.repo } : {}),
      ...(input.branch ? { branch: input.branch } : {}),
      creatingLabel: gt`Creating sandbox…`,
      startingLabel: gt`Starting and connecting to ${{ sandbox: displayLabel }}…`,
      failedLabel: gt`Operation failed`,
      abortControllerRef,
      setOperation,
      handleNewThread,
      onCreated: () => {
        setCreatePanelOpen(false);
        setCreateName("");
        setCreateNameSeed(randomUUID());
        setCreateBranch("");
      },
    });
  };

  const handleConnectAllDisconnected = async () => {
    if (!hostEnvironmentId || isBusyOpening || disconnectedSandboxes.length === 0) return;
    const total = disconnectedSandboxes.length;
    await executeConnectAllSandboxesFlow({
      hostEnvironmentId,
      sandboxes: disconnectedSandboxes,
      abortControllerRef,
      setOperation,
      targetLabel:
        disconnectedAsleepCount > 0
          ? gt`Waking & connecting ${{ count: total }} sandboxes`
          : gt`Connecting ${{ count: total }} sandboxes`,
      initialStageLabel: gt`0 of ${{ total }} completed…`,
      formatProgressLabel: (completed, totalCount) =>
        gt`${{ completed }} of ${{ totalCount }} completed…`,
      formatFailureStageLabel: (failedCount, totalCount) =>
        gt`Finished with ${{ failedCount }} of ${{ totalCount }} failures`,
      formatSuccessTitle: (count) =>
        gt`${plural(
          { count },
          {
            one: part`Connected ${{ count }} sandbox`,
            other: part`Connected ${{ count }} sandboxes`,
          },
        )}`,
      fallbackErrorLabel: gt`Could not connect sandbox in S3 Code.`,
    });
  };

  const handleOpenExisting = async (sandbox: SandboxEntry) => {
    const connectedEnvId = matchSandboxConnectedEnvironment(sandbox, catalogEntries);
    if (sandbox.status === "awake" && connectedEnvId !== null) {
      const isLive =
        appAtomRegistry.get(environmentShell.statusAtom(connectedEnvId)) === "live" &&
        Option.isSome(
          appAtomRegistry.get(environmentShell.stateValueAtom(connectedEnvId)).snapshot,
        ) &&
        appAtomRegistry.get(serverEnvironment.configValueAtom(connectedEnvId)) !== null;
      if (isLive) {
        const sandboxProjects = readProjects().filter(
          (project) => project.environmentId === connectedEnvId,
        );
        const preferredProject =
          sandboxProjects.find((project) => project.workspaceRoot.startsWith("/work")) ??
          sandboxProjects[0];
        if (preferredProject) {
          recordSandboxEnvironmentId(connectedEnvId);
          await handleNewThread(scopeProjectRef(connectedEnvId, preferredProject.id), {
            preserveEnvironment: true,
          });
          return;
        }
      }
    }

    await runOpenFlow({
      targetLabel: sandbox.name,
      mode: "existing",
      name: sandbox.name,
      profile: sandbox.profile,
    });
  };

  const handleSleep = async (sandbox: SandboxEntry) => {
    if (!hostEnvironmentId) return;
    setMutatingSandbox(sandbox.name);
    const result = await sleepSandbox({
      environmentId: hostEnvironmentId,
      input: {
        name: sandbox.name,
        ...(sandbox.profile ? { profile: sandbox.profile } : {}),
      },
    });
    setMutatingSandbox(null);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not sleep ${{ sandbox: displaySandboxName(sandbox.name, sandboxNameScript) }}`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
        }),
      );
    }
  };

  const handleRemove = async (
    sandbox: SandboxEntry,
    options?: { readonly tree?: boolean; readonly descendantCount?: number },
  ) => {
    if (!hostEnvironmentId) return;
    const descendantCount = options?.descendantCount ?? 0;
    const useTree = Boolean(options?.tree || descendantCount > 0);
    const confirmed = await readLocalApi()?.dialogs.confirm(
      useTree
        ? messages(
            msg`Remove sandbox "${{ sandbox: displaySandboxName(sandbox.name, sandboxNameScript) }}" and its child sandboxes (${{ count: descendantCount }})? Any unpushed workspace changes inside them may be lost.`,
          )
        : messages(
            msg`Remove sandbox "${{ sandbox: displaySandboxName(sandbox.name, sandboxNameScript) }}"? Any unpushed workspace changes inside the sandbox may be lost.`,
          ),
      { variant: "destructive" },
    );
    if (!confirmed) return;

    setMutatingSandbox(sandbox.name);
    const result = await removeSandbox({
      environmentId: hostEnvironmentId,
      input: {
        name: sandbox.name,
        ...(sandbox.profile ? { profile: sandbox.profile } : {}),
        force: true,
        ...(useTree ? { tree: true } : {}),
      },
    });
    setMutatingSandbox(null);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not remove ${{ sandbox: displaySandboxName(sandbox.name, sandboxNameScript) }}`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
        }),
      );
    }
  };

  const handleRunPluginAction = async (
    sandbox: SandboxEntry,
    action: ResolvedSandboxPluginAction,
  ) => {
    if (!hostEnvironmentId) return;
    if (action.confirm) {
      const confirmed = await readLocalApi()?.dialogs.confirm(
        messages(
          msg`Run "${{ action: action.label }}" on sandbox "${{ sandbox: displaySandboxName(sandbox.name, sandboxNameScript) }}"?`,
        ),
        action.tone === "danger" ? { variant: "destructive" } : undefined,
      );
      if (!confirmed) return;
    }

    setMutatingSandbox(sandbox.name);
    const result = await runPluginAction({
      environmentId: hostEnvironmentId,
      input: {
        name: sandbox.name,
        command: action.command,
        ...(sandbox.profile ? { profile: sandbox.profile } : {}),
        ...(action.scope === "tree" ? { tree: true } : {}),
      },
    });
    setMutatingSandbox(null);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not run ${{ action: action.label }} on ${{ sandbox: displaySandboxName(sandbox.name, sandboxNameScript) }}`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
        }),
      );
      return;
    }
    if (result._tag === "Success") {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: action.label,
          description: result.value.message,
        }),
      );
    }
  };

  const handleSyncSessions = async () => {
    if (!hostEnvironmentId || syncingSessions) return;
    setSyncingSessions(true);
    const result = await syncSessions({
      environmentId: hostEnvironmentId,
      input: {},
    });
    setSyncingSessions(false);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not sync shared sessions`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
        }),
      );
      return;
    }
    if (!result.value.enabled) {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Shared sessions are not enabled`,
          description: result.value.message ?? gt`Enable the sessions plugin in your sbx config.`,
        }),
      );
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Shared sessions synced`,
        description: gt`Uploaded ${result.value.uploaded.length}, downloaded ${result.value.downloaded.length}, reloaded ${result.value.reloaded.length}.`,
      }),
    );
  };

  const handleSetDefaultProfile = async (profileName: string) => {
    if (settingDefaultProfile !== null) return;
    setSettingDefaultProfile(profileName);
    await updateClientSettings({ sandboxDefaultProfile: profileName });
    setSettingDefaultProfile(null);
  };

  const handleResetDefaultProfile = async () => {
    if (settingDefaultProfile !== null) return;
    setSettingDefaultProfile("");
    await updateClientSettings({ sandboxDefaultProfile: "" });
    setSettingDefaultProfile(null);
  };

  const handleCreateSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!effectiveCreateProfile || createNameError || isBusyOpening) return;
    const trimmedName = createName.trim();
    const trimmedRepo = createRepo.trim();
    const trimmedBranch = createBranch.trim();
    await runOpenFlow({
      targetLabel: trimmedName || effectiveCreateProfile,
      mode: "new",
      ...(trimmedName ? { name: trimmedName } : { nameSeed: createNameSeed }),
      profile: effectiveCreateProfile,
      // Only when it is not the profile's own: that one is what `sbx up` picks anyway.
      ...(effectiveCreateProvider && effectiveCreateProvider !== createProviders[0]?.name
        ? { provider: effectiveCreateProvider }
        : {}),
      ...(trimmedRepo ? { repo: trimmedRepo } : {}),
      ...(trimmedBranch ? { branch: trimmedBranch } : {}),
    });
  };

  const statusBadges = statusData?.available ? (
    <div className="flex items-center gap-1.5">
      {usageSummary.hasKnownOwner &&
      usageSummary.hasOwnedSandboxes &&
      usageSummary.hasOtherOwners ? (
        <Badge size="sm" variant="secondary">
          <T>
            <Var>{usageSummary.yours.total}</Var> yours
          </T>
        </Badge>
      ) : null}
      <Badge size="sm" variant={awakeCount > 0 ? "success" : "secondary"}>
        <T>
          <Var>{awakeCount}</Var> awake
        </T>
      </Badge>
      <Badge size="sm" variant="outline">
        <T>
          <Var>{sandboxes.length}</Var> total
        </T>
      </Badge>
    </div>
  ) : null;

  const headerControls = (
    <div
      className={cn("flex items-center gap-1.5", mode === "page" && "[-webkit-app-region:no-drag]")}
      {...(mode === "page" ? { "data-workspace-titlebar-controls": "" } : {})}
    >
      {hostEnvironmentId && statusData?.available && disconnectedSandboxes.length > 0 ? (
        <Button
          size="xs"
          variant="outline"
          disabled={isBusyOpening || mutatingSandbox !== null}
          onClick={() => void handleConnectAllDisconnected()}
        >
          <PlayIcon className="size-3.5" aria-hidden="true" />
          {disconnectedAsleepCount > 0
            ? gt`Wake & connect all (${{ count: disconnectedSandboxes.length }})`
            : gt`Connect all (${{ count: disconnectedSandboxes.length }})`}
        </Button>
      ) : null}
      {hostEnvironmentId && statusData?.available ? (
        <Button
          size="xs"
          variant="outline"
          disabled={syncingSessions}
          onClick={() => void handleSyncSessions()}
        >
          <RefreshIcon refreshing={syncingSessions} className="size-3.5" />
          <T>Sync sessions</T>
        </Button>
      ) : null}
      {hostEnvironmentId ? (
        <Button
          size="xs"
          variant="outline"
          disabled={statusResult.waiting}
          onClick={() => invalidateSandboxStatus(hostEnvironmentId, true)}
        >
          <RefreshIcon refreshing={statusResult.waiting} className="size-3.5" />
          <T>Refresh</T>
        </Button>
      ) : null}
      <Button
        size="xs"
        variant={createPanelOpen ? "secondary" : "default"}
        disabled={!statusData?.available}
        onClick={() => setCreatePanelOpen((current) => !current)}
      >
        <PlusIcon className="size-3.5" aria-hidden="true" />
        <T>New sandbox</T>
      </Button>
    </div>
  );

  const bodyContent = (
    <>
      {operation ? (
        <div
          className={cn(
            "flex flex-col gap-2.5 rounded-xl border p-4",
            operation.error
              ? "border-destructive/35 bg-destructive/[0.06]"
              : "border-primary/30 bg-primary/[0.05]",
          )}
        >
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              {operation.running ? (
                <LoaderCircleIcon
                  ref={observeVisibleAnimation}
                  className="size-4 shrink-0 motion-safe:visible-animate-spin text-primary"
                  aria-hidden="true"
                />
              ) : (
                <AlertCircleIcon
                  className="size-4 shrink-0 text-destructive-foreground"
                  aria-hidden="true"
                />
              )}
              <div className="min-w-0">
                <div className="truncate font-medium text-foreground text-sm">
                  {operation.targetLabel}
                </div>
                <div className="truncate text-muted-foreground text-xs">
                  {operation.error ?? operation.stageLabel}
                </div>
              </div>
            </div>
            {operation.running ? (
              <Button size="xs" variant="ghost" onClick={cancelOperation}>
                <T>Cancel</T>
              </Button>
            ) : (
              <Button size="xs" variant="ghost" onClick={() => setOperation(null)}>
                <T>Dismiss</T>
              </Button>
            )}
          </div>

          {operation.logs.length > 0 ? (
            <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-all rounded-lg border border-border/60 bg-background/75 p-2.5 font-mono text-2xs leading-relaxed text-muted-foreground">
              {operation.logs.join("\n")}
            </pre>
          ) : null}
        </div>
      ) : null}

      {createPanelOpen && statusData?.available ? (
        <form
          onSubmit={(event) => void handleCreateSubmit(event)}
          className="flex flex-col gap-3 rounded-xl border border-border bg-card/60 p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-medium text-foreground text-sm">
              <T>Create & Open Sandbox</T>
            </h2>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setCreatePanelOpen(false)}
            >
              <T>Close</T>
            </Button>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="flex flex-col gap-1">
              <label className="font-medium text-xs text-muted-foreground">
                <T>Profile</T>
              </label>
              {profiles.length > 0 ? (
                <Select
                  value={effectiveCreateProfile ?? ""}
                  onValueChange={(value) => {
                    if (typeof value === "string" && value.length > 0) {
                      setCreateProfile(value);
                      setCreateProvider(undefined);
                    }
                  }}
                >
                  <SelectTrigger size="xs">
                    <SelectValue>{effectiveCreateProfile ?? gt`Select profile`}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup matchTriggerWidth>
                    {profiles.map((profile) => (
                      <SelectItem key={profile.name} value={profile.name}>
                        {profile.name === defaultProfile
                          ? profile.provider
                            ? gt`${{ name: profile.name }} (${{ provider: profile.provider }} · default)`
                            : gt`${{ name: profile.name }} (default)`
                          : profile.provider
                            ? `${profile.name} (${profile.provider})`
                            : profile.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : (
                <div className="rounded-md border border-border px-2.5 py-1.5 text-xs text-muted-foreground">
                  <T>No profiles found</T>
                </div>
              )}
            </div>

            {createProviders.length > 1 ? (
              <div className="flex flex-col gap-1">
                <label className="font-medium text-xs text-muted-foreground">
                  <T>Runs on</T>
                </label>
                <Select
                  value={effectiveCreateProvider ?? ""}
                  onValueChange={(value) => {
                    if (typeof value === "string" && value.length > 0) {
                      setCreateProvider(value);
                    }
                  }}
                >
                  <SelectTrigger size="xs" aria-label={gt`Runs on`}>
                    <SelectValue>
                      <SandboxProviderLabel
                        name={effectiveCreateProvider ?? ""}
                        description={
                          createProviders.find(
                            (provider) => provider.name === effectiveCreateProvider,
                          )?.description ??
                          effectiveCreateProvider ??
                          ""
                        }
                      />
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup matchTriggerWidth>
                    {createProviders.map((provider, index) => (
                      <SelectItem key={provider.name} value={provider.name}>
                        <SandboxProviderLabel
                          name={provider.name}
                          description={
                            index === 0
                              ? gt`${{ provider: provider.description }} (default)`
                              : provider.description
                          }
                        />
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}

            <div className="flex flex-col gap-1">
              <label
                htmlFor="sandboxes-create-name"
                className="font-medium text-xs text-muted-foreground"
              >
                <T>Name (optional)</T>
              </label>
              <SandboxNameInput
                id="sandboxes-create-name"
                value={createName}
                seed={createNameSeed}
                sandboxes={sandboxes}
                disabled={isBusyOpening}
                invalid={!!createNameError}
                onChange={(name, seed) => {
                  setCreateName(name);
                  setCreateNameSeed(seed);
                }}
              />
              {createNameError ? (
                <span className="text-2xs text-destructive-foreground">{createNameError}</span>
              ) : null}
            </div>

            <div className="flex flex-col gap-1">
              <label
                htmlFor="sandboxes-create-repo"
                className="font-medium text-xs text-muted-foreground"
              >
                <T>Repo URL (optional)</T>
              </label>
              <Input
                id="sandboxes-create-repo"
                size="compact"
                value={createRepo}
                placeholder="https://github.com/owner/repo"
                onChange={(event) => setCreateRepo(event.target.value)}
              />
            </div>

            <div className="flex flex-col gap-1">
              <label
                htmlFor="sandboxes-create-branch"
                className="font-medium text-xs text-muted-foreground"
              >
                <T>Branch (optional)</T>
              </label>
              <Input
                id="sandboxes-create-branch"
                size="compact"
                value={createBranch}
                placeholder="main"
                onChange={(event) => setCreateBranch(event.target.value)}
              />
            </div>
          </div>

          <div className="flex items-center justify-end gap-2">
            <Button
              type="submit"
              size="sm"
              disabled={!effectiveCreateProfile || Boolean(createNameError) || isBusyOpening}
            >
              <PlayIcon className="size-3.5" aria-hidden="true" />
              <T>Create & Open</T>
            </Button>
          </div>
        </form>
      ) : null}

      {hostEnvironmentId === null ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ServerIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Host environment unavailable</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Connect to your local S3 Code server to inspect and manage sbxctl sandboxes.</T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : statusData && !statusData.available ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <TerminalIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Sandboxes unavailable</T>
            </EmptyTitle>
            <EmptyDescription>
              {statusData.error ??
                gt`Install sbxctl (sbx) on the host machine or set a control plane in Settings → Connections to manage sandboxes.`}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button
              size="sm"
              variant="outline"
              onClick={() => invalidateSandboxStatus(hostEnvironmentId, true)}
            >
              <RefreshIcon refreshing={statusResult.waiting} className="size-3.5" />
              <T>Check again</T>
            </Button>
          </EmptyContent>
        </Empty>
      ) : statusError && !statusData ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <AlertCircleIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Could not load sandboxes</T>
            </EmptyTitle>
            <EmptyDescription>{statusError}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            {controlPlaneUrl && controlPlaneSignedOut ? (
              <ControlPlaneSignInButton environmentId={hostEnvironmentId} url={controlPlaneUrl} />
            ) : (
              <Button
                size="sm"
                variant="outline"
                onClick={() => invalidateSandboxStatus(hostEnvironmentId, true)}
              >
                <RefreshIcon refreshing={statusResult.waiting} className="size-3.5" />
                <T>Retry</T>
              </Button>
            )}
          </EmptyContent>
        </Empty>
      ) : (
        <>
          {statusData?.error ? (
            <div className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground">
              {statusData.error}
            </div>
          ) : null}
          {sandboxes.length > 0 ? (
            <>
              <SandboxUsageSummary summary={usageSummary} mode={mode} />
              <Separator />
            </>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <ToggleGroup
              variant="segmented"
              value={[statusFilter]}
              onValueChange={(values) => {
                const next = values.find(
                  (entry): entry is StatusFilter =>
                    entry === "all" || entry === "awake" || entry === "asleep",
                );
                if (next) setStatusFilter(next);
              }}
            >
              <Toggle value="all" variant="segmented">
                <T>All</T>
              </Toggle>
              <Toggle value="awake" variant="segmented">
                <T>Awake</T>
              </Toggle>
              <Toggle value="asleep" variant="segmented">
                <T>Asleep</T>
              </Toggle>
            </ToggleGroup>

            {profiles.length > 0 ? (
              <div className="w-44">
                <Select
                  value={profileFilter}
                  onValueChange={(value) => {
                    if (typeof value === "string" && value.length > 0) {
                      setProfileFilter(value);
                    }
                  }}
                >
                  <SelectTrigger size="xs">
                    <SelectValue>
                      {profileFilter === "__all__" ? gt`All profiles` : profileFilter}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup matchTriggerWidth>
                    <SelectItem value="__all__">
                      <T>All profiles</T>
                    </SelectItem>
                    {profiles.map((profile) => (
                      <SelectItem key={profile.name} value={profile.name}>
                        {profile.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}

            <div className="min-w-48 flex-1">
              <Input
                size="compact"
                type="search"
                value={searchQuery}
                placeholder={gt`Filter sandboxes by name, repo, branch, or host…`}
                onChange={(event) => setSearchQuery(event.target.value)}
              />
            </div>
          </div>

          {filteredT3Sandboxes.length === 0 && filteredOtherSandboxes.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <BoxIcon />
                </EmptyMedia>
                <EmptyTitle>
                  {sandboxes.length === 0 ? <T>No sandboxes yet</T> : <T>No matching sandboxes</T>}
                </EmptyTitle>
                <EmptyDescription>
                  {sandboxes.length === 0 ? (
                    <T>
                      Create a sandbox to clone a repo, boot S3 Code inside an isolated VM, and run
                      prompts remotely.
                    </T>
                  ) : (
                    <T>Adjust your status, profile, or search filters to view sandboxes.</T>
                  )}
                </EmptyDescription>
              </EmptyHeader>
              {sandboxes.length === 0 && profiles.length > 0 ? (
                <EmptyContent>
                  <Button size="sm" onClick={() => setCreatePanelOpen(true)}>
                    <PlusIcon className="size-3.5" aria-hidden="true" />
                    <T>Create sandbox</T>
                  </Button>
                </EmptyContent>
              ) : null}
            </Empty>
          ) : (
            <div className="flex flex-col gap-3">
              {primaryT3Sandboxes.length > 0 ? (
                <SandboxCardGrid
                  sandboxes={primaryT3Sandboxes}
                  allSandboxes={sandboxes}
                  profiles={profiles}
                  pluginCatalog={pluginCatalog}
                  mode={mode}
                  catalogEntries={catalogEntries}
                  lastCreatedSandboxName={lastCreatedSandboxName}
                  mutatingSandbox={mutatingSandbox}
                  isBusyOpening={isBusyOpening}
                  copiedKey={copiedKey}
                  connectedChatsBySandboxName={connectedChatsBySandboxName}
                  expandedChatSandboxes={expandedChatSandboxes}
                  currentOwnerIdentity={currentOwnerIdentity}
                  onToggleExpandedChats={toggleExpandedChats}
                  onOpenConnectedChat={openConnectedChat}
                  onCopySshCommand={(command, name) => copyToClipboard(command, name)}
                  onSleep={(entry) => void handleSleep(entry)}
                  onRemove={(entry, options) => void handleRemove(entry, options)}
                  onRunPluginAction={(entry, action) => void handleRunPluginAction(entry, action)}
                  onOpenExisting={(entry) => void handleOpenExisting(entry)}
                />
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border/80 bg-card/30 px-4 py-4">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="font-medium text-foreground text-sm">
                      {collapsibleSleepingT3Sandboxes.length > 0 ? (
                        hasActiveFilters ? (
                          <T>No matching awake S3 Code sandboxes</T>
                        ) : (
                          <T>No awake S3 Code sandboxes</T>
                        )
                      ) : hasActiveFilters ? (
                        <T>No matching S3 Code sandboxes</T>
                      ) : (
                        <T>No S3 Code sandboxes yet</T>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {collapsibleSleepingT3Sandboxes.length > 0 ? (
                        hasActiveFilters ? (
                          <T>
                            Adjust your status, profile, or search filters, or expand sleeping
                            sandboxes below.
                          </T>
                        ) : (
                          <T>
                            All S3 Code sandboxes are asleep right now. Expand sleeping sandboxes
                            below to wake one, or create a new sandbox.
                          </T>
                        )
                      ) : hasActiveFilters ? (
                        <T>
                          Adjust your status, profile, or search filters, or expand all sandboxes
                          below.
                        </T>
                      ) : (
                        <T>
                          Sandboxes created in S3 Code appear here. Expand all sandboxes below to
                          inspect existing ones.
                        </T>
                      )}
                    </p>
                  </div>
                  {!hasActiveFilters && profiles.length > 0 ? (
                    <Button size="xs" variant="outline" onClick={() => setCreatePanelOpen(true)}>
                      <PlusIcon className="size-3.5" aria-hidden="true" />
                      <T>New sandbox</T>
                    </Button>
                  ) : null}
                </div>
              )}

              {collapsibleSleepingT3Sandboxes.length > 0 ? (
                <Collapsible
                  open={effectiveSleepingSandboxesOpen}
                  onOpenChange={(nextOpen) => {
                    setSleepingSandboxesOpen(nextOpen);
                    setSleepingSandboxesToggledQuery(normalizedQuery);
                  }}
                >
                  <CollapsibleTrigger className="flex w-full items-center justify-between gap-2 rounded-lg border border-border/70 bg-card/40 px-3 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                    <span className="flex min-w-0 items-center gap-2">
                      <ChevronRightIcon
                        aria-hidden="true"
                        className={cn(
                          "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                          effectiveSleepingSandboxesOpen && "rotate-90",
                        )}
                      />
                      <MoonIcon
                        className="size-3.5 shrink-0 text-warning-foreground"
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        <T>Sleeping sandboxes</T>
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {sleepingYoursCount > 0 && usageSummary.hasOtherOwners ? (
                        <Badge size="sm" variant="warning">
                          <T>
                            <Var>{sleepingYoursCount}</Var> yours
                          </T>
                        </Badge>
                      ) : null}
                      <Badge size="sm" variant="outline">
                        {collapsibleSleepingT3Sandboxes.length}
                      </Badge>
                    </span>
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <SandboxCardGrid
                      sandboxes={collapsibleSleepingT3Sandboxes}
                      allSandboxes={sandboxes}
                      profiles={profiles}
                      pluginCatalog={pluginCatalog}
                      mode={mode}
                      className="pt-3"
                      catalogEntries={catalogEntries}
                      lastCreatedSandboxName={lastCreatedSandboxName}
                      mutatingSandbox={mutatingSandbox}
                      isBusyOpening={isBusyOpening}
                      copiedKey={copiedKey}
                      connectedChatsBySandboxName={connectedChatsBySandboxName}
                      expandedChatSandboxes={expandedChatSandboxes}
                      currentOwnerIdentity={currentOwnerIdentity}
                      onToggleExpandedChats={toggleExpandedChats}
                      onOpenConnectedChat={openConnectedChat}
                      onCopySshCommand={(command, name) => copyToClipboard(command, name)}
                      onSleep={(entry) => void handleSleep(entry)}
                      onRemove={(entry, options) => void handleRemove(entry, options)}
                      onRunPluginAction={(entry, action) =>
                        void handleRunPluginAction(entry, action)
                      }
                      onOpenExisting={(entry) => void handleOpenExisting(entry)}
                    />
                  </CollapsiblePanel>
                </Collapsible>
              ) : null}

              {filteredOtherSandboxes.length > 0 ? (
                <Collapsible
                  open={effectiveOtherSandboxesOpen}
                  onOpenChange={(nextOpen) => {
                    setOtherSandboxesOpen(nextOpen);
                    setOtherSandboxesToggledQuery(normalizedQuery);
                  }}
                >
                  <CollapsibleTrigger className="flex w-full items-center justify-between gap-2 rounded-lg border border-border/70 bg-card/40 px-3 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                    <span className="flex min-w-0 items-center gap-2">
                      <ChevronRightIcon
                        aria-hidden="true"
                        className={cn(
                          "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                          effectiveOtherSandboxesOpen && "rotate-90",
                        )}
                      />
                      <span className="truncate">
                        {primaryT3Sandboxes.length === 0 &&
                        collapsibleSleepingT3Sandboxes.length === 0 ? (
                          <T>All sandboxes</T>
                        ) : (
                          <T>Other sandboxes</T>
                        )}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {otherYoursCount > 0 && usageSummary.hasOtherOwners ? (
                        <Badge size="sm" variant="secondary">
                          <T>
                            <Var>{otherYoursCount}</Var> yours
                          </T>
                        </Badge>
                      ) : null}
                      {otherAwakeCount > 0 ? (
                        <Badge size="sm" variant="success">
                          <T>
                            <Var>{otherAwakeCount}</Var> awake
                          </T>
                        </Badge>
                      ) : null}
                      <Badge size="sm" variant="outline">
                        {filteredOtherSandboxes.length}
                      </Badge>
                    </span>
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <SandboxCardGrid
                      sandboxes={filteredOtherSandboxes}
                      allSandboxes={sandboxes}
                      profiles={profiles}
                      pluginCatalog={pluginCatalog}
                      mode={mode}
                      className="pt-3"
                      catalogEntries={catalogEntries}
                      lastCreatedSandboxName={lastCreatedSandboxName}
                      mutatingSandbox={mutatingSandbox}
                      isBusyOpening={isBusyOpening}
                      copiedKey={copiedKey}
                      connectedChatsBySandboxName={connectedChatsBySandboxName}
                      expandedChatSandboxes={expandedChatSandboxes}
                      currentOwnerIdentity={currentOwnerIdentity}
                      onToggleExpandedChats={toggleExpandedChats}
                      onOpenConnectedChat={openConnectedChat}
                      onCopySshCommand={(command, name) => copyToClipboard(command, name)}
                      onSleep={(entry) => void handleSleep(entry)}
                      onRemove={(entry, options) => void handleRemove(entry, options)}
                      onRunPluginAction={(entry, action) =>
                        void handleRunPluginAction(entry, action)
                      }
                      onOpenExisting={(entry) => void handleOpenExisting(entry)}
                    />
                  </CollapsiblePanel>
                </Collapsible>
              ) : null}
            </div>
          )}

          {profiles.length > 0 ? (
            <section className="flex flex-col pt-1">
              <Collapsible open={configuredProfilesOpen} onOpenChange={setConfiguredProfilesOpen}>
                <CollapsibleTrigger className="flex w-full items-center justify-between gap-2 rounded-lg border border-border/70 bg-card/40 px-3 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                  <span className="flex min-w-0 items-center gap-2">
                    <ChevronRightIcon
                      aria-hidden="true"
                      className={cn(
                        "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                        configuredProfilesOpen && "rotate-90",
                      )}
                    />
                    <span className="truncate">
                      <T>Configured profiles</T>
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    <Badge size="sm" variant="outline">
                      {profiles.length}
                    </Badge>
                  </span>
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <div
                    className={cn(
                      "pt-2.5",
                      mode === "panel"
                        ? "flex flex-col gap-2"
                        : "grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3",
                    )}
                  >
                    {profiles.map((profile) => {
                      const isDefaultProfile = profile.name === defaultProfile;
                      return (
                        <div
                          key={profile.name}
                          className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-card/35 px-3 py-2.5 text-xs"
                        >
                          <div className="flex min-h-6 items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate font-medium text-foreground">
                                {profile.name}
                              </span>
                              {isDefaultProfile ? (
                                <Badge size="sm" variant="secondary">
                                  <T>Default</T>
                                </Badge>
                              ) : null}
                            </div>
                            {!profile.error && !isDefaultProfile ? (
                              <Button
                                size="xs"
                                variant="ghost-muted"
                                className="shrink-0"
                                disabled={settingDefaultProfile !== null}
                                onClick={() => void handleSetDefaultProfile(profile.name)}
                              >
                                <T>Set as default</T>
                              </Button>
                            ) : defaultProfileOverride === profile.name ? (
                              <Button
                                size="xs"
                                variant="ghost-muted"
                                className="shrink-0"
                                disabled={settingDefaultProfile !== null}
                                onClick={() => void handleResetDefaultProfile()}
                              >
                                <T>Reset default</T>
                              </Button>
                            ) : null}
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0 truncate text-2xs text-muted-foreground">
                              {profile.provider ? `${profile.provider} · ` : ""}
                              <T>
                                <Var>{profile.sandboxCount}</Var> sandboxes
                              </T>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              {profile.hasS3Plugin ? (
                                <Badge size="sm" variant="info">
                                  s3
                                </Badge>
                              ) : null}
                              {profile.hasT3Plugin ? (
                                <Badge size="sm" variant="info">
                                  t3
                                </Badge>
                              ) : null}
                              {profile.hasSshPlugin ? (
                                <Badge size="sm" variant="secondary">
                                  ssh
                                </Badge>
                              ) : null}
                              {profile.hasTailscalePlugin ? (
                                <Badge size="sm" variant="secondary">
                                  tailscale
                                </Badge>
                              ) : null}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            </section>
          ) : null}
        </>
      )}
    </>
  );

  if (mode === "panel") {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <BoxIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate font-medium text-xs">
              <T>Sandboxes</T>
            </span>
            {statusBadges}
          </div>
          {headerControls}
        </div>
        <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <div className="flex flex-col gap-3 p-3">{bodyContent}</div>
        </div>
      </div>
    );
  }

  return (
    <SidebarInset className="min-h-0 flex-1 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="relative bg-background">
        <WorkspaceBreadcrumb ariaLabel={gt`Sandboxes breadcrumb`}>
          <WorkspaceBreadcrumbItem current>
            <h1 className="flex items-center gap-2 truncate">
              <BoxIcon className="size-4 text-muted-foreground" aria-hidden="true" />
              <span>
                <T>Sandboxes</T>
              </span>
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        {statusBadges}
        <div className="min-w-0 flex-1" />
        {headerControls}
      </WorkspacePageHeader>

      <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <WorkspacePageContainer width="expanded" className="min-h-full gap-5 py-5">
          {bodyContent}
        </WorkspacePageContainer>
      </div>
    </SidebarInset>
  );
}
