import type * as DaytonaV2 from "@alchemy.run/daytona/v2";
import { describe, expect, it } from "@effect/vitest";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { EnvironmentSandboxRegistry } from "../wake/SandboxWakeWorker.ts";
import * as DaytonaV2EnvironmentRegistry from "./DaytonaV2EnvironmentRegistry.ts";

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
      DaytonaV2EnvironmentRegistry.layer({
        client: { search } as unknown as DaytonaV2.CreateSandboxClient,
        runtimeContext: FAKE_RUNTIME_CONTEXT,
      }),
    ),
  );

const target = { userId: "user-1", environmentId: "env-sandbox" };
const ownedLabels = { "t3.environment_id": "env-sandbox", "t3.user_id": "user-1" };

describe("DaytonaV2EnvironmentRegistry", () => {
  it.effect("finds a live sandbox labelled with the environment id and the account", () =>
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

      expect(yield* registry.hasSandbox(target)).toBe(true);
      expect(searches).toEqual([{ labels: ownedLabels }]);
    }),
  );

  it.effect("finds nothing when another account owns the sandbox with that environment id", () =>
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
      expect(yield* registry.hasSandbox(target)).toBe(false);
    }),
  );

  it.effect("finds nothing for an environment with no live sandbox", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry(() =>
        Effect.succeed({ sandboxes: [{ id: "sbx-gone", status: "lost", labels: ownedLabels }] }),
      );
      expect(yield* registry.hasSandbox(target)).toBe(false);
    }),
  );

  it.effect("reports a failed lookup as a registry error", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry(() => Effect.fail({ _tag: "DaytonaUnavailable" }));
      const result = yield* Effect.result(registry.hasSandbox(target));
      expect(Result.isFailure(result) && result.failure._tag).toBe(
        "EnvironmentSandboxRegistryError",
      );
    }),
  );
});
