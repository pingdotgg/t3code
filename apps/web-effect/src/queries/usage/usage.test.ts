import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { Query } from "effect/ui";

import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import * as T3ServerFixtures from "../../services/T3Server.test-fixtures.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { LiveUsageSummary } from "./LiveUsageSummary.ts";

const environmentId = LOCAL_ENVIRONMENT_ID;
const memory = LayersFixtures.layerMemory.pipe(Layer.provideMerge(T3ServerFixtures.makeMemory()));

it.effect("LiveUsageSummary repeats its last answer as settled once the read is over", () =>
  Effect.gen(function* () {
    const read = yield* LiveUsageSummary;
    const answers = yield* Stream.runCollect(read({ environmentId, days: 7, fresh: false }));
    assert.isAbove(answers.length, 1);
    assert.isTrue(answers.slice(0, -1).every((answer) => !answer.settled));
    const last = answers.at(-1);
    assert.isTrue(last?.settled);
    assert.strictEqual(last?.days, 7);
    assert.deepStrictEqual(last?.summary, answers.at(-2)?.summary);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(LiveUsageSummary.layer, Query.layer()).pipe(Layer.provideMerge(memory)),
    ),
  ),
);
