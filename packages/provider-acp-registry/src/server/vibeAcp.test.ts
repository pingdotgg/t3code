import { assert, describe, it } from "@effect/vitest";

import { isMistralVibeAgent, isVibeSkillCommand, rewriteVibeSkillMentions } from "./vibeAcp.ts";

describe("Vibe skills", () => {
  it("lowers $skill mentions to the /name Vibe resolves", () => {
    assert.strictEqual(
      rewriteVibeSkillMentions("$file-pr review this diff", ["file-pr"]),
      "/file-pr review this diff",
    );
    assert.strictEqual(
      rewriteVibeSkillMentions("ship it with $tdd this time", ["tdd"]),
      "ship it with /tdd this time",
    );
  });

  it("leaves $mentions Vibe has no skill for untouched", () => {
    assert.strictEqual(rewriteVibeSkillMentions("$unknown go", ["file-pr"]), "$unknown go");
    assert.strictEqual(
      rewriteVibeSkillMentions("that costs $25 total", ["file-pr"]),
      "that costs $25 total",
    );
    assert.strictEqual(rewriteVibeSkillMentions("$file-pr go", []), "$file-pr go");
  });

  it("rewrites to the skill's advertised spelling", () => {
    assert.strictEqual(rewriteVibeSkillMentions("$File-PR go", ["file-pr"]), "/file-pr go");
  });

  it("leaves other currency signs alone", () => {
    assert.strictEqual(
      rewriteVibeSkillMentions("€tdd is not a skill", ["tdd"]),
      "€tdd is not a skill",
    );
  });

  it("recognizes Vibe by registry id and by local executable", () => {
    assert.isTrue(
      isMistralVibeAgent({ source: "registry", agentId: "mistral-vibe", commandPath: "" }),
    );
    assert.isTrue(
      isMistralVibeAgent({ source: "local", agentId: "", commandPath: "/opt/vibe/bin/vibe-acp" }),
    );
    assert.isFalse(isMistralVibeAgent({ source: "registry", agentId: "devin", commandPath: "" }));
    assert.isFalse(isMistralVibeAgent({ source: "local", agentId: "", commandPath: "/bin/devin" }));
  });

  it("only reads the skill hint as a skill", () => {
    assert.isTrue(isVibeSkillCommand({ input: { hint: "instructions for the skill" } }));
    assert.isFalse(isVibeSkillCommand({ input: { hint: "status | login <alias>" } }));
    assert.isFalse(isVibeSkillCommand({ input: null }));
  });
});
