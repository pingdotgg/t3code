import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Story from "effect/ui/testing/Story";

import {
  CloneLinkedRepository,
  NewThreadLinkMessage,
  NewThreadLinkView,
} from "./NewThreadLinkView.ts";

const paired = EnvironmentId.make("paired");

it.effect("Clone uses a newly paired server, the only one that can clone, as apps/web", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(NewThreadLinkView, {
      search: "prompt=Hello&repo=acme/gadgets",
      ready: true,
      projects: [],
      threads: [],
      scratchEnvironmentId: null,
      cloneEnvironmentIds: [paired],
      providerFallbacks: [],
      fallbackModels: [],
      locale: "en",
    });
    assert.strictEqual(s.model.stage, "missing-repository");
    s.send(NewThreadLinkMessage.PressedClone())
      .expectExact(
        CloneLinkedRepository.make({
          environmentId: paired,
          repository: {
            host: "github.com",
            path: "acme/gadgets",
            url: "https://github.com/acme/gadgets",
          },
        }),
      )
      .resolve(CloneLinkedRepository, NewThreadLinkMessage.MissedCloneRoot());
  }),
);
