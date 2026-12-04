import { EnvironmentId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { Router } from "effect/ui";

import { AppRoute } from "../routes.ts";
import * as EnvironmentsFixtures from "../services/Environments.test-fixtures.ts";
import { LinkedThreadsApi } from "../services/LinkedThreadsApi.ts";
import { ConnectLinked, LinkedThreadViewMessage } from "./LinkedThreadView.ts";

const linkedEnvironmentId = EnvironmentId.make("linked");
const prefill = { environmentId: linkedEnvironmentId, label: "Build box", host: null };

/** ConnectLinked over a link that can't pair, where asking for a pairing first runs `meanwhile`. */
const connect = (meanwhile: (router: Router.Router) => Effect.Effect<unknown>) =>
  Effect.gen(function* () {
    const router = yield* Router.Router;
    const linked = Layer.succeed(LinkedThreadsApi, {
      names: Effect.succeed(new Map()),
      follow: () => Stream.never,
      pairClient: () => meanwhile(router).pipe(Effect.as(null)),
    });
    return yield* ConnectLinked.make({ linkedEnvironmentId, label: "Build box" }).effect.pipe(
      Effect.provide(
        ConnectLinked.layer.pipe(
          Layer.provide(Layer.mergeAll(linked, EnvironmentsFixtures.makeMemory([]))),
        ),
      ),
    );
  }).pipe(Effect.provide(Router.memory({ routes: AppRoute, url: "/" })));

describe("ConnectLinked", () => {
  it.effect("says whether the page is still the one pairing started on", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* connect(() => Effect.void),
        LinkedThreadViewMessage.FinishedConnect({ outcome: "manual", prefill, stayed: true }),
      );
      assert.deepStrictEqual(
        yield* connect((router) =>
          router.push(AppRoute.SettingsSection({ params: { section: "connections" } })),
        ),
        LinkedThreadViewMessage.FinishedConnect({ outcome: "manual", prefill, stayed: false }),
      );
    }),
  );
});
