import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";
import { teamPrompt } from "./teamPrompt.ts";

describe("teamPrompt", () => {
  it("allows passing target in Swarm Auto when no helpers are pinned", () => {
    const prompt = teamPrompt("Mega swarm with helium -> deepseek max", {
      kind: "code",
      mode: "swarm",
      autoSize: true,
      helpers: [],
      pool: [],
      sources: [],
      skills: [],
      evaluation: "lead",
      synthesis: false,
    });
    expect(prompt).toContain("Swarm Auto");
    expect(prompt).toContain(
      "Pass target when following the user's or active skill's model/role pipeline",
    );
    expect(prompt).not.toContain("Do not pass target;");
  });

  it("forbids passing target when explicit helpers are pinned", () => {
    const prompt = teamPrompt("Run pinned team", {
      kind: "code",
      mode: "swarm",
      autoSize: false,
      helpers: [
        {
          id: "h-1",
          role: "Planner",
          instructions: "Write plan",
          target: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-helium",
            options: [],
          },
        },
      ],
      pool: [],
      sources: [],
      skills: [],
      evaluation: "lead",
      synthesis: false,
    });
    expect(prompt).toContain("Do not pass target; T3 binds each pin or routes Auto.");
  });
});
