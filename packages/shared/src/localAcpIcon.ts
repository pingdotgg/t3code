import { LocalAcpIcon, type ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { readImageDimensions } from "./imageDimensions.ts";
import { extractPng } from "./png.ts";

export const LOCAL_ACP_ICON_MAX_EDGE = 48;
const isIcon = Schema.is(LocalAcpIcon);

export function isLocalAcpCommand(instance: ProviderInstanceConfig): boolean {
  const { driver, config } = instance;
  return (
    driver === "acpRegistry" &&
    typeof config === "object" &&
    config !== null &&
    "source" in config &&
    config.source === "local"
  );
}

export function localAcpIconUrl(value: string | null | undefined): string | undefined {
  if (!value || !isIcon(value)) return undefined;
  const decoded = Base64.decode(value.slice(value.indexOf(",") + 1));
  if (Result.isFailure(decoded)) return undefined;
  const bytes = decoded.success;
  if (
    bytes[0] === 0x89
      ? extractPng(bytes)?.length !== bytes.length
      : bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9
  )
    return undefined;
  const size = readImageDimensions(bytes);
  return size && Math.max(size.width, size.height) <= LOCAL_ACP_ICON_MAX_EDGE ? value : undefined;
}

export function localAcpInstanceIcon(instance: ProviderInstanceConfig | undefined) {
  return instance?.localAcpIcon && isLocalAcpCommand(instance)
    ? localAcpIconUrl(instance.localAcpIcon)
    : undefined;
}
