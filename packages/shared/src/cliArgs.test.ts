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

  it("collects variadic and repeated listFlags joined with commas", () => {
    const opts = { listFlags: ["disallowedTools"] };
    expect(
      parseCliArgs(
        '--disallowedTools= --disallowedTools "Bash(git *)" Edit --disallowedTools=Write,Read --disallowedTools= --disallowedTools -d',
        opts,
      ),
    ).toEqual({
      flags: { disallowedTools: "Bash(git *),Edit,Write,Read" },
      positionals: ["-d"],
    });
    expect(parseCliArgs("--disallowedTools= --disallowedTools=", opts)).toEqual({
      flags: { disallowedTools: "" },
      positionals: [],
    });
    expect(parseCliArgs("--disallowedTools Bash -- Edit", opts)).toEqual({
      flags: { disallowedTools: "Bash" },
      positionals: ["Edit"],
    });
    expect(parseCliArgs("--disallowedTools --model sonnet", opts)).toEqual({
      flags: { disallowedTools: null, model: "sonnet" },
      positionals: [],
    });
  });
});
