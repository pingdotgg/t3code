import { plainErrorSentence } from "@t3tools/client-runtime/errors";
import {
  botRecentlyActive,
  type ConnectedBot,
  CONNECTED_BOT_ACCESS_LABELS,
  connectedBots,
  MCP_APPS,
  type McpAppId,
} from "@t3tools/client-runtime/bot-apps";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, PlugIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { ConnectionStatusDot } from "../components/ConnectionStatusDot";
import { MCP_APP_LOGOS } from "../components/mcp/mcpAppLogos";
import {
  AccessPicker,
  type Choice,
  ConnectStep,
  defaultLevel,
  GateMessage,
  GateScreen,
  useGate,
  useGrantableLevels,
} from "../components/mcp/botSetup";
import { AccessEnvironmentSelect } from "../components/settings/AccessEnvironmentSelect";
import { useAccessEnvironment } from "../components/settings/useAccessEnvironment";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { requestConfirmDialog } from "../confirmDialog";
import { isElectron } from "../env";
import { useNowMinute } from "../hooks/useNowMinute";
import { cn } from "../lib/utils";
import { authEnvironment } from "../state/auth";
import type { EnvironmentPresentation } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { openBots, readBotsSearch } from "./openBots";

/** The outside bots connected to Cue over MCP, and connecting another. */
export default function BotsPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const search = useLocation({ select: (location) => readBotsSearch(location.search) });
  const { candidates, environment } = useAccessEnvironment(search.machine ?? null);
  return (
    <SidebarInset className="isolate h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} />
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both text-foreground">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-4 pt-2 pb-12 sm:px-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h1 className="text-xl font-semibold tracking-tight">
                <T>Bots</T>
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">
                <T>
                  Connect the bots you already use. They can make tasks, read threads and start work
                  in Cue.
                </T>
              </p>
            </div>
            {environment !== null && candidates.length > 1 ? (
              <AccessEnvironmentSelect
                candidates={candidates}
                value={environment.environmentId}
                onChange={(machine) => void openBots(navigate, { ...search, machine })}
              />
            ) : null}
          </div>
          {environment === null ? (
            <GateMessage title={gt`Connect to an environment first.`} />
          ) : (
            <EnvironmentBots
              key={environment.environmentId}
              environment={environment}
              choice={
                search.app === "other"
                  ? "other"
                  : (MCP_APPS.find((app) => app.id === search.app && !app.hidden) ?? null)
              }
              onChoose={(app) => void openBots(navigate, { ...search, app })}
            />
          )}
        </div>
      </div>
    </SidebarInset>
  );
}

function SectionHeading({ children }: { readonly children: ReactNode }) {
  return <h2 className="mb-2 px-0.5 text-xs font-medium text-muted-foreground">{children}</h2>;
}

function EnvironmentBots({
  environment,
  choice,
  onChoose,
}: {
  readonly environment: EnvironmentPresentation;
  readonly choice: Choice | null;
  readonly onChoose: (app: McpAppId | "other" | undefined) => void;
}) {
  const environmentId = environment.environmentId;
  const m = useMessages();
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const access = useEnvironmentQuery(
    canRead ? authEnvironment.accessChanges({ environmentId, input: null }) : null,
    m,
  );
  const bots =
    access.data?.type === "snapshot" ? connectedBots(access.data.payload.clientSessions) : [];
  return (
    <>
      {bots.length > 0 ? <ConnectedList environmentId={environmentId} bots={bots} /> : null}
      {access.error === null ? null : (
        <p role="alert" className="text-sm text-destructive-foreground">
          {access.error}
        </p>
      )}
      <section>
        <SectionHeading>
          <T>Connect a bot</T>
        </SectionHeading>
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
          {MCP_APPS.filter((app) => !app.hidden).map((app) => (
            <BotTile
              key={app.id}
              name={app.name}
              icon={<BotLogo app={app} />}
              selected={choice === app}
              connected={bots.some((bot) => bot.app === app)}
              onSelect={() => onChoose(choice === app ? undefined : app.id)}
            />
          ))}
          <OtherTile
            selected={choice === "other"}
            onSelect={() => onChoose(choice === "other" ? undefined : "other")}
          />
        </div>
      </section>
      {choice === null ? null : (
        <SetupCard
          key={choice === "other" ? choice : choice.id}
          environment={environment}
          choice={choice}
        />
      )}
    </>
  );
}

function BotLogo({ app }: { readonly app: ConnectedBot["app"] }) {
  return app === null ? (
    <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground ring-1 ring-black/10 dark:ring-white/12">
      <PlugIcon className="size-4.5" aria-hidden />
    </span>
  ) : (
    <img
      src={MCP_APP_LOGOS[app.id]}
      alt=""
      className="size-10 shrink-0 rounded-lg ring-1 ring-black/10 dark:ring-white/12"
    />
  );
}

function ConnectedList({
  environmentId,
  bots,
}: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<ConnectedBot>;
}) {
  const gt = useGT();
  const canDisconnect = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  return (
    <section>
      <SectionHeading>{gt`Connected · ${{ count: bots.length }}`}</SectionHeading>
      <ul className="divide-y divide-border rounded-xl border border-border bg-card">
        {bots.map((bot) => (
          <ConnectedRow
            key={bot.sessionId}
            environmentId={environmentId}
            bot={bot}
            canDisconnect={canDisconnect}
          />
        ))}
      </ul>
    </section>
  );
}

function ConnectedRow({
  environmentId,
  bot,
  canDisconnect,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: ConnectedBot;
  readonly canDisconnect: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const revoke = useAtomCommand(authEnvironment.revokeClient, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const access = m(CONNECTED_BOT_ACCESS_LABELS[bot.access]);
  const since = bot.lastUsedAt ?? bot.connectedAt;
  const time = formatRelativeTimeLabel(DateTime.formatIso(since), m, now);
  const active = botRecentlyActive(bot, now);
  const disconnect = async () => {
    const confirmed = await (requestConfirmDialog(
      gt`Disconnect ${{ bot: bot.name }}? It loses access to Cue until you connect it again.`,
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setBusy(true);
    const result = await revoke({ environmentId, input: { sessionId: bot.sessionId } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not disconnect ${{ bot: bot.name }}`,
          description: plainErrorSentence(squashAtomCommandFailure(result), "disconnect the bot"),
        }),
      );
    }
  };
  return (
    <li className="flex items-center gap-3 px-3.5 py-3">
      <BotLogo app={bot.app} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{bot.name}</p>
        <p className="flex items-center gap-1 text-xs text-muted-foreground">
          <ConnectionStatusDot dotClassName={active ? "bg-success" : "bg-muted-foreground/40"} />
          {bot.lastUsedAt === null ? gt`Connected ${{ time }}` : gt`Active ${{ time }}`}
        </p>
        <p className="text-xs text-muted-foreground sm:hidden">{access}</p>
      </div>
      <span className="hidden sm:block">
        <Badge variant="secondary">{access}</Badge>
      </span>
      {canDisconnect ? (
        <Button
          size="sm"
          variant="ghost-muted"
          disabled={busy}
          aria-label={gt`Disconnect ${{ bot: bot.name }}`}
          onClick={() => void disconnect()}
        >
          <T>Disconnect</T>
        </Button>
      ) : null}
    </li>
  );
}

function BotTile({
  name,
  icon,
  selected,
  connected = false,
  onSelect,
}: {
  readonly name: string;
  readonly icon: ReactNode;
  readonly selected: boolean;
  readonly connected?: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        "relative flex min-w-0 cursor-pointer flex-col items-center gap-2 rounded-xl border border-border bg-card px-0.5 pt-3.5 pb-2.5 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        selected && "border-ring ring-3 ring-ring/25",
      )}
    >
      {icon}
      <span className="max-w-full truncate text-xs font-medium">{name}</span>
      {connected ? (
        <span
          role="img"
          aria-label={gt`Connected`}
          className="absolute top-1.5 right-1.5 flex size-4 items-center justify-center rounded-full bg-success text-white"
        >
          <CheckIcon className="size-2.5" strokeWidth={3} aria-hidden />
        </span>
      ) : null}
    </button>
  );
}

function OtherTile({
  selected,
  onSelect,
}: {
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  return (
    <BotTile
      name={gt`Something else…`}
      icon={
        <span className="flex size-10 items-center justify-center rounded-lg bg-secondary text-muted-foreground">
          <PlusIcon className="size-4.5" aria-hidden />
        </span>
      }
      selected={selected}
      onSelect={onSelect}
    />
  );
}

function SetupCard({
  environment,
  choice,
}: {
  readonly environment: EnvironmentPresentation;
  readonly choice: Choice;
}) {
  const gt = useGT();
  return (
    <section
      ref={(node) => node?.scrollIntoView({ block: "nearest" })}
      className="space-y-4 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex items-center gap-3">
        <BotLogo app={choice === "other" ? null : choice} />
        <h2 className="text-sm font-medium">
          {choice === "other" ? gt`Connect another bot` : gt`Connect ${{ bot: choice.name }}`}
        </h2>
      </div>
      {hasCloudPublicConfig() ? (
        <Setup environment={environment} choice={choice} />
      ) : (
        <GateMessage title={gt`Cue Connect is not available in this build.`} />
      )}
    </section>
  );
}

function Setup({
  environment,
  choice,
}: {
  readonly environment: EnvironmentPresentation;
  readonly choice: Choice;
}) {
  const gate = useGate(environment);
  const levels = useGrantableLevels(environment);
  const [picked, setPicked] = useState<AuthMcpClientAccess | null>(null);
  // The sign-in page asks for the level itself when it can.
  const hostedApproval =
    environment.serverConfig?.environment.capabilities.mcpHostedApproval === true;
  const access = hostedApproval ? null : (picked ?? defaultLevel(levels));
  if (gate.gate.kind !== "open") return <GateScreen environment={environment} gate={gate} />;
  return (
    <>
      {hostedApproval ? null : (
        <AccessPicker choice={choice} access={access} levels={levels} onPick={setPicked} />
      )}
      {hostedApproval || access !== null ? (
        <ConnectStep
          environment={environment}
          mcpUrl={gate.gate.mcpUrl}
          choice={choice}
          access={access}
        />
      ) : null}
    </>
  );
}
