import { BwsKeyName, type BwsKeysQuery, type BwsVerifyInput } from "@t3tools/contracts/bws";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { executeConnectedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { createEnvironmentCommand, createEnvironmentQueryAtomFamily } from "./runtime.ts";

const isKey: (value: string) => boolean = Schema.is(BwsKeyName);
const KEY_PREFIX = "bws://";

export function bwsPickerKey(query: string, suggestion = ""): string | undefined {
  const text = query.trim() || suggestion.trim();
  const name = text.startsWith(KEY_PREFIX) ? text.slice(KEY_PREFIX.length) : text;
  if (isKey(name)) return name;
  if (query.trim() !== "") return undefined;
  const suggested = name
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 128);
  return isKey(suggested) ? suggested : undefined;
}

export function showBwsVerification(guidance: string, loading: boolean, matchCount = 0) {
  return guidance !== "" || (!loading && matchCount === 0);
}

export function createBwsClient<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return {
    keys: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:bws:keys",
      idleTtlMs: 0,
      execute: (query: typeof BwsKeysQuery.Type) =>
        executeConnectedEnvironmentHttpRequest({
          group: "bws",
          method: "GET",
          url: (urls) => urls.keys({ query }),
          timeoutMs: 20_000,
          request: ({ client, headers }) => client.keys({ query, headers }),
        }).pipe(Effect.delay("200 millis")),
    }),
    verify: createEnvironmentCommand(runtime, {
      label: "environment-data:bws:verify",
      execute: (payload: typeof BwsVerifyInput.Type) =>
        executeConnectedEnvironmentHttpRequest({
          group: "bws",
          method: "POST",
          url: (urls) => urls.verify(),
          timeoutMs: 20_000,
          request: ({ client, headers }) => client.verify({ payload, headers }),
        }),
    }),
  };
}
