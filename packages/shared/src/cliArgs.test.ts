import { describe, expect, it } from "vite-plus/test";

import { parseCliArgs, tokenizeCliArgs } from "./cliArgs.ts";

describe("tokenizeCliArgs", () => {
  it("preserves escaped double quotes outside quoted values", () => {
    expect(tokenizeCliArgs(String.raw`--config model=\"gpt-6.1-sol\" --strict-config`)).toEqual([
      "--config",
      'model="gpt-6.1-sol"',
      "--strict-config",
    ]);
  });

  it("preserves quoted values and escaped spaces", () => {
    expect(
      tokenizeCliArgs(
        String.raw`--config model="gpt 5" --enable foo\ bar --config=profile='work profile'`,
      ),
    ).toEqual(["--config", "model=gpt 5", "--enable", "foo bar", "--config=profile=work profile"]);

    for (const whitespace of [" ", "\t"]) {
      const args = `--add-dir /tmp/project\\${whitespace}`;
      expect(tokenizeCliArgs(args)).toEqual(["--add-dir", `/tmp/project${whitespace}`]);
      expect(tokenizeCliArgs(`${args} --verbose`)).toEqual([
        "--add-dir",
        `/tmp/project${whitespace}`,
        "--verbose",
      ]);
    }

    for (const whitespace of ["\u00a0", "\u2003", "\u2028", "\u2029"]) {
      const path = `/tmp/project${whitespace}name`;
      expect(tokenizeCliArgs(`--add-dir ${path} --verbose`)).toEqual([
        "--add-dir",
        path,
        "--verbose",
      ]);
    }
  });

  it("preserves literal backslashes in path values", () => {
    expect(
      tokenizeCliArgs(String.raw`--config cacheDir=C:\Users\me --config "quoted=C:\Users\me"`),
    ).toEqual([
      "--config",
      String.raw`cacheDir=C:\Users\me`,
      "--config",
      String.raw`quoted=C:\Users\me`,
    ]);
  });

  it("preserves quoted Windows UNC paths without changing escaped ones or Linux", () => {
    expect(tokenizeCliArgs(String.raw`--add-dir "\\server\Shared Folder"`, "win32")).toEqual([
      "--add-dir",
      String.raw`\\server\Shared Folder`,
    ]);
    expect(tokenizeCliArgs(String.raw`--add-dir="\\server\Shared Folder"`, "win32")).toEqual([
      String.raw`--add-dir=\\server\Shared Folder`,
    ]);
    expect(tokenizeCliArgs(String.raw`--add-dir "\\\\server\\Shared Folder"`, "win32")).toEqual([
      "--add-dir",
      String.raw`\\server\Shared Folder`,
    ]);
    expect(tokenizeCliArgs(String.raw`--add-dir "\\server\Shared Folder"`, "linux")).toEqual([
      "--add-dir",
      String.raw`\server\Shared Folder`,
    ]);
  });

  it("unescapes backslashes in quoted Windows text that is not a path", () => {
    const flag = "--append-system-prompt";
    for (const [quoted, value] of [
      [String.raw`"Use regex=\\d+\$"`, String.raw`Use regex=\d+$`],
      [String.raw`"regex=\\bTODO\b matches"`, String.raw`regex=\bTODO\b matches`],
      [String.raw`"\\bTODO\b matches"`, String.raw`\bTODO\b matches`],
    ]) {
      expect(tokenizeCliArgs(`--add-dir C:\\a ${flag} ${quoted}`, "win32")).toEqual([
        "--add-dir",
        String.raw`C:\a`,
        flag,
        value,
      ]);
      expect(tokenizeCliArgs(`${flag}=${quoted}`, "win32")).toEqual([`${flag}=${value}`]);
    }
  });
});

describe("parseCliArgs", () => {
  it("parses --key=value mixed with boolean flags", () => {
    expect(parseCliArgs("--chrome --model=claude-sonnet-4-6 --debug")).toEqual({
      flags: { chrome: null, model: "claude-sonnet-4-6", debug: null },
      positionals: [],
    });
  });

  it("collects positionals mixed with flags (argv array)", () => {
    expect(parseCliArgs(["1.2.3", "--root", "/path", "--github-output"])).toEqual({
      flags: { root: "/path", "github-output": null },
      positionals: ["1.2.3"],
    });
  });

  it.each([{ args: "--effort low -- --effort high --chrome" }])(
    "ends option parsing at -- for $args",
    ({ args }) => {
      expect(parseCliArgs(args)).toEqual({
        flags: { effort: "low" },
        positionals: ["--effort", "high", "--chrome"],
      });
    },
  );

  it("boolean flag does not consume next token as value", () => {
    expect(parseCliArgs(["--github-output", "1.2.3"], { booleanFlags: ["github-output"] })).toEqual(
      {
        flags: { "github-output": null },
        positionals: ["1.2.3"],
      },
    );
  });
});
