import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { livePick } from "./composerPick.ts";

const replay = ProviderInstanceId.make("devReplay");
const claude = ProviderInstanceId.make("claudeAgent");

describe("livePick", () => {
  const pickedOver = { instanceId: replay, model: "showcase" };
  const pick = { instanceId: claude, model: "haiku" };

  it("keeps a pick while the thread stays on the model it was picked over", () => {
    expect(livePick({ modelSelection: pick, pickedOver }, { ...pickedOver })).toBe(pick);
  });

  it("drops a pick once another client moves the thread to a third model", () => {
    expect(
      livePick({ modelSelection: pick, pickedOver }, { instanceId: replay, model: "todo-list" }),
    ).toBeUndefined();
  });
});
