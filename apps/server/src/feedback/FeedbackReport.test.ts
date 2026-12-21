import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { Command } from "effect/cli";

import { makeCli } from "../binCli.ts";
import { resolveFeedbackSubject } from "./FeedbackReport.ts";

const listedPaths = (command: Command.Command.Any, prefix: string): ReadonlyArray<string> => {
  const path = prefix === "" ? command.name : `${prefix} ${command.name}`;
  return [
    path,
    ...command.subcommands.flatMap((group) =>
      group.commands
        .filter((child) => !child.unlisted)
        .flatMap((child) => listedPaths(child, path)),
    ),
  ];
};

describe("resolveFeedbackSubject", () => {
  it.effect("keeps every listed mn command and legacy t3 command as the subject", () =>
    Effect.gen(function* () {
      const paths = listedPaths(yield* makeCli({ cloudEnabled: true }), "");
      expect(paths).toContain("mn thread send");
      expect(paths.filter((path) => resolveFeedbackSubject(path, []) !== path)).toEqual([]);
      expect(resolveFeedbackSubject("t3 thread send", [])).toBe("t3 thread send");
    }),
  );

  it("resolves an unlisted T3 tool under single- or double-underscore prefixes", () => {
    const tools = ["mn_feedback", "tool_search", "tool_call"];
    for (const [name, subject] of [
      ["mcp_mncode_tool_search", "tool_search"],
      ["mncode_mn_feedback", "mn_feedback"],
      ["mncode-direct.tool_call", "tool_call"],
      ["mcp_mncode_not_a_tool", "general"],
      ["mncode-thread_1_not_a_tool", "general"],
      ["mcp_t3-code_tool_search", "tool_search"],
      ["t3-code_t3_feedback", "mn_feedback"],
      ["t3-code-direct.tool_call", "tool_call"],
      ["mcp_t3-code_not_a_tool", "general"],
      ["t3-code-thread_1_not_a_tool", "general"],
    ] as const) {
      expect(resolveFeedbackSubject(name, tools), name).toBe(subject);
    }
  });
});
