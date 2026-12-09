import { describe, expect, it } from "@effect/vitest";
import type * as Command from "effect/cli/Command";

import { makeCli } from "../binCli.ts";
import { resolveFeedbackSubject } from "./FeedbackReport.ts";

// The fork's CLI parses under the `t2code` program name but ships the `t2` bin; command
// paths (and the subject list) use the `t2` spelling, as in cli/feedback.test.ts.
const listedPaths = (command: Command.Command.Any, prefix: string): ReadonlyArray<string> => {
  const path = prefix === "" ? "t2" : `${prefix} ${command.name}`;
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
  it("keeps every listed t3 command as the subject", () => {
    const paths = listedPaths(makeCli({ cloudEnabled: true }), "");
    expect(paths).toContain("t2 thread send");
    expect(paths.filter((path) => resolveFeedbackSubject(path, []) !== path)).toEqual([]);
  });

  it("resolves an unlisted T3 tool under single- or double-underscore prefixes", () => {
    const tools = ["t3_feedback", "tool_search", "tool_call"];
    for (const [name, subject] of [
      ["mcp_t3-code_tool_search", "tool_search"],
      ["t3-code_t3_feedback", "t3_feedback"],
      ["t3-code-direct.tool_call", "tool_call"],
      ["mcp_t3-code_not_a_tool", "general"],
      ["t3-code-thread_1_not_a_tool", "general"],
    ] as const) {
      expect(resolveFeedbackSubject(name, tools), name).toBe(subject);
    }
  });
});
