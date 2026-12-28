import type { Bot } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { part, plural, T, useGT } from "gt-react";
import { PlugIcon } from "lucide-react";

import { Badge } from "../ui/badge";
import { Switch } from "../ui/switch";
import {
  ownerGatewayDraft,
  ownerGatewayState,
  setOwnerGatewayInherit,
  toggleOwnerGatewayServer,
  type BotDraft,
} from "./botEditor.logic";
import { BotOwnerGatewayOffer } from "./BotOwnerGatewayOffer";

/**
 * The owner's MCP gateway (Settings → MCP servers) as this bot uses it: on for new bots, servers
 * added later included, each one excludable. Turns other people start get none of it unless shared.
 * A bot made before the setting existed is off, and offered it once.
 */
export function BotOwnerGateway({
  environmentId,
  savedBot,
  draft,
  set,
  canOperate,
  gatewayServers,
}: {
  readonly environmentId: EnvironmentId;
  /** The bot as the server reports it now; undefined while creating one. */
  readonly savedBot: Bot | undefined;
  readonly draft: BotDraft;
  readonly set: (patch: Partial<BotDraft>) => void;
  readonly canOperate: boolean;
  readonly gatewayServers: ReadonlyArray<string>;
}) {
  const gt = useGT();
  const { included, available } = ownerGatewayState(draft, gatewayServers);
  if (!available) {
    return (
      <div className="px-3 py-3.5 sm:px-4">
        <p className="text-xs text-muted-foreground">
          <T>
            Team bots don't use your MCP gateway. They reach other systems through their own gateway
            only.
          </T>
        </p>
      </div>
    );
  }
  const count = included.length;
  return (
    <div className="space-y-3 px-3 py-3.5 sm:px-4">
      {savedBot === undefined ? null : (
        <BotOwnerGatewayOffer
          environmentId={environmentId}
          bot={savedBot}
          canOperate={canOperate}
          // The server now stores the answer; the draft follows it, so a later save keeps it.
          onAnswered={(answered) => set(ownerGatewayDraft(answered.toolPolicy.ownerGateway))}
        />
      )}
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <h3 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <PlugIcon className="size-3.5 text-muted-foreground" aria-hidden />
            {gt`Uses your MCP gateway (${plural(
              { count },
              { one: part`${{ count }} server`, other: part`${{ count }} servers` },
            )})`}
          </h3>
          <p className="max-w-2xl text-pretty text-xs leading-normal text-muted-foreground">
            <T>
              Your servers from Settings → MCP servers, with all their tools. Servers you add later
              are included. Click a server to leave it out.
            </T>
          </p>
        </div>
        <Switch
          checked={draft.ownerGatewayInherit}
          disabled={!canOperate}
          onCheckedChange={(checked) => set(setOwnerGatewayInherit(Boolean(checked)))}
          aria-label={gt`Use your MCP gateway`}
        />
      </div>
      {draft.ownerGatewayInherit ? (
        gatewayServers.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>You haven't added any MCP servers yet.</T>
          </p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {gatewayServers.map((serverName) => {
              const on = included.includes(serverName);
              return (
                <button
                  key={serverName}
                  type="button"
                  aria-pressed={on}
                  aria-label={on ? gt`Leave out ${{ serverName }}` : gt`Include ${{ serverName }}`}
                  disabled={!canOperate}
                  onClick={() => set(toggleOwnerGatewayServer(draft, serverName))}
                  className="cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Badge variant={on ? "default" : "outline"}>
                    <span className={on ? undefined : "line-through"}>{serverName}</span>
                  </Badge>
                </button>
              );
            })}
          </div>
        )
      ) : null}
      {draft.ownerGatewayInherit ? (
        <label className="flex items-start justify-between gap-4">
          <span className="min-w-0 space-y-1">
            <span className="block text-sm text-foreground">
              <T>Let people other than me use my MCP tools through this bot</T>
            </span>
            <span className="block max-w-2xl text-pretty text-xs leading-normal text-muted-foreground">
              <T>
                These tools act with your own accounts. When off, only conversations you start, and
                your routines, can use them.
              </T>
            </span>
          </span>
          <Switch
            checked={draft.ownerGatewayShare}
            disabled={!canOperate}
            onCheckedChange={(checked) =>
              set({ ownerGatewayShare: Boolean(checked), ownerGatewayChosen: true })
            }
            aria-label={gt`Let people other than me use my MCP tools through this bot`}
          />
        </label>
      ) : null}
    </div>
  );
}
