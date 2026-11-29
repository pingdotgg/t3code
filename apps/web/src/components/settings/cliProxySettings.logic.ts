import { CliProxyConnection } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { readCodexSetupMode } from "./CodexSetupSection.logic";

const decodeAddresses = Schema.decodeUnknownOption(CliProxyConnection.fields.addresses);

export function parseCliProxyAddresses(input: string) {
  const entries = input
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (entries.length > 4) return { kind: "too-many" } as const;
  const addresses = decodeAddresses(entries);
  return Option.isSome(addresses)
    ? ({ kind: "valid", addresses: addresses.value } as const)
    : ({ kind: "invalid-address" } as const);
}

export function supportsCliProxy(driver: string | undefined, config: unknown): boolean {
  return (
    driver === "claudeAgent" || (driver === "codex" && readCodexSetupMode(config) !== "managed")
  );
}

export function usesCliProxy(driver: string, config: unknown): boolean {
  return (
    supportsCliProxy(driver, config) &&
    config !== null &&
    typeof config === "object" &&
    "useCliProxy" in config &&
    config.useCliProxy === true
  );
}
