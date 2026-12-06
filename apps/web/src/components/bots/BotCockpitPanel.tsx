import { selectPendingBotDecisions } from "@t3tools/client-runtime/state/bot-platform-cockpit";
import type {
  BotCockpitAppSnapshot,
  BotCockpitAssetSummary,
  BotDecision,
  BotDecisionId,
  BotDecisionResolveInput,
  BotProfile,
  BotStateEntry,
  BotStateUpdatedBy,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, LayoutDashboardIcon, PlusIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { RefreshIcon } from "../ui/refresh-icon";
import { Spinner } from "../ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { BotAvatar } from "./BotAvatar";
import { BotDecisionQueue } from "./BotDecisionQueue";
import {
  buildCockpitStateMessage,
  COCKPIT_BRIDGE_MIN_ACTION_INTERVAL_MS,
  injectCockpitCsp,
  parseCockpitBridgeMessage,
} from "./botCockpitBridge";

type CockpitViewMode = "cockpit" | "state";

const UPDATED_BY_LABELS: Readonly<Record<BotStateUpdatedBy, string>> = {
  bot: msg("Bot"),
  user: msg("User"),
  system: msg("System"),
};

const BUILD_COCKPIT_PROMPT =
  'Build a clean, minimal Living Cockpit in app/index.html inside your workspace. Listen for window "message" events with type "t3bot:state" (which provides botId, versionHash, state, and decisions), post { type: "t3bot:ready" } on load, and use { type: "t3bot:sendPrompt", prompt } or { type: "t3bot:triggerRun", triggerId } for interactive actions. Decisions are always approved from the host UI.';

function formatShortVersionHash(versionHash: string | null | undefined): string | null {
  if (!versionHash) return null;
  const bare = versionHash.replace(/^sha256:/i, "").trim();
  return bare.length > 0 ? bare.slice(0, 8) : null;
}

function formatStateValue(valueJson: string): string {
  const trimmed = valueJson.trim();
  if (trimmed.length === 0) return "";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "string") return parsed;
    return JSON.stringify(parsed);
  } catch {
    return trimmed;
  }
}

function formatAssetSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function BotCockpitStateTable({
  entries,
  assets = [],
}: {
  readonly entries: ReadonlyArray<BotStateEntry>;
  readonly assets?: ReadonlyArray<BotCockpitAssetSummary>;
}) {
  const gt = useGT();
  const m = useMessages();

  return (
    <div className="flex flex-col gap-4 p-3" data-slot="bot-cockpit-state">
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-foreground">
            <T>Live state</T>
          </h3>
          <span className="text-xs text-muted-foreground tabular-nums">
            {gt("{count, plural, =1 {1 key} other {{count} keys}}", { count: entries.length })}
          </span>
        </div>
        {entries.length === 0 ? (
          <p className="rounded-lg border border-border px-3 py-4 text-center text-xs text-muted-foreground">
            <T>No state entries written yet.</T>
          </p>
        ) : (
          <div className="overflow-hidden rounded-lg border border-border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>
                    <T>Key</T>
                  </TableHead>
                  <TableHead>
                    <T>Value</T>
                  </TableHead>
                  <TableHead>
                    <T>Source</T>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {entries.map((entry) => {
                  const formattedValue = formatStateValue(entry.valueJson);
                  return (
                    <TableRow key={entry.key}>
                      <TableCell>
                        <span className="font-mono text-xs text-foreground">{entry.key}</span>
                      </TableCell>
                      <TableCell className="w-full max-w-0 whitespace-normal">
                        <span className="block break-all font-mono text-xs text-muted-foreground">
                          {formattedValue}
                        </span>
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <Badge variant="outline" size="sm">
                          {m(UPDATED_BY_LABELS[entry.updatedBy])}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </div>

      {assets.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-foreground">
              <T>Workspace app files</T>
            </h3>
            <span className="text-xs text-muted-foreground tabular-nums">{assets.length}</span>
          </div>
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
            {assets.map((asset) => (
              <li
                key={asset.path}
                className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs"
              >
                <span className="min-w-0 truncate font-mono text-foreground">{asset.path}</span>
                <span className="shrink-0 text-muted-foreground tabular-nums">
                  {formatAssetSize(asset.sizeBytes)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

export interface BotCockpitPanelProps {
  readonly bot: BotProfile;
  readonly snapshot: BotCockpitAppSnapshot | null;
  readonly decisions: ReadonlyArray<BotDecision>;
  readonly loading: boolean;
  readonly onRefresh: () => void;
  readonly onSendPrompt: (prompt: string) => void;
  readonly onResolveDecision: (input: BotDecisionResolveInput) => void;
  readonly onTriggerRun?: (triggerId?: string) => void;
  readonly busyDecisionId?: BotDecisionId | null;
  readonly protectedDomains?: ReadonlyArray<string>;
}

export function BotCockpitPanel({
  bot,
  snapshot,
  decisions,
  loading,
  onRefresh,
  onSendPrompt,
  onResolveDecision,
  onTriggerRun,
  busyDecisionId = null,
  protectedDomains,
}: BotCockpitPanelProps) {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const lastActionAtRef = useRef(0);
  const [view, setView] = useState<CockpitViewMode>("cockpit");
  const [decisionsExpanded, setDecisionsExpanded] = useState(false);

  const hasApp = Boolean(snapshot?.hasApp && snapshot.entryHtml);
  const activeView: CockpitViewMode = hasApp ? view : "cockpit";
  const pendingDecisions = selectPendingBotDecisions(decisions, nowMs);
  const shortHash = formatShortVersionHash(snapshot?.versionHash);
  const stateMessage =
    hasApp && snapshot !== null ? buildCockpitStateMessage(snapshot, decisions) : null;
  const hardenedSrcDoc =
    hasApp && snapshot?.entryHtml != null ? injectCockpitCsp(snapshot.entryHtml) : null;

  const pushStateToIframe = useStableCallback(() => {
    if (stateMessage === null) return;
    const frameWindow = iframeRef.current?.contentWindow;
    if (!frameWindow) return;
    // Sandboxed srcDoc iframes without allow-same-origin have an opaque origin, so "*" is required.
    frameWindow.postMessage(stateMessage, "*");
  });

  const canAcceptBridgeAction = (): boolean => {
    const iframe = iframeRef.current;
    if (iframe === null || document.activeElement !== iframe) return false;
    const activation = (navigator as Navigator & { userActivation?: { isActive?: boolean } })
      .userActivation;
    if (activation !== undefined && activation.isActive !== true) return false;
    const now = Date.now();
    if (now - lastActionAtRef.current < COCKPIT_BRIDGE_MIN_ACTION_INTERVAL_MS) return false;
    lastActionAtRef.current = now;
    return true;
  };

  const handleBridgeMessage = useStableCallback((event: MessageEvent) => {
    const frameWindow = iframeRef.current?.contentWindow;
    if (!frameWindow || event.source !== frameWindow) return;
    const message = parseCockpitBridgeMessage(event.data);
    if (message === null) return;

    switch (message.type) {
      case "t3bot:ready":
        pushStateToIframe();
        return;
      case "t3bot:sendPrompt":
        if (!canAcceptBridgeAction()) return;
        onSendPrompt(message.prompt);
        return;
      case "t3bot:triggerRun":
        if (!canAcceptBridgeAction()) return;
        onTriggerRun?.(message.triggerId);
        return;
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window postMessage events from the sandboxed cockpit iframe
  useEffect(() => {
    if (!hasApp || activeView !== "cockpit") return;
    window.addEventListener("message", handleBridgeMessage);
    return () => {
      window.removeEventListener("message", handleBridgeMessage);
    };
  }, [hasApp, activeView, handleBridgeMessage]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes latest bot state and decisions to the sandboxed cockpit iframe via postMessage
  useEffect(() => {
    if (activeView !== "cockpit" || stateMessage === null) return;
    const frameWindow = iframeRef.current?.contentWindow;
    if (!frameWindow) return;
    frameWindow.postMessage(stateMessage, "*");
  }, [activeView, stateMessage]);

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background"
      data-slot="bot-cockpit-panel"
      data-has-app={hasApp ? "true" : "false"}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <BotAvatar avatar={bot.avatar} size="sm" primary={bot.isPrimary} />
          <span className="truncate text-sm font-medium text-foreground">{bot.name}</span>
          {hasApp ? (
            <>
              <Badge variant="success" size="sm">
                <T>Live</T>
              </Badge>
              {shortHash ? (
                <Badge variant="outline" size="sm">
                  {shortHash}
                </Badge>
              ) : null}
            </>
          ) : (
            <Badge variant="secondary" size="sm">
              <T>No cockpit</T>
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {hasApp ? (
            <ToggleGroup
              aria-label={gt("Cockpit view")}
              value={[activeView]}
              onValueChange={(next) => {
                const selected = next[0];
                if (selected === "cockpit" || selected === "state") setView(selected);
              }}
            >
              <Toggle value="cockpit">
                <T>Cockpit</T>
              </Toggle>
              <Toggle value="state">
                <T>State</T>
              </Toggle>
            </ToggleGroup>
          ) : null}
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={loading}
            aria-label={gt("Refresh cockpit")}
            onClick={onRefresh}
          >
            <RefreshIcon refreshing={loading} />
          </Button>
        </div>
      </header>

      {pendingDecisions.length > 0 ? (
        <section
          className="flex shrink-0 flex-col gap-2 border-b border-border bg-muted/20 px-3 py-2"
          data-slot="bot-cockpit-decisions"
        >
          <button
            type="button"
            onClick={() => setDecisionsExpanded((current) => !current)}
            className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1 py-0.5 text-left text-xs font-medium text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <span className="flex items-center gap-1.5">
              <span>
                {gt("{count, plural, =1 {1 decision waiting} other {{count} decisions waiting}}", {
                  count: pendingDecisions.length,
                })}
              </span>
              <Badge variant="warning" size="sm">
                {pendingDecisions.length}
              </Badge>
            </span>
            {decisionsExpanded ? (
              <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
            )}
          </button>
          {decisionsExpanded ? (
            <div className="max-h-72 overflow-y-auto">
              <BotDecisionQueue
                decisions={pendingDecisions}
                onResolve={onResolveDecision}
                busyDecisionId={busyDecisionId}
                {...(protectedDomains !== undefined ? { protectedDomains } : {})}
                showFilter={false}
              />
            </div>
          ) : null}
        </section>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {loading && snapshot === null ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
            <Spinner size="md" tone="muted" />
            <span>
              <T>Loading cockpit…</T>
            </span>
          </div>
        ) : hasApp && snapshot !== null && hardenedSrcDoc !== null ? (
          activeView === "cockpit" ? (
            <iframe
              ref={iframeRef}
              key={`${snapshot.botId}:${snapshot.versionHash ?? "inline"}`}
              title={gt("{name} cockpit", { name: bot.name })}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              srcDoc={hardenedSrcDoc}
              onLoad={pushStateToIframe}
              className="min-h-0 w-full flex-1 border-0 bg-background"
              data-slot="bot-cockpit-frame"
            />
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <BotCockpitStateTable entries={snapshot.state} assets={snapshot.assets} />
            </div>
          )
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <Empty size="compact">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <LayoutDashboardIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <T>
                    No Living Cockpit for <Var>{bot.name}</Var> yet
                  </T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>
                    Bots can author an interactive dashboard at{" "}
                    <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
                      app/index.html
                    </code>{" "}
                    inside their workspace to surface live state, drafts, and one-tap decisions.
                  </T>
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" onClick={() => onSendPrompt(BUILD_COCKPIT_PROMPT)}>
                  <PlusIcon />
                  <T>Ask bot to build a Cockpit</T>
                </Button>
              </EmptyContent>
            </Empty>

            {snapshot !== null && snapshot.state.length > 0 ? (
              <div className="border-t border-border">
                <BotCockpitStateTable entries={snapshot.state} />
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
