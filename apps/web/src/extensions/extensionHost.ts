/**
 * The app's side of the extension hooks: stores over the app's atom registry, keyed by RPC and
 * payload so every component reading the same query shares one request.
 */
import {
  createExtensionRpcCommand,
  createExtensionRpcQueryAtomFamily,
  createExtensionRpcSubscriptionAtomFamily,
  type ExtensionRpcCommand,
} from "@t3tools/client-runtime/state/extension";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ExtensionCommandStore,
  ExtensionHost,
  ExtensionNavigation,
  ExtensionQueryOptions,
  ExtensionQueryState,
  ExtensionStore,
  ExtensionSubscriptionState,
  ExtensionUnavailable,
} from "@t3tools/extension-api/web";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import type * as Rpc from "effect/rpc/Rpc";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { translateExtensionMessage, type WebExtension } from "./webExtension";

const unavailable = (message: string): ExtensionUnavailable => ({
  _tag: "ExtensionUnavailable",
  message,
});

const NO_ENVIRONMENT = unavailable("No environment is connected.");

/** A declared failure stays itself; anything else (transport, defect) reads as unavailable. */
const errorOf = <E>(cause: Cause.Cause<E>): E | ExtensionUnavailable => {
  const failure = Cause.findErrorOption(cause);
  if (Option.isSome(failure)) {
    const error = failure.value as { readonly _tag?: unknown };
    if (error._tag !== "EnvironmentRpcUnavailableError") return failure.value;
  }
  return unavailable("The environment could not answer.");
};

const constantStore = <S>(state: S): ExtensionStore<S> => ({
  subscribe: () => () => {},
  get: () => state,
});

/** Maps an atom's results to `project`'s state, reusing the last state for an unchanged result. */
function atomStore<A, S>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  project: (value: A) => S,
): ExtensionStore<S> {
  let last: { readonly value: A; readonly state: S } | null = null;
  return {
    subscribe: (listener) => registry.subscribe(atom, () => listener()),
    get: () => {
      const value = registry.get(atom);
      if (last?.value !== value) last = { value, state: project(value) };
      return last.state;
    },
  };
}

const queryState =
  <A, E>(refresh: () => void) =>
  (result: AsyncResult.AsyncResult<A, E>): ExtensionQueryState<A, E> => ({
    value: Option.getOrUndefined(AsyncResult.value(result)),
    error: AsyncResult.isFailure(result) ? errorOf(result.cause) : undefined,
    waiting: result.waiting || AsyncResult.isInitial(result),
    refresh,
  });

const subscriptionState = <A, E>(
  result: AsyncResult.AsyncResult<A, E>,
): ExtensionSubscriptionState<A, E> => ({
  value: Option.getOrUndefined(AsyncResult.value(result)),
  error: AsyncResult.isFailure(result) ? errorOf(result.cause) : undefined,
});

const keyOf = (environmentId: string, rpc: Rpc.Any, payload: unknown, extra = "") =>
  `${environmentId}\u0000${rpc._tag}\u0000${JSON.stringify(payload) ?? ""}\u0000${extra}`;

/** One host per environment and locale; its stores are cached for the app's lifetime. */
export function createExtensionHost(input: {
  readonly extension: WebExtension;
  readonly environmentId: EnvironmentId | null;
  readonly locale: string;
  readonly navigation: ExtensionNavigation;
  readonly registry?: AtomRegistry.AtomRegistry;
}): ExtensionHost {
  const registry = input.registry ?? appAtomRegistry;
  const { environmentId, extension } = input;
  const stores = new Map<string, unknown>();
  const cached = <S>(key: string, make: () => S): S => {
    if (!stores.has(key)) stores.set(key, make());
    return stores.get(key) as S;
  };

  const query: ExtensionHost["query"] = (rpc, payload, options?: ExtensionQueryOptions) => {
    if (environmentId === null) {
      return constantStore({
        value: undefined,
        error: NO_ENVIRONMENT,
        waiting: false,
        refresh: () => {},
      });
    }
    const extra = `${options?.staleTimeMs ?? ""}:${options?.refreshIntervalMs ?? ""}`;
    return cached(keyOf(environmentId, rpc, payload, extra), () => {
      const family = createExtensionRpcQueryAtomFamily(connectionAtomRuntime, {
        label: rpc._tag,
        rpc,
        staleTimeMs: options?.staleTimeMs ?? 30_000,
        ...(options?.refreshIntervalMs === undefined
          ? {}
          : { refreshIntervalMs: options.refreshIntervalMs }),
      });
      const atom = family({ environmentId, input: payload });
      return atomStore(
        registry,
        atom,
        queryState(() => registry.refresh(atom)),
      );
    }) as never;
  };

  const subscription: ExtensionHost["subscription"] = (rpc, payload) => {
    if (environmentId === null) return constantStore({ value: undefined, error: NO_ENVIRONMENT });
    return cached(keyOf(environmentId, rpc, payload, "stream"), () => {
      const family = createExtensionRpcSubscriptionAtomFamily(connectionAtomRuntime, {
        label: rpc._tag,
        rpc,
      });
      return atomStore(registry, family({ environmentId, input: payload }), subscriptionState);
    }) as never;
  };

  const command: ExtensionHost["command"] = (rpc) =>
    cached(keyOf(environmentId ?? "", rpc, null, "command"), () => {
      const atomCommand: ExtensionRpcCommand<typeof rpc> = createExtensionRpcCommand(
        connectionAtomRuntime,
        { label: rpc._tag, rpc },
      );
      const permission = atomCommand.permissionAtom(environmentId);
      const listeners = new Set<() => void>();
      let running = 0;
      let last: { running: boolean; allowed: boolean } = { running: false, allowed: false };
      const notify = () => {
        for (const listener of listeners) listener();
      };
      const store: ExtensionCommandStore<unknown, unknown, unknown> = {
        subscribe: (listener) => {
          listeners.add(listener);
          const stop = registry.subscribe(permission, () => listener());
          return () => {
            listeners.delete(listener);
            stop();
          };
        },
        get: () => {
          const allowed = environmentId !== null && registry.get(permission);
          if (last.running !== running > 0 || last.allowed !== allowed) {
            last = { running: running > 0, allowed };
          }
          return last;
        },
        run: async (payload) => {
          if (environmentId === null) return { ok: false, error: NO_ENVIRONMENT };
          running += 1;
          notify();
          try {
            const result = await runAtomCommand(registry, atomCommand, {
              environmentId,
              input: payload as never,
            });
            return AsyncResult.isSuccess(result)
              ? { ok: true, value: result.value }
              : { ok: false, error: errorOf(result.cause) };
          } finally {
            running -= 1;
            notify();
          }
        },
      };
      return store;
    }) as never;

  return {
    environmentId,
    locale: input.locale,
    t: (key, values) => translateExtensionMessage(extension.catalogs, input.locale, key, values),
    navigation: input.navigation,
    query,
    command,
    subscription,
  };
}
