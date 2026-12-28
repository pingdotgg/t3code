import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { backgroundWorkStoppedBySwitch, switchStopsWorkQuestion } from "./switchStopsWork";

const claude = ProviderInstanceId.make("claude");
const claude2 = ProviderInstanceId.make("claude2");
const thread = {
  providerInstanceId: claude,
  modelSelection: { instanceId: claude, model: "claude-sonnet" },
};
const tests = {
  taskId: "tests",
  kind: "command",
  description: "Run web then mobile tests one at a time",
} as never;

describe("backgroundWorkStoppedBySwitch", () => {
  it("asks only when the send changes the provider or model", () => {
    const stopped = (selection: { instanceId: ProviderInstanceId; model: string }) =>
      backgroundWorkStoppedBySwitch({ tasks: [tests], thread, selection });
    expect(stopped({ instanceId: claude2, model: "claude-sonnet" })).toEqual([tests]);
    expect(stopped({ instanceId: claude, model: "claude-opus" })).toEqual([tests]);
    expect(stopped(thread.modelSelection)).toEqual([]);
    expect(
      backgroundWorkStoppedBySwitch({
        tasks: [],
        thread,
        selection: { instanceId: claude2, model: "claude-sonnet" },
      }),
    ).toEqual([]);
  });

  it("names what the switch stops", () => {
    expect(switchStopsWorkQuestion([tests])).toBe(
      "Switching stops 1 running background task: Run web then mobile tests one at a time. The new model is told what stopped so it can rerun it. Switch anyway?",
    );
  });
});
