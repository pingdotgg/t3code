import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it } from "vite-plus/test";

import { skillInstructionsOpener } from "./SkillInlineText";

const threadRef = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("thread"));

describe("skillInstructionsOpener", () => {
  it("opens file paths but not provider-internal skill URIs", () => {
    expect(skillInstructionsOpener(threadRef, { path: "/home/me/skills/git/SKILL.md" })).toBeTypeOf(
      "function",
    );
    expect(skillInstructionsOpener(threadRef, { path: "C:\\skills\\git\\SKILL.md" })).toBeTypeOf(
      "function",
    );
    expect(
      skillInstructionsOpener(threadRef, { path: "plugin://ai-ugc/skills/ugc-mode/SKILL.md" }),
    ).toBeUndefined();
    expect(
      skillInstructionsOpener(threadRef, { path: "bundled://muse-core/skills/git/SKILL.md" }),
    ).toBeUndefined();
  });
});
