import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { LOCAL_ENVIRONMENT_ID } from "../../../../testkit/fixtures/ViewModels.ts";
import { MachineLoadSection } from "./MachineLoadSection.ts";

it.effect("stops sampling the machine while the tab is hidden", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(MachineLoadSection, { environmentId: LOCAL_ENVIRONMENT_ID });
    const key = `host-resources:${JSON.stringify(LOCAL_ENVIRONMENT_ID)}`;
    s.keepPending("config");
    assert.include(s.subscriptions, key);
    s.visibility(false);
    assert.notInclude(s.subscriptions, key);
    s.visibility(true);
    assert.include(s.subscriptions, key);
  }),
);
