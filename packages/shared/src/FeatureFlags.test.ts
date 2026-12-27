import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as FeatureFlags from "./FeatureFlags.ts";

it.effect("resolves T3CODE_FEATURE_FLAGS lists", () =>
  Effect.gen(function* () {
    const cases: ReadonlyArray<
      readonly [string | undefined, Partial<FeatureFlags.FeatureFlagValues>]
    > = [
      [undefined, {}],
      [" secret_providers , typo_flag ", { secretProviders: true }],
      ["home_widgets", { homeWidgets: true }],
      [
        "secret_providers=0,github_app_client_id=Iv23=x",
        { secretProviders: false, githubAppClientId: Option.some("Iv23=x") },
      ],
      ["pasted_secret_references=false", { pastedSecretReferences: false }],
      // One bad value turns every flag off rather than failing startup.
      [
        "github_app_client_id=Iv23,secret_providers=maybe",
        { secretProviders: false, pastedSecretReferences: false },
      ],
    ];
    for (const [list, expected] of cases) {
      assert.deepStrictEqual(yield* FeatureFlags.resolve(list), {
        secretProviders: true,
        pastedSecretReferences: true,
        homeWidgets: false,
        githubAppClientId: Option.none(),
        ...expected,
      });
    }
  }),
);
