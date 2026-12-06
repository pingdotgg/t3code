import { describe, expect, it } from "@effect/vitest";

import { makeCli } from "../binCli.ts";
import { resolveFeedbackSubject } from "./FeedbackReport.ts";

interface CommandNode {
  readonly name: string;
  readonly unlisted?: boolean;
  readonly subcommands: ReadonlyArray<{ readonly commands: ReadonlyArray<CommandNode> }>;
}

const listedPaths = (command: CommandNode, prefix: string): ReadonlyArray<string> => {
  const path = prefix === "" ? command.name : `${prefix} ${command.name}`;
  return [
    path,
    ...command.subcommands.flatMap((group) =>
      group.commands
        .filter((child) => child.unlisted !== true)
        .flatMap((child) => listedPaths(child, path)),
    ),
  ];
};

describe("resolveFeedbackSubject", () => {
  it("keeps every listed t3 command as the subject", () => {
    const paths = listedPaths(makeCli({ cloudEnabled: true }) as unknown as CommandNode, "");
    expect(paths).toContain("t3 thread send");
    expect(paths.filter((path) => resolveFeedbackSubject(path, []) !== path)).toEqual([]);
  });
});
