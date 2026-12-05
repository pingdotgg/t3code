import { useAtomValue } from "@effect/atom-react";
import type {
  BotMcpAuthMode,
  BotMcpBotSwitch,
  BotMcpConnection,
  BotMcpConnectionState,
  BotProfile,
  BotSignInCard as BotSignInCardValue,
  EnvironmentId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { RefreshCwIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { BotAvatar } from "./BotAvatar";
import { BotSignInCard } from "./BotSignInCard";

const STATE_BADGES: Readonly<
  Record<BotMcpConnectionState, { label: string; variant: "success" | "warning" | "error" }>
> = {
  connected: { label: msg("Connected"), variant: "success" },
  needs_sign_in: { label: msg("Needs sign-in"), variant: "warning" },
  sign_in_expired: { label: msg("Sign-in expired"), variant: "warning" },
  unreachable: { label: msg("Unreachable"), variant: "error" },
};

const AUTH_MODE_LABELS: Readonly<Record<Exclude<BotMcpAuthMode, "none">, string>> = {
  oauth: msg("OAuth"),
  bearer: msg("Bearer"),
  headers: msg("Headers"),
};

export function BotServiceRow({
  environmentId,
  connection,
  switches,
  bots,
  removable = false,
  liveCard = null,
}: {
  readonly environmentId: EnvironmentId;
  readonly connection: BotMcpConnection;
  readonly switches: ReadonlyArray<BotMcpBotSwitch>;
  /** The bots whose access this row toggles: every bot in Settings, one bot in its inspector. */
  readonly bots: ReadonlyArray<BotProfile>;
  readonly removable?: boolean;
  /** A waiting card the bot started, shown until this row starts its own. */
  readonly liveCard?: BotSignInCardValue | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const [card, setCard] = useState<BotSignInCardValue | null>(null);
  const [busy, setBusy] = useState(false);
  const canOperate = useAtomValue(
    botPlatformEnvironment.connectionsSetBotSwitch.permissionAtom(environmentId),
  );
  const setSwitch = useAtomCommand(botPlatformEnvironment.connectionsSetBotSwitch);
  const refresh = useAtomCommand(botPlatformEnvironment.connectionsRefresh);
  const signInStart = useAtomCommand(botPlatformEnvironment.signInStart);
  const remove = useAtomCommand(botPlatformEnvironment.connectionsRemove);
  const badge = STATE_BADGES[connection.state];
  const authMode = connection.authMode ?? "none";
  const isStaticAuth = authMode === "bearer" || authMode === "headers";
  const shownCard = card ?? (canOperate && !isStaticAuth ? liveCard : null);
  const enabledFor = (botId: string) =>
    switches.some(
      (entry) => entry.botId === botId && entry.connectionId === connection.id && entry.enabled,
    );
  const onlyBot = bots.length === 1 ? bots[0] : undefined;

  const startSignIn = async () => {
    setBusy(true);
    const result = await signInStart({
      environmentId,
      input: { connectionId: connection.id, ...(onlyBot ? { botId: onlyBot.id } : {}) },
    });
    setBusy(false);
    if (result._tag === "Success") setCard(result.value.card);
  };

  const refreshConnection = async () => {
    setBusy(true);
    await refresh({ environmentId, input: { connectionId: connection.id } });
    setBusy(false);
  };

  const confirmRemove = async () => {
    const confirmed = await (requestConfirmDialog(
      gt("Remove {name}? Every bot loses access and its sign-in is deleted.", {
        name: connection.name,
      }),
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setBusy(true);
    await remove({ environmentId, input: { connectionId: connection.id } });
    setBusy(false);
  };

  return (
    <li className="flex flex-col gap-2 px-3 py-3 sm:px-4">
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-medium text-foreground">{connection.name}</span>
            <Badge variant={badge.variant} size="sm">
              {m(badge.label)}
            </Badge>
            {authMode !== "none" ? (
              <Badge variant="outline" size="sm">
                {m(AUTH_MODE_LABELS[authMode])}
              </Badge>
            ) : null}
          </div>
          <span className="truncate font-mono text-xs text-muted-foreground">
            {connection.serverUrl}
          </span>
          <span className="text-xs text-muted-foreground">
            {gt("{count, plural, =1 {1 tool} other {{count} tools}}", {
              count: connection.tools.length,
            })}
          </span>
          {connection.lastError ? (
            <span className="text-xs text-destructive-foreground">{connection.lastError}</span>
          ) : null}
        </div>
        {canOperate ? (
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={busy}
            aria-label={gt("Refresh {name}", { name: connection.name })}
            onClick={() => void refreshConnection()}
          >
            <RefreshCwIcon />
          </Button>
        ) : null}
        {canOperate && !isStaticAuth && connection.state !== "connected" && shownCard === null ? (
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void startSignIn()}>
            <T>Sign in</T>
          </Button>
        ) : null}
        {canOperate && removable ? (
          <Button
            size="icon-xs"
            variant="ghost-destructive"
            disabled={busy}
            aria-label={gt("Remove {name}", { name: connection.name })}
            onClick={() => void confirmRemove()}
          >
            <Trash2Icon />
          </Button>
        ) : null}
      </div>
      {shownCard !== null ? (
        <BotSignInCard environmentId={environmentId} card={shownCard} onCardChange={setCard} />
      ) : null}
      {bots.length > 0 ? (
        <ul className="flex flex-col gap-1.5">
          {bots.map((bot) => (
            <li key={bot.id} className="flex items-center gap-2">
              <BotAvatar avatar={bot.avatar} size="xs" />
              <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                {onlyBot ? (
                  <T>
                    <Var>{bot.name}</Var> can use this service
                  </T>
                ) : (
                  bot.name
                )}
              </span>
              <Switch
                size="sm"
                aria-label={gt("Let {bot} use {service}", {
                  bot: bot.name,
                  service: connection.name,
                })}
                checked={enabledFor(bot.id)}
                disabled={!canOperate}
                onCheckedChange={(enabled) =>
                  void setSwitch({
                    environmentId,
                    input: { botId: bot.id, connectionId: connection.id, enabled },
                  })
                }
              />
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
