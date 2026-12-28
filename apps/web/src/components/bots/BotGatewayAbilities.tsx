import type {
  AbilityAccessLevel,
  AbilityCategory,
  BotAbilitiesState,
  GatewayAbilityView,
} from "@t3tools/contracts/mcpGateway";
import { T, msg, type Msg, useGT, useMessages } from "gt-react";
import { CloudOffIcon, LockIcon } from "lucide-react";

import { useClientSettings } from "~/hooks/useSettings";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { gatewayAbilityGroups, gatewayAbilityLevels } from "./botAbilities.logic";

const CATEGORY_LABELS: Record<AbilityCategory, string | Msg> = {
  workspace: msg({ context: "bot ability category" })`Workspace and files`,
  company: msg({ context: "bot ability category" })`Company systems`,
  personal_apps: msg({ context: "bot ability category" })`Your personal apps and device`,
  dev_ops: msg({ context: "bot ability category" })`Development and operations`,
  restricted: msg({ context: "bot ability category" })`Specialized and admin`,
};

function BlockedState({
  ability,
  onRequestAccess,
}: {
  readonly ability: GatewayAbilityView;
  readonly onRequestAccess: ((abilityId: string) => void) | undefined;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <LockIcon aria-hidden className="size-3.5 shrink-0" />
      <span>
        {ability.blockedExplanation ??
          (ability.blockedReason === "hard_no" ? (
            <T>Blocked by org safety policy.</T>
          ) : ability.blockedReason === "pending_discovery" ? (
            <T>Waiting for an admin to review these tools.</T>
          ) : ability.blockedReason === "pending_team_review" ? (
            <T>Waiting for Team Bot Approvals.</T>
          ) : ability.blockedReason === "bot_identity_missing" ? (
            <T>Waiting for the bot's own account to be set up.</T>
          ) : ability.blockedReason === "host_incompatible" ? (
            <T>Not available where this bot runs.</T>
          ) : (
            <T>Blocked by org policy.</T>
          ))}
      </span>
      {ability.blockedReason !== "hard_no" && ability.canRequestAccess && onRequestAccess ? (
        <Button size="xs" variant="outline" onClick={() => onRequestAccess(ability.id)}>
          <T>Request access</T>
        </Button>
      ) : null}
    </div>
  );
}

function AbilityRow({
  ability,
  access,
  disabled,
  onChange,
  onConnect,
  onRequestAccess,
}: {
  readonly ability: GatewayAbilityView;
  readonly access: AbilityAccessLevel;
  readonly disabled: boolean;
  readonly onChange: (abilityId: string, access: AbilityAccessLevel) => void;
  readonly onConnect: ((abilityId: string) => void) | undefined;
  readonly onRequestAccess: ((abilityId: string) => void) | undefined;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const needsConnect =
    access !== "off" &&
    (ability.connectionState === "connect_required" ||
      ability.connectionState === "reconnect_required");
  return (
    <div className="space-y-2 px-3 py-3.5 sm:px-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-0.5">
          <h4 className="text-sm font-medium text-foreground">{ability.title}</h4>
          <p className="text-xs text-muted-foreground">{ability.summary}</p>
          <p className="text-xs text-muted-foreground">{ability.actsDetail}</p>
        </div>
        {ability.blockedReason === null ? (
          <ToggleGroup
            aria-label={gt`${{ ability: ability.title }} access level`}
            disabled={disabled}
            value={[access]}
            onValueChange={(next) => {
              const level = next[0];
              if (level === "off" || level === "read" || level === "read_write") {
                onChange(ability.id, level);
              }
            }}
          >
            {gatewayAbilityLevels(ability).map((level) => (
              <ToggleGroupItem key={level} value={level}>
                {level === "off" ? (
                  <T>Off</T>
                ) : level === "read" ? (
                  <T>Read</T>
                ) : ability.supportsReadOnly ? (
                  <T>Read & act</T>
                ) : (
                  <T>On</T>
                )}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        ) : null}
      </div>
      {ability.blockedReason !== null ? (
        <BlockedState ability={ability} onRequestAccess={onRequestAccess} />
      ) : needsConnect ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>
            {ability.connectionState === "reconnect_required" ? (
              <T>Your sign-in expired.</T>
            ) : (
              <T>Needs your sign-in before it works.</T>
            )}
          </span>
          {onConnect ? (
            <Button size="xs" onClick={() => onConnect(ability.id)}>
              {ability.connectProvider
                ? gt`Connect ${{ provider: ability.connectProvider }}`
                : gt`Connect`}
            </Button>
          ) : null}
        </div>
      ) : ability.connectionState === "delegation_pending" ? (
        <p className="text-xs text-muted-foreground">
          <T>Waiting for the share or delegation to be accepted.</T>
        </p>
      ) : ability.connectionState === "degraded" ? (
        <p className="text-xs text-warning-foreground">
          <T>This service isn't healthy right now; calls may fail.</T>
        </p>
      ) : null}
      {ability.exceptionExpiresAt !== null ? (
        <p className="text-xs text-muted-foreground">
          {gt`Allowed by an exception until ${{ until: formatDateTimeTimestamp(ability.exceptionExpiresAt, timestampFormat) }}.`}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Company systems and personal apps the bot reaches through the TruSphere MCP gateway.
 * `state` is null while this server can't reach the gateway; the section says so plainly.
 */
export function BotGatewayAbilities({
  state,
  pending,
  disabled,
  onChange,
  onConnect,
  onRequestAccess,
}: {
  readonly state: BotAbilitiesState | null;
  readonly pending: Readonly<Record<string, AbilityAccessLevel>>;
  readonly disabled: boolean;
  readonly onChange: (abilityId: string, access: AbilityAccessLevel) => void;
  readonly onConnect?: (abilityId: string) => void;
  readonly onRequestAccess?: (abilityId: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  if (state === null) {
    return (
      <div className="flex items-start gap-2.5 px-3 py-3.5 text-xs text-muted-foreground sm:px-4">
        <CloudOffIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
        <p>
          <T>
            Company systems and personal apps, such as tickets, the wiki, Slack and your calendar,
            come through the TruSphere gateway. This server isn't connected to it yet, so only the
            abilities above are available.
          </T>
        </p>
      </div>
    );
  }
  const groups = gatewayAbilityGroups(state);
  return (
    <div className="divide-y divide-border/60">
      <div className="flex flex-wrap items-center gap-2 px-3 py-3 text-xs text-muted-foreground sm:px-4">
        <Badge variant={state.gatewayHealth === "connected" ? "default" : "outline"}>
          {state.gatewayHealth === "connected" ? (
            <T>TruSphere gateway: live</T>
          ) : state.gatewayHealth === "degraded" ? (
            <T>TruSphere gateway: degraded</T>
          ) : state.gatewayHealth === "unreachable" ? (
            <T>TruSphere gateway: unreachable</T>
          ) : (
            <T>TruSphere gateway: not set up</T>
          )}
        </Badge>
        <span>
          {gt`${{ active: state.activeToolCount }} of ${{ budget: state.softToolBudget }} recommended tools`}
        </span>
      </div>
      {state.activeToolCount > state.softToolBudget ? (
        <p className="px-3 py-2 text-xs text-warning-foreground sm:px-4">
          <T>That's a lot of tools; switching some abilities to Read or Off keeps the bot sharp.</T>
        </p>
      ) : null}
      {groups.map((group) => (
        <section key={group.category} aria-label={messages(CATEGORY_LABELS[group.category])}>
          <h4 className="px-3 pt-3 text-xs font-medium uppercase tracking-wide text-muted-foreground sm:px-4">
            {messages(CATEGORY_LABELS[group.category])}
          </h4>
          {group.abilities.map((ability) => (
            <AbilityRow
              key={ability.id}
              ability={ability}
              access={pending[ability.id] ?? ability.currentAccess}
              disabled={disabled || state.gatewayHealth === "unreachable"}
              onChange={onChange}
              onConnect={onConnect}
              onRequestAccess={onRequestAccess}
            />
          ))}
        </section>
      ))}
    </div>
  );
}
