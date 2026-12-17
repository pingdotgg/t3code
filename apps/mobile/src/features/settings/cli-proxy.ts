import type { CliProxyConnection, ProviderInstanceConfig } from "@t3tools/contracts";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

const MAX_ADDRESSES = 4;
const ADDRESS_PATTERN = /^https?:\/\/[^/?#@\\\s]+(?:\/v1|\/)?$/i;

function normalizeAddress(value: string): string | null {
  if (value.length > 2048 || !ADDRESS_PATTERN.test(value)) return null;
  const url = URL.parse(value);
  return url === null || url.username || url.password ? null : url.origin;
}

export function parseCliProxyAddresses(
  text: string,
  resolve: MessageResolver = mSource,
): { readonly addresses: ReadonlyArray<string> } | { readonly error: string } {
  const typed = text.split(",").flatMap((part) => part.trim() || []);
  const addresses: string[] = [];
  for (const address of typed) {
    const origin = normalizeAddress(address);
    if (origin === null) {
      return {
        error: resolve(
          msg`"${{
            address,
          }}" is not an http or https address.`,
        ),
      };
    }
    addresses.push(origin);
  }
  if (addresses.length > MAX_ADDRESSES) {
    return {
      error: resolve(
        msg`Enter at most ${{
          count: MAX_ADDRESSES,
        }} addresses, in order of preference.`,
      ),
    };
  }
  return { addresses };
}

/**
 * The connection to save, or `undefined` to remove it. A saved key arrives as a marker the server
 * keeps when it comes back; an empty key clears it.
 */
export function planCliProxyConnectionSave(input: {
  readonly current: CliProxyConnection | undefined;
  readonly addressesText: string;
  readonly keyDraft: string;
  readonly resolve?: MessageResolver;
}): { readonly connection: CliProxyConnection | undefined } | { readonly error: string } {
  const resolve = input.resolve ?? mSource;
  const parsed = parseCliProxyAddresses(input.addressesText, resolve);
  if ("error" in parsed) return parsed;
  const savedAddresses = input.current?.addresses ?? [];
  const key = input.keyDraft.trim();
  const addsAddress = parsed.addresses.some((address) => !savedAddresses.includes(address));
  const savedKey = typeof input.current?.apiKey === "string" ? input.current.apiKey : "";
  if (parsed.addresses.length === 0) return { connection: undefined };
  // The server drops a kept key when an address is added, so ask for it here instead.
  if (addsAddress && key.length === 0 && input.current?.apiKey) {
    return {
      error: resolve(msg("Enter the client key again. Adding an address removes the saved key.")),
    };
  }
  return {
    connection: {
      addresses: [...parsed.addresses],
      apiKey: key || savedKey,
    },
  };
}

function configFields(instance: ProviderInstanceConfig): Readonly<Record<string, unknown>> {
  const { config } = instance;
  return config !== null && typeof config === "object" ? (config as Record<string, unknown>) : {};
}

export function supportsCliProxy(
  instance: ProviderInstanceConfig | undefined,
): instance is ProviderInstanceConfig {
  if (instance?.driver !== "claudeAgent" && instance?.driver !== "codex") return false;
  return instance.driver === "claudeAgent" || configFields(instance).setupMode !== "managed";
}

export function usesCliProxy(instance: ProviderInstanceConfig): boolean {
  return configFields(instance).useCliProxy === true;
}

export function withCliProxySwitch(
  instance: ProviderInstanceConfig,
  useCliProxy: boolean,
): ProviderInstanceConfig {
  return { ...instance, config: { ...configFields(instance), useCliProxy } };
}
