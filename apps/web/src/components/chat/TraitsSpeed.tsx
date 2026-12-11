import type { ProviderDriverKind, ProviderOptionDescriptor } from "@t3tools/contracts";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import { msg, T } from "gt-react";
import { ZapIcon } from "lucide-react";
import { m, type MessageResolver } from "~/i18n/messages";
import { UltrafastIcon } from "../Icons";
import { cn } from "~/lib/utils";
import { ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";

export function isSpeedDescriptor(descriptor: ProviderOptionDescriptor): boolean {
  return (
    (descriptor.id === "fastMode" && descriptor.type === "boolean") ||
    (descriptor.id === "serviceTier" && descriptor.type === "select")
  );
}

export function getTraitsSpeedDisplay(
  descriptor: ProviderOptionDescriptor,
  resolve: MessageResolver = m,
): { label: string; speedIcon: "fast" | "ultrafast" | null } | null {
  if (descriptor.id === "fastMode" && descriptor.type === "boolean") {
    return {
      label:
        descriptor.currentValue === true
          ? resolve(msg({ context: "model speed" })`Fast`)
          : resolve(msg({ context: "model speed" })`Normal`),
      speedIcon: descriptor.currentValue === true ? "fast" : null,
    };
  }
  if (descriptor.id !== "serviceTier" || descriptor.type !== "select") {
    return null;
  }
  const currentValue = getProviderOptionCurrentValue(descriptor);
  const fastTier = descriptor.options.find(({ label }) => label === "Fast");
  const ultrafastTier = descriptor.options.find(({ label }) => label === "Ultrafast");
  if (
    ((fastTier || ultrafastTier) && currentValue === "default") ||
    (fastTier && currentValue === fastTier.id) ||
    (ultrafastTier && currentValue === ultrafastTier.id)
  ) {
    return {
      label:
        descriptor.options.find(({ id }) => id === currentValue)?.label ??
        resolve(msg({ context: "model speed" })`Normal`),
      speedIcon:
        ultrafastTier && currentValue === ultrafastTier.id
          ? "ultrafast"
          : fastTier && currentValue === fastTier.id
            ? "fast"
            : null,
    };
  }
  return null;
}

export function TraitsSpeedIcon({
  provider,
  speedIcon,
  size = "sm",
}: {
  provider: ProviderDriverKind;
  speedIcon: "fast" | "ultrafast";
  size?: ComposerControlSize;
}) {
  return (
    <>
      <ComposerControlIcon
        icon={speedIcon === "ultrafast" ? UltrafastIcon : ZapIcon}
        size={size}
        className={cn(
          "fill-current opacity-80",
          size === "xs"
            ? "text-current"
            : provider === "claudeAgent"
              ? "text-[#d97757]"
              : "text-foreground",
        )}
      />
      <span className="sr-only">
        {speedIcon === "ultrafast" ? <T>Ultrafast mode on</T> : <T>Fast mode on</T>}
      </span>
    </>
  );
}
