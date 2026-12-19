import { Story } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  CopyButtonComponent,
  CopyButtonEvents,
  CopyButtonMessage,
  CopyText,
  WaitBeforeReset,
} from "./CopyButton.ts";

const props = { text: "npx t3" };

describe("CopyButton", () => {
  it.effect("shows Copied until the reset wait ends", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CopyButtonComponent, props);
      s.send(CopyButtonMessage.PressedCopy()).expectExact(CopyText);
      assert.deepStrictEqual(s.pending[0]?.command.args, { text: "npx t3" });
      s.resolve(CopyText, CopyButtonMessage.SucceededCopyText()).expectExact(WaitBeforeReset);
      assert.isTrue(s.model.copied);
      s.resolve(WaitBeforeReset, CopyButtonMessage.CompletedWaitBeforeReset());
      assert.isFalse(s.model.copied);
    }),
  );

  it.effect("a second copy cancels the pending reset and restarts it", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CopyButtonComponent, props);
      s.send(CopyButtonMessage.PressedCopy())
        .resolve(CopyText, CopyButtonMessage.SucceededCopyText())
        .send(CopyButtonMessage.PressedCopy())
        .expectExact(CopyText);
      assert.isTrue(s.model.copied);
      s.resolve(CopyText, CopyButtonMessage.SucceededCopyText()).expectExact(WaitBeforeReset);
      s.resolve(WaitBeforeReset, CopyButtonMessage.CompletedWaitBeforeReset());
      assert.isFalse(s.model.copied);
    }),
  );

  it.effect("reports a refused copy to its parent", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CopyButtonComponent, props);
      s.send(CopyButtonMessage.PressedCopy())
        .resolve(CopyText, CopyButtonMessage.FailedCopyText({ message: "Denied" }))
        .emitted(CopyButtonEvents.FailedCopy({ message: "Denied" }));
      assert.isFalse(s.model.copied);
    }),
  );
});
