import type { ProviderDriverKind, ProviderOptionDescriptor } from "@t3tools/contracts";
import { getServiceTierSpeed } from "@t3tools/client-runtime/model-traits";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import { msg, mSource } from "gt-react";
import { ZapIcon } from "lucide-react";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import type { MessageResolver } from "~/i18n/messages";
import { UltrafastIcon } from "../Icons";
import { cn } from "~/lib/utils";
import { ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";

export function getTraitsSpeedDisplay(
  descriptor: ProviderOptionDescriptor,
  resolve: MessageResolver = mSource,
): { label: string; speedIcon: "fast" | "ultrafast" | null } | null {
  if (descriptor.id === "fastMode" && descriptor.type === "boolean") {
    return {
      label: descriptor.currentValue === true ? resolve(msg("Fast")) : resolve(msg("Normal")),
      speedIcon: descriptor.currentValue === true ? "fast" : null,
    };
  }
  if (descriptor.id !== "serviceTier" || descriptor.type !== "select") {
    return null;
  }
  const currentValue = getProviderOptionCurrentValue(descriptor);
  const currentOption = descriptor.options.find(({ id }) => id === currentValue);
  const speed = getServiceTierSpeed(currentOption?.id);
  if (
    speed ||
    (currentValue === "default" && descriptor.options.some(({ id }) => getServiceTierSpeed(id)))
  ) {
    return {
      label: currentOption?.label ?? resolve(msg("Normal")),
      speedIcon: speed === "Ultrafast" ? "ultrafast" : speed === "Fast" ? "fast" : null,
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
  const t = useUiTranslation();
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
        {t(speedIcon === "ultrafast" ? "Ultrafast mode on" : "Fast mode on")}
      </span>
    </>
  );
}
