import { assert, describe, it } from "@effect/vitest";
import type * as EffectAcpSchema from "effect-acp/compat";

import { normalizeAcpRegistryCommands } from "./probe.ts";
import { isMistralVibeAgent, isVibeSkillCommand, rewriteVibeSkillMentions } from "./vibeAcp.ts";

// Trimmed from `vibe-acp` 3.1.4's available_commands_update: skills carry the fixed skill hint,
// built-in commands carry their own hint or none.
const vibeCommands: ReadonlyArray<EffectAcpSchema.AvailableCommand> = [
  {
    name: "file-pr",
    description: "Use when the user asks to file, open, or create a PR or Pull Request.",
    input: { type: "text", hint: "instructions for the skill" },
  },
  {
    name: "compact",
    description: "Compact conversation history by summarizing.",
    input: { type: "text", hint: "Optional instructions to guide the compaction summary" },
  },
  { name: "log", description: "Show path to current session log directory" },
];

describe("Vibe skills", () => {
  it("files Vibe's bare-named skill commands under skills instead of commands", () => {
    const { skills, slashCommands } = normalizeAcpRegistryCommands(vibeCommands, true);

    assert.deepStrictEqual(
      skills.map((skill) => skill.name),
      ["file-pr"],
    );
    assert.deepStrictEqual(
      slashCommands.map((command) => command.name),
      ["compact", "log"],
    );
  });

  it("leaves the bare names of every other ACP agent as commands", () => {
    const { skills, slashCommands } = normalizeAcpRegistryCommands(vibeCommands);

    assert.deepStrictEqual(skills, []);
    assert.deepStrictEqual(
      slashCommands.map((command) => command.name),
      ["file-pr", "compact", "log"],
    );
  });

  it("still strips the $ prefix agents like Copilot advertise", () => {
    const { skills } = normalizeAcpRegistryCommands([
      { name: "$review", description: "Review the diff", input: null },
    ]);

    assert.deepStrictEqual(
      skills.map((skill) => skill.name),
      ["review"],
    );
  });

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

  it("matches a skill name the user typed in another case", () => {
    assert.strictEqual(rewriteVibeSkillMentions("$File-PR go", ["file-pr"]), "/File-PR go");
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
