import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { environmentIdsKey } from "@t3tools/client-runtime/state/usage";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

type RefreshResult = AsyncResult.AsyncResult<void, string>;
interface RefreshInput {
  readonly limitsOnly?: boolean;
  readonly fresh?: boolean;
  readonly nonBlocking?: boolean;
  readonly omitProviders?: boolean;
  readonly instanceId?: ProviderInstanceId;
}

const state = vi.hoisted(() => ({
  refresh: (_environmentId: string): Promise<RefreshResult> => {
    throw new Error("refresh not set up");
  },
  calls: [] as Array<{ readonly environmentId: string; readonly input?: RefreshInput | undefined }>,
  offlineIds: new Set<string>(),
}));

vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    presentationAtom: (environmentId: EnvironmentId) =>
      Atom.make({
        connection: { phase: state.offlineIds.has(environmentId) ? "offline" : "connected" },
      }),
  },
}));

vi.mock("../../state/server", async () => {
  const Effect = await import("effect/Effect");
  return {
    serverEnvironment: {
      refreshProviders: {
        label: "refresh providers",
        run: (
          _registry: unknown,
          input: { readonly environmentId: string; readonly input?: RefreshInput },
        ) => {
          state.calls.push(input);
          return Effect.promise(() => state.refresh(input.environmentId)).pipe(
            Effect.flatMap((result) =>
              result._tag === "Failure" ? Effect.failCause(result.cause) : Effect.void,
            ),
          );
        },
      },
    },
  };
});

import {
  limitsRefreshFailuresAtom,
  refreshEnvironmentLimits,
  refreshProviderInstanceLimits,
} from "./usageLimitsRefresh";

const success: RefreshResult = AsyncResult.success(undefined);
const failure: RefreshResult = AsyncResult.failure(Cause.fail("offline"));

function setup(refresh: (environmentId: string) => Promise<RefreshResult>) {
  state.refresh = refresh;
  state.calls = [];
  state.offlineIds = new Set();
  const registry = AtomRegistry.make();
  return {
    registry,
    failures: (ids: readonly EnvironmentId[]) => {
      const atom = limitsRefreshFailuresAtom(environmentIdsKey(ids));
      registry.mount(atom);
      return registry.get(atom);
    },
  };
}

it("retries automatically after failure, throttles after success, and stays non-blocking", async () => {
  const a = EnvironmentId.make("mobile-limits-throttle");
  const { registry, failures } = setup(() => Promise.resolve(failure));
  failures([a]);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);

  state.refresh = () => Promise.resolve(success);
  await refreshEnvironmentLimits(registry, a, { automatic: true });
  expect(failures([a])).toEqual([]);

  // Cooldown now skips automatic refreshes, while manual refreshes still run immediately.
  state.refresh = () => Promise.resolve(failure);
  await refreshEnvironmentLimits(registry, a, { automatic: true });
  expect(failures([a])).toEqual([]);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);

  expect(state.calls.map((call) => call.input)).toEqual([
    { limitsOnly: true, fresh: true, nonBlocking: true, omitProviders: true },
    { limitsOnly: true, fresh: false, nonBlocking: true, omitProviders: true },
    { limitsOnly: true, fresh: true, nonBlocking: true, omitProviders: true },
  ]);
});

it("supports scoped non-blocking instance refresh and skips offline environments", async () => {
  const online = EnvironmentId.make("mobile-limits-online");
  const offline = EnvironmentId.make("mobile-limits-offline");
  const claude = ProviderInstanceId.make("claudeAgent");
  const { registry } = setup(() => Promise.resolve(success));
  state.offlineIds.add(offline);

  await refreshProviderInstanceLimits(registry, offline, claude, { automatic: true });
  await refreshProviderInstanceLimits(registry, online, claude, { automatic: true });
  expect(state.calls).toEqual([
    {
      environmentId: online,
      input: {
        limitsOnly: true,
        fresh: false,
        nonBlocking: true,
        omitProviders: true,
        instanceId: claude,
      },
    },
  ]);
});
