import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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

vi.mock("../../state/environments.ts", () => ({
  environmentPresentations: {
    presentationAtom: (environmentId: EnvironmentId) =>
      Atom.make({
        connection: { phase: state.offlineIds.has(environmentId) ? "offline" : "connected" },
      }),
  },
}));

vi.mock("../../state/server.ts", async () => {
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
  environmentIdsKey,
  limitsRefreshFailuresAtom,
  refreshEnvironmentLimits,
  refreshProviderInstanceLimits,
} from "./usageLimitsRefresh.ts";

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

it("keeps a newer environment failure when an older refresh finishes and preserves comma ids", async () => {
  const a = EnvironmentId.make("nitro,limits,a");
  const b = EnvironmentId.make("nitro,limits,b");
  const pending = Promise.withResolvers<RefreshResult>();
  const { registry, failures } = setup((environmentId) =>
    environmentId === a ? pending.promise : Promise.resolve(failure),
  );
  failures([a, b]);
  const first = refreshEnvironmentLimits(registry, a);
  await refreshEnvironmentLimits(registry, b, { automatic: true });
  expect(failures([a, b])).toEqual([b]);
  pending.resolve(success);
  await first;
  expect(failures([a, b])).toEqual([b]);
});

it("does not let an older automatic refresh clear a newer manual failure for the same environment", async () => {
  const a = EnvironmentId.make("nitro-limits-race-a");
  const b = EnvironmentId.make("nitro-limits-race-b");
  const aFirst = Promise.withResolvers<RefreshResult>();
  const bFirst = Promise.withResolvers<RefreshResult>();
  let aCalls = 0;
  const { registry, failures } = setup((environmentId) =>
    environmentId === b
      ? bFirst.promise
      : ++aCalls === 1
        ? aFirst.promise
        : Promise.resolve(failure),
  );
  failures([a, b]);
  const older = Promise.all([
    refreshEnvironmentLimits(registry, a, { automatic: true }),
    refreshEnvironmentLimits(registry, b, { automatic: true }),
  ]);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);
  aFirst.resolve(success);
  bFirst.resolve(success);
  await older;
  expect(failures([a, b])).toEqual([a]);
});

it("retries automatically after failure, throttles after success, and passes nonBlocking", async () => {
  const a = EnvironmentId.make("nitro-limits-throttle");
  const { registry, failures } = setup(() => Promise.resolve(failure));
  failures([a]);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);

  state.refresh = () => Promise.resolve(success);
  await refreshEnvironmentLimits(registry, a, { automatic: true });
  expect(failures([a])).toEqual([]);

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
  const online = EnvironmentId.make("nitro-limits-online");
  const offline = EnvironmentId.make("nitro-limits-offline");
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
