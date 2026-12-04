import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import { describe, expect, it } from "@effect/vitest";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { EnvironmentSandboxRegistry } from "../wake/SandboxWakeWorker.ts";
import * as DaytonaV2EnvironmentRegistry from "./DaytonaV2EnvironmentRegistry.ts";
import * as DaytonaV2SandboxPool from "./DaytonaV2SandboxPool.ts";

const FAKE_RUNTIME_CONTEXT = {} as Alchemy.BaseRuntimeContext;

const makeRegistry = (
  search: (input: DaytonaV2.SearchSandboxesInput | undefined) => Effect.Effect<
    {
      readonly sandboxes: ReadonlyArray<{
        readonly id: string;
        readonly status: string;
        readonly labels?: Readonly<Record<string, string>>;
      }>;
    },
    { readonly _tag: "DaytonaUnavailable" }
  >,
) =>
  Effect.service(EnvironmentSandboxRegistry).pipe(
    Effect.provide(
      DaytonaV2EnvironmentRegistry.layer("plana-prod").pipe(
        Layer.provide(
          DaytonaV2SandboxPool.layerCreateSandbox(
            { search } as unknown as DaytonaV2.CreateSandboxClient,
            FAKE_RUNTIME_CONTEXT,
          ),
        ),
      ),
    ),
  );

const target = { userId: "user-1", environmentId: "env-sandbox" };
const ownedLabels = { "t3.environment_id": "env-sandbox", "t3.user_id": "user-1" };

describe("DaytonaV2EnvironmentRegistry", () => {
  it.effect("finds the live sandbox labelled with the environment id and the account", () =>
    Effect.gen(function* () {
      const searches: Array<DaytonaV2.SearchSandboxesInput | undefined> = [];
      const registry = yield* makeRegistry((input) => {
        searches.push(input);
        return Effect.succeed({
          sandboxes: [
            { id: "sbx-old", status: "deleted", labels: ownedLabels },
            { id: "sbx-live", status: "paused", labels: ownedLabels },
          ],
        });
      });

      expect(yield* registry.findByEnvironment(target)).toEqual(
        Option.some({
          providerKind: "daytona_v2",
          providerInstanceId: "plana-prod",
          externalId: "sbx-live",
        }),
      );
      expect(searches).toEqual([{ labels: ownedLabels }]);
    }),
  );

  it.effect("returns none when another account owns the sandbox with that environment id", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry(() =>
        Effect.succeed({
          sandboxes: [
            {
              id: "sbx-victim",
              status: "paused",
              labels: { "t3.environment_id": "env-sandbox", "t3.user_id": "user-2" },
            },
            {
              id: "sbx-unowned",
              status: "paused",
              labels: { "t3.environment_id": "env-sandbox" },
            },
          ],
        }),
      );
      expect(yield* registry.findByEnvironment(target)).toEqual(Option.none());
    }),
  );

  it.effect("returns none for an environment with no live sandbox", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry(() =>
        Effect.succeed({ sandboxes: [{ id: "sbx-gone", status: "lost", labels: ownedLabels }] }),
      );
      expect(yield* registry.findByEnvironment(target)).toEqual(Option.none());
    }),
  );

  it.effect("reports a failed lookup as a registry error", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry(() => Effect.fail({ _tag: "DaytonaUnavailable" }));
      const result = yield* Effect.result(registry.findByEnvironment(target));
      expect(Result.isFailure(result) && result.failure._tag).toBe(
        "EnvironmentSandboxRegistryError",
      );
    }),
  );
});
