import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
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
  it.effect("keeps every listed t2 command as the subject", () =>
    Effect.gen(function* () {
      const paths = listedPaths(yield* makeCli({ cloudEnabled: true }), "");
      expect(paths).toContain("t2 thread send");
      expect(paths.filter((path) => resolveFeedbackSubject(path, []) !== path)).toEqual([]);
    }),
  );

  it("resolves an unlisted T2 tool under single- or double-underscore prefixes", () => {
    const tools = ["t2_feedback", "tool_search", "tool_call"];
    for (const [name, subject] of [
      ["mcp_t2-code_tool_search", "tool_search"],
      ["t2-code_t2_feedback", "t2_feedback"],
      ["t2-code-direct.tool_call", "tool_call"],
      ["mcp_t2-code_not_a_tool", "general"],
      ["t2-code-thread_1_not_a_tool", "general"],
    ] as const) {
      expect(resolveFeedbackSubject(name, tools), name).toBe(subject);
    }
  });
});
