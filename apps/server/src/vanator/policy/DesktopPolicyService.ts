import {
  DesktopPolicyError,
  MAX_DESKTOP_POLICY_LIST_ENTRIES,
  type DesktopConsentSetInput,
  type DesktopPolicyGetInput,
  type DesktopPolicyGetResult,
  type DesktopPolicySetLevelInput,
  type DesktopPolicySetListsInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopRuntime from "../desktop/DesktopRuntime.ts";
import { normalizeSensitiveOriginEntry } from "./sensitiveOrigins.ts";
import * as VanatorStore from "./VanatorStore.ts";

function normalizePolicyAppList(
  entries: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, DesktopPolicyError> {
  const cleaned = entries.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  if (cleaned.length > MAX_DESKTOP_POLICY_LIST_ENTRIES) {
    return Effect.fail(new DesktopPolicyError({ reason: "too_many_entries" }));
  }
  return Effect.succeed(cleaned);
}

function normalizePolicyOriginList(
  entries: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, DesktopPolicyError> {
  const seen = new Set<string>();
  const cleaned: Array<string> = [];
  for (const raw of entries) {
    const normalized = normalizeSensitiveOriginEntry(raw);
    if (normalized !== undefined && !seen.has(normalized)) {
      seen.add(normalized);
      cleaned.push(normalized);
    }
  }
  if (cleaned.length > MAX_DESKTOP_POLICY_LIST_ENTRIES) {
    return Effect.fail(new DesktopPolicyError({ reason: "too_many_entries" }));
  }
  return Effect.succeed(cleaned);
}

const mapStoreError = (cause: unknown) => new DesktopPolicyError({ reason: "store_failed", cause });

export class DesktopPolicyService extends Context.Service<
  DesktopPolicyService,
  {
    readonly get: (
      input: DesktopPolicyGetInput,
    ) => Effect.Effect<DesktopPolicyGetResult, DesktopPolicyError>;
    readonly setLevel: (
      input: DesktopPolicySetLevelInput,
    ) => Effect.Effect<void, DesktopPolicyError>;
    readonly setLists: (
      input: DesktopPolicySetListsInput,
    ) => Effect.Effect<void, DesktopPolicyError>;
    readonly setConsent: (input: DesktopConsentSetInput) => Effect.Effect<void, DesktopPolicyError>;
  }
>()("t3/vanator/policy/DesktopPolicyService") {}

const make = Effect.gen(function* () {
  const store = yield* VanatorStore.VanatorStore;
  const runtime = yield* DesktopRuntime.DesktopRuntime;

  const get: DesktopPolicyService["Service"]["get"] = Effect.fn("DesktopPolicyService.get")(
    function* (input) {
      const [level, policy, screenshotConsent, runtimeStatus] = yield* Effect.all([
        input.threadId === undefined
          ? Effect.succeed("read" as const)
          : store.getLevel(input.threadId).pipe(Effect.mapError(mapStoreError)),
        store.getPolicy.pipe(Effect.mapError(mapStoreError)),
        input.threadId === undefined
          ? Effect.succeed(false)
          : store.hasConsent(input.threadId, "screenshots").pipe(Effect.mapError(mapStoreError)),
        runtime.status,
      ]);
      return {
        level,
        allowlist: policy.allowlist,
        sensitiveApps: policy.sensitiveApps,
        sensitiveOrigins: policy.sensitiveOrigins,
        screenshotConsent,
        runtime: runtimeStatus,
      };
    },
  );

  const setLevel: DesktopPolicyService["Service"]["setLevel"] = Effect.fn(
    "DesktopPolicyService.setLevel",
  )(function* (input) {
    yield* store.setLevel(input.threadId, input.level).pipe(Effect.mapError(mapStoreError));
  });

  const setLists: DesktopPolicyService["Service"]["setLists"] = Effect.fn(
    "DesktopPolicyService.setLists",
  )(function* (input) {
    const allowlist =
      input.allowlist === undefined ? undefined : yield* normalizePolicyAppList(input.allowlist);
    const sensitiveApps =
      input.sensitiveApps === undefined
        ? undefined
        : yield* normalizePolicyAppList(input.sensitiveApps);
    const sensitiveOrigins =
      input.sensitiveOrigins === undefined
        ? undefined
        : yield* normalizePolicyOriginList(input.sensitiveOrigins);
    if (allowlist !== undefined) {
      yield* store.setAllowlist(allowlist).pipe(Effect.mapError(mapStoreError));
    }
    if (sensitiveApps !== undefined) {
      yield* store.setSensitiveApps(sensitiveApps).pipe(Effect.mapError(mapStoreError));
    }
    if (sensitiveOrigins !== undefined) {
      yield* store.setSensitiveOrigins(sensitiveOrigins).pipe(Effect.mapError(mapStoreError));
    }
  });

  const setConsent: DesktopPolicyService["Service"]["setConsent"] = Effect.fn(
    "DesktopPolicyService.setConsent",
  )(function* (input) {
    yield* (
      input.granted
        ? store.grantConsent(input.threadId, input.scope)
        : store.revokeConsent(input.threadId, input.scope)
    ).pipe(Effect.mapError(mapStoreError));
  });

  return DesktopPolicyService.of({ get, setLevel, setLists, setConsent });
});

export const layer = Layer.effect(DesktopPolicyService, make);
