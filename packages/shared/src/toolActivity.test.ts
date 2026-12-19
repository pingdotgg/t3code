import { describe, expect, it } from "vite-plus/test";

import {
  classifyToolActivity,
  commandNotificationLabel,
  mergeToolActivityData,
  truncatedCommandNotificationPrefix,
} from "./toolActivity.ts";

describe("toolActivity", () => {
  it("classifies from kind and toolName without sniffing titles", () => {
    expect(classifyToolActivity({ data: { kind: "read" } })).toBe("read");
    expect(classifyToolActivity({ data: { toolName: "Grep" } })).toBe("search");
    expect(classifyToolActivity({ data: { toolName: "Read" } })).toBe("read");
    for (const toolName of ["github.read_file", "mongodb.find", "mcp__github__read_file"]) {
      expect(classifyToolActivity({ data: { toolName } })).toBe("other");
    }
    expect(classifyToolActivity({ title: "Find", data: {} })).toBe("other");
  });

  it("keeps the previous rawInput when a later update is empty and replaces it otherwise", () => {
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: {}, kind: "read" }),
    ).toEqual({
      rawInput: { path: "src/a.ts" },
      kind: "read",
    });
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: { startLine: 4 } }),
    ).toEqual({ rawInput: { startLine: 4 } });
  });

  it("parses only single-command notifications and rejects multi-command summaries", () => {
    const command = (summary: string) => ({ source: { kind: "command" as const }, summary });

    for (const summary of [
      'Command "npm test" and command "npm run lint" finished',
      'Command "npm test" (exit 0) and command "npm run lint" finished',
      'Command "npm test" failed (exit 1) and command "npm run lint" finished',
      'Command "npm test" was stopped (exit -15) and command "npm run lint" updated',
      'Command "npm test" and command "pnpm test xxx…" finished',
      'Command "a", command "b" and command "c" finished',
      'Command "a", command and command "c" finished',
      'Command "a", command (exit 0) and command "c" finished',
      'Command "a", command failed and command "c" finished',
      'Command "a" failed (exit 1), command was stopped (exit -15) and command "c" finished',
    ]) {
      expect(commandNotificationLabel(command(summary))).toBeUndefined();
      expect(truncatedCommandNotificationPrefix(command(summary))).toBeUndefined();
    }

    expect(commandNotificationLabel(command('Command "echo "a" && echo "b"" finished'))).toEqual({
      label: 'Command "echo "a" && echo "b"',
      command: 'echo "a" && echo "b"',
      suffix: '" finished',
    });
    expect(
      commandNotificationLabel(command('Command "git commit -m "fix command"" finished')),
    ).toEqual({
      label: 'Command "git commit -m "fix command"',
      command: 'git commit -m "fix command"',
      suffix: '" finished',
    });
    expect(
      commandNotificationLabel(command('Command "sh -c \'echo "ok" and command\'" finished')),
    ).toEqual({
      label: 'Command "sh -c \'echo "ok" and command\'',
      command: "sh -c 'echo \"ok\" and command'",
      suffix: '" finished',
    });
    expect(
      commandNotificationLabel(command('Command "sh -c \'echo "ok" and command foo\'" finished')),
    ).toEqual({
      label: 'Command "sh -c \'echo "ok" and command foo\'',
      command: "sh -c 'echo \"ok\" and command foo'",
      suffix: '" finished',
    });
    expect(commandNotificationLabel(command('Command "echo "a" and command" finished'))).toEqual({
      label: 'Command "echo "a" and command',
      command: 'echo "a" and command',
      suffix: '" finished',
    });
    expect(commandNotificationLabel(command('Command "sleep 60" was stopped (exit -15)'))).toEqual({
      label: 'Command "sleep 60',
      command: "sleep 60",
      suffix: '" was stopped (exit -15)',
    });
    expect(
      truncatedCommandNotificationPrefix(command('Command "pnpm test --filter…" failed (exit -1)')),
    ).toBe("pnpm test --filter");
  });
});
