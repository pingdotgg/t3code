import type { BotActivityStatus, BotAvatar as BotAvatarModel } from "@t3tools/contracts";
import { BotIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import {
  botActivityDotClassName,
  resolveBotMonogram,
  resolveSafeAvatarColor,
} from "./botUiHelpers";

export function BotAvatar({
  avatar,
  name,
  handle,
  activity,
  size = "md",
  showStatusDot = false,
  className,
}: {
  readonly avatar: BotAvatarModel;
  readonly name: string;
  readonly handle: string;
  readonly activity?: BotActivityStatus;
  readonly size?: "xs" | "sm" | "md" | "lg";
  readonly showStatusDot?: boolean;
  readonly className?: string;
}) {
  const sizeClass =
    size === "xs"
      ? "size-5 text-2xs rounded-md"
      : size === "sm"
        ? "size-6 text-xs rounded-md"
        : size === "lg"
          ? "size-10 text-base rounded-xl"
          : "size-7 text-xs rounded-lg";

  const dotSizeClass = size === "lg" ? "size-2.5" : "size-2";
  const accentColor = resolveSafeAvatarColor(avatar.color);

  return (
    <span
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center border font-semibold select-none",
        sizeClass,
        className,
      )}
      style={{
        backgroundColor: `color-mix(in srgb, ${accentColor} 16%, transparent)`,
        borderColor: `color-mix(in srgb, ${accentColor} 32%, transparent)`,
        color: accentColor,
      }}
    >
      {avatar.kind === "emoji" ? (
        <span aria-hidden="true" className="leading-none">
          {avatar.value}
        </span>
      ) : avatar.kind === "monogram" ? (
        <span aria-hidden="true" className="leading-none tracking-tight">
          {avatar.value.slice(0, 2).toUpperCase() || resolveBotMonogram(name, handle)}
        </span>
      ) : (
        <BotIcon aria-hidden="true" className={size === "lg" ? "size-5" : "size-3.5"} />
      )}
      {showStatusDot && activity ? (
        <span
          aria-hidden="true"
          className={cn(
            "absolute -right-0.5 -bottom-0.5 rounded-full ring-2 ring-background",
            dotSizeClass,
            botActivityDotClassName(activity),
          )}
        />
      ) : null}
    </span>
  );
}
