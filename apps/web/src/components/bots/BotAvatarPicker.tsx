import { BotAvatarColor, type BotAvatarId, type ProviderDriverKind } from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BOT_COLORS } from "./botAvatar.logic";
import { BOT_MASCOTS, BotAvatar, resolveBotAvatarId } from "./botPresentation";

const COLOR_NAMES = {
  rose: msg("Rose"),
  peach: msg("Peach"),
  honey: msg("Honey"),
  lime: msg("Lime"),
  mint: msg("Mint"),
  aqua: msg("Aqua"),
  sky: msg("Sky"),
  iris: msg("Iris"),
  lilac: msg("Lilac"),
  pink: msg("Pink"),
} satisfies Record<BotAvatarColor, string>;

export function BotAvatarPicker({
  seed,
  avatar,
  avatarColor,
  provider,
  disabled,
  onChange,
}: {
  seed: string | null;
  avatar: BotAvatarId | null;
  avatarColor: BotAvatarColor | null;
  provider: ProviderDriverKind | undefined;
  disabled: boolean;
  onChange: (patch: { avatar: BotAvatarId } | { avatarColor: BotAvatarColor | null }) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const current = seed === null ? avatar : resolveBotAvatarId(avatar, seed);
  return (
    <div className="min-w-0 space-y-4">
      <fieldset disabled={disabled} className="min-w-0 space-y-2">
        <legend className="text-sm font-medium text-foreground">
          <T>Mascot</T>
        </legend>
        <div className="grid grid-cols-4 gap-1.5 @min-[28rem]/bot-editor:grid-cols-6">
          {BOT_MASCOTS.map(({ id, name, tagline }) => {
            const selected = current === id;
            return (
              <SharedTooltipTrigger
                key={id}
                label={m(tagline)}
                side="top"
                render={
                  <button
                    type="button"
                    aria-pressed={selected}
                    onClick={() => onChange({ avatar: id })}
                    className={cn(
                      "flex cursor-pointer flex-col items-center gap-1 rounded-xl py-2 text-xs font-medium outline-hidden focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50",
                      selected
                        ? "bg-accent text-foreground ring-2 ring-inset ring-ring"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  />
                }
              >
                <BotAvatar
                  seed={seed ?? id}
                  avatar={id}
                  color={avatarColor}
                  provider={provider}
                  size="lg"
                  animated={!disabled}
                />
                <span>{name}</span>
              </SharedTooltipTrigger>
            );
          })}
        </div>
      </fieldset>
      <fieldset disabled={disabled} className="@container/colors min-w-0 space-y-2">
        <legend className="sr-only">
          <T>Color</T>
        </legend>
        <div className="flex items-center justify-between">
          <span aria-hidden className="text-sm font-medium text-foreground">
            <T>Color</T>
          </span>
          <Button
            type="button"
            size="xs"
            variant={avatarColor === null ? "secondary" : "outline"}
            aria-pressed={avatarColor === null}
            disabled={disabled}
            onClick={() => onChange({ avatarColor: null })}
          >
            {avatarColor === null && <CheckIcon aria-hidden />}
            {gt`Automatic`}
          </Button>
        </div>
        <div className="grid max-w-md grid-cols-5 justify-items-center gap-y-1 @min-[20rem]/colors:grid-cols-10">
          {BotAvatarColor.literals.map((color) => {
            const label = m(COLOR_NAMES[color]);
            return (
              <SharedTooltipTrigger
                key={color}
                label={label}
                side="top"
                render={
                  <button
                    type="button"
                    aria-label={label}
                    aria-pressed={avatarColor === color}
                    onClick={() => onChange({ avatarColor: color })}
                    className="grid size-8 cursor-pointer place-items-center rounded-full outline-hidden hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50 aria-pressed:ring-2 aria-pressed:ring-ring aria-pressed:ring-inset"
                  />
                }
              >
                <span
                  className="grid size-6 place-items-center rounded-full text-black ring-1 ring-black/10 ring-inset"
                  style={{ backgroundColor: BOT_COLORS[color] }}
                >
                  {avatarColor === color && (
                    <CheckIcon className="size-4" strokeWidth={3} aria-hidden />
                  )}
                </span>
              </SharedTooltipTrigger>
            );
          })}
        </div>
      </fieldset>
    </div>
  );
}
