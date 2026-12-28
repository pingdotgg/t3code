import { useMatches } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import type { Bot, BotAvatarColor, BotAvatarId } from "@t3tools/contracts/bots";
import type { BotId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { useServerConfigs } from "~/state/entities";
import { serverEnvironment } from "~/state/server";

import { BotBlob, type BotSpriteState } from "./BotBlob";
import { resolveBotAvatarColor, resolveBotCharacter, type BotCharacterId } from "./botAvatar.logic";

export type { BotSpriteState };
const CHIP_TONES = {
  rose: "bg-rose-500/15 text-rose-700 ring-rose-500/25 dark:text-rose-300",
  peach: "bg-orange-500/15 text-orange-700 ring-orange-500/25 dark:text-orange-300",
  honey: "bg-amber-500/15 text-amber-700 ring-amber-500/25 dark:text-amber-300",
  lime: "bg-lime-500/15 text-lime-700 ring-lime-500/25 dark:text-lime-300",
  mint: "bg-emerald-500/15 text-emerald-700 ring-emerald-500/25 dark:text-emerald-300",
  aqua: "bg-cyan-500/15 text-cyan-700 ring-cyan-500/25 dark:text-cyan-300",
  sky: "bg-sky-500/15 text-sky-700 ring-sky-500/25 dark:text-sky-300",
  iris: "bg-indigo-500/15 text-indigo-700 ring-indigo-500/25 dark:text-indigo-300",
  lilac: "bg-violet-500/15 text-violet-700 ring-violet-500/25 dark:text-violet-300",
  pink: "bg-pink-500/15 text-pink-700 ring-pink-500/25 dark:text-pink-300",
};

export function botAvatarToneClass(seed: string, color?: BotAvatarColor): string {
  return CHIP_TONES[resolveBotAvatarColor(color, seed)];
}

const FRAME_CLASS_BY_SIZE = {
  xs: "size-5",
  sm: "size-7",
  md: "size-10",
  lg: "size-12",
  xl: "size-14",
};

function ProviderBotBlob({
  environmentId,
  instanceId,
  ...props
}: {
  environmentId: EnvironmentId;
  instanceId: Bot["modelSelection"]["instanceId"];
  id: BotCharacterId;
  color: BotAvatarColor;
  state: BotSpriteState;
}) {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const provider = providers?.find((entry) => entry.instanceId === instanceId)?.driver;
  return <BotBlob {...props} provider={provider} />;
}

export function BotAvatar({
  seed,
  bot,
  environmentId,
  avatar,
  avatarCharacter,
  color,
  provider,
  enabled,
  state = "idle",
  size = "sm",
  interactive = true,
  animated = true,
  className,
}: {
  readonly seed: string;
  readonly bot?:
    | (Pick<Bot, "modelSelection" | "avatar" | "avatarColor" | "enabled"> & {
        avatarCharacter?: string | undefined;
      })
    | null
    | undefined;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly avatarCharacter?: string | null | undefined;
  readonly avatar?: BotAvatarId | null | undefined;
  readonly color?: BotAvatarColor | null | undefined;
  readonly provider?: ProviderDriverKind | undefined;
  readonly enabled?: boolean | undefined;
  readonly state?: BotSpriteState | undefined;
  readonly size?: keyof typeof FRAME_CLASS_BY_SIZE | undefined;
  readonly interactive?: boolean | undefined;
  readonly animated?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const pose = (enabled ?? bot?.enabled ?? true) ? state : "off";
  const id = resolveBotCharacter({
    avatarCharacter: avatarCharacter ?? bot?.avatarCharacter,
    avatar: avatar ?? bot?.avatar,
    botId: seed,
  });
  const body = { id, color: resolveBotAvatarColor(color ?? bot?.avatarColor, seed), state: pose };
  const motion = animated && pose !== "off";
  return (
    <span
      aria-hidden="true"
      data-bot-avatar={id}
      data-bot-state={pose}
      ref={motion && (interactive || pose === "ready") ? observeVisibleAnimation : undefined}
      className={cn(
        "inline-flex shrink-0",
        FRAME_CLASS_BY_SIZE[size],
        motion && interactive && "bot-blob-interactive",
        className,
      )}
    >
      <span className={cn("block size-full", motion && pose === "ready" && "bot-blob-ready")}>
        {bot && environmentId && provider === undefined ? (
          <ProviderBotBlob
            {...body}
            environmentId={environmentId}
            instanceId={bot.modelSelection.instanceId}
          />
        ) : (
          <BotBlob {...body} provider={provider} />
        )}
      </span>
    </span>
  );
}

/** Concise one-line subtitle for a bot row in the sidebar or directory. */
export function botPreviewText(bot: Pick<Bot, "instructions" | "modelSelection">): string {
  const firstLine = bot.instructions
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");
  return firstLine ?? bot.modelSelection.model;
}

/** Connected environments where Settings → Labs → Bots is turned on. */
export function useBotsEnabledEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  const connectedIds = useConnectedEnvironmentIds();
  const serverConfigs = useServerConfigs();
  return connectedIds.filter(
    (environmentId) => serverConfigs.get(environmentId)?.settings.botsEnabled === true,
  );
}

export function buildBotRouteParams(environmentId: EnvironmentId, botId: BotId) {
  return { environmentId, botId };
}

/** `computer` is WS-08's tab; the hub reserves the slot. */
export type BotDrawerSection =
  | "brain"
  | "routines"
  | "skills"
  | "tools"
  | "safety"
  | "hosting"
  | "computer"
  | "settings";

const BOT_DRAWER_SECTIONS: ReadonlySet<unknown> = new Set<BotDrawerSection>([
  "brain",
  "routines",
  "skills",
  "tools",
  "safety",
  "hosting",
  "computer",
  "settings",
]);

export function parseBotDrawerSection(value: unknown): BotDrawerSection | null {
  return BOT_DRAWER_SECTIONS.has(value) ? (value as BotDrawerSection) : null;
}

/** The conversation a bot hub opens on: `new` is the new-conversation composer, else a thread id. */
export type BotHubChat = string;

export function parseBotHubChat(value: unknown): BotHubChat | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

export function useActiveBotRoute() {
  return useMatches({
    select: (matches) => {
      for (let index = matches.length - 1; index >= 0; index -= 1) {
        const params = matches[index]?.params as
          | { readonly environmentId?: string; readonly botId?: string }
          | undefined;
        if (params?.environmentId && params.botId) {
          return {
            environmentId: params.environmentId as EnvironmentId,
            botId: params.botId as BotId,
          };
        }
      }
      return null;
    },
  });
}
