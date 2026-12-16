import type { RuntimeMode } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { sendWithRuntimeMode, withoutSavedRuntimeMode } from "./sendRuntimeMode.logic.ts";

async function deliver(
  modes: {
    readonly pressed: RuntimeMode | null | undefined;
    readonly picked: RuntimeMode | undefined;
  },
  saveTag = "Success",
  busy = false,
) {
  const steps: Array<string> = [];
  const result = await sendWithRuntimeMode({
    ...modes,
    saved: "full-access",
    busy,
    refuse: () => {
      steps.push("refuse");
      return { _tag: "Failure" };
    },
    save: async (mode) => {
      steps.push(`save ${mode}`);
      return { _tag: saveTag };
    },
    send: async (mode) => {
      steps.push(`send ${mode}`);
      return { _tag: "Success" };
    },
  });
  return { steps, result: result._tag };
}

it("saves a changed permission mode on the thread before the message", async () => {
  expect(await deliver({ pressed: "approval-required", picked: "approval-required" })).toEqual({
    steps: ["save approval-required", "send approval-required"],
    result: "Success",
  });
});

it("holds the message back when the mode was not saved", async () => {
  expect(await deliver({ pressed: undefined, picked: "approval-required" }, "Failure")).toEqual({
    steps: ["save approval-required"],
    result: "Failure",
  });
});

// The model picker stays usable while a pressed Send uploads its attachments.
it.each<[RuntimeMode | null, ReadonlyArray<string>]>([
  [null, ["send full-access"]],
  ["auto-accept-edits", ["save auto-accept-edits", "send auto-accept-edits"]],
])("sends under the pick at the Send press (%s), not a later one", async (pressed, steps) => {
  expect((await deliver({ pressed, picked: "approval-required" })).steps).toEqual(steps);
});

// Saving a mode can replace the provider session, which would end the run the message waits on.
it.each<[RuntimeMode | null, ReadonlyArray<string>]>([
  ["approval-required", ["refuse"]],
  [null, ["send full-access"]],
])("leaves a running thread's mode alone (%s)", async (pressed, steps) => {
  expect((await deliver({ pressed, picked: undefined }, "Success", true)).steps).toEqual(steps);
});

it("uses up the pick the thread saved and keeps one made since", () => {
  const modelSelection = { instanceId: "codex", model: "gpt-5" };
  expect(
    withoutSavedRuntimeMode({ modelSelection, runtimeMode: "full-access" }, "full-access"),
  ).toEqual({ modelSelection });
  expect(withoutSavedRuntimeMode({ runtimeMode: "approval-required" }, "full-access")).toEqual({
    runtimeMode: "approval-required",
  });
});
