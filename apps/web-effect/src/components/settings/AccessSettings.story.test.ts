import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { AccessSettings, WaitBeforeCopyReset } from "./AccessSettings.ts";

const props = { serverSummary: null, projects: [], environmentId: null };

describe("AccessSettings", () => {
  it.effect("says Copied on a pairing link's button for a moment after a copy", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AccessSettings, props);
      s.keepPending("access")
        .keepPending("grants")
        .keepPending("client")
        .send({ _tag: "CompletedCopy", label: "code", text: "code-fake", error: null })
        .expectExact(WaitBeforeCopyReset);
      assert.deepStrictEqual(s.model.copied, { text: "code-fake", copy: 1 });
      s.resolve(WaitBeforeCopyReset, { _tag: "ElapsedCopyFeedback", copy: 1 });
      assert.isNull(s.model.copied);

      // An older copy's reset leaves a newer copy's feedback alone.
      s.given((model) => ({ ...model, copied: { text: "link-fake", copy: 3 } }))
        .keepPending("access")
        .keepPending("grants")
        .keepPending("client")
        .send({ _tag: "ElapsedCopyFeedback", copy: 2 });
      assert.deepStrictEqual(s.model.copied, { text: "link-fake", copy: 3 });
    }),
  );
});
