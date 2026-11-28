import { describe, expect, it } from "vite-plus/test";

import { analyzeCommandLine, optionValue, positionalArgs } from "./commandLine.ts";

describe("analyzeCommandLine", () => {
  it("splits a plain command into its program and arguments", () => {
    expect(analyzeCommandLine("glab mr view 42 -F json")).toEqual({
      program: "glab",
      args: ["mr", "view", "42", "-F", "json"],
      asksForJson: true,
      shaped: false,
    });
  });

  it.each([
    ["bash -lc 'glab mr view 42 -F json'"],
    ['/bin/zsh -c "glab mr view 42 -F json"'],
    ["sh -c 'glab mr view 42 -F json'"],
    ["bash -cl 'glab mr view 42 -F json'"],
  ])("unwraps one shell wrapper: %s", (command) => {
    expect(analyzeCommandLine(command)).toEqual({
      program: "glab",
      args: ["mr", "view", "42", "-F", "json"],
      asksForJson: true,
      shaped: false,
    });
  });

  it("unwraps only one wrapper", () => {
    expect(analyzeCommandLine(`bash -lc "sh -c 'glab mr view 42'"`)?.program).toBe("sh");
  });

  it("rejects a wrapper whose script is compound", () => {
    expect(analyzeCommandLine("bash -lc 'glab mr view 42 -F json | jq .'")).toBeNull();
  });

  it("rejects a wrapper followed by extra arguments", () => {
    expect(analyzeCommandLine("bash -c 'glab mr view 42' extra")).toBeNull();
  });

  it("keeps a shell that runs a script file as the program", () => {
    expect(analyzeCommandLine("bash ./deploy.sh")?.program).toBe("bash");
  });

  it("strips leading variable assignments outside and inside a wrapper", () => {
    expect(analyzeCommandLine("GITLAB_HOST=gitlab.example.com NO_COLOR=1 glab mr view 42")).toEqual(
      {
        program: "glab",
        args: ["mr", "view", "42"],
        asksForJson: false,
        shaped: false,
      },
    );
    expect(
      analyzeCommandLine("FOO=1 bash -lc 'BAR=\"a b\" dp pair digest example-pair --json'"),
    ).toEqual({
      program: "dp",
      args: ["pair", "digest", "example-pair", "--json"],
      asksForJson: true,
      shaped: false,
    });
  });

  it("keeps an assignment-shaped word after the program as an argument", () => {
    expect(analyzeCommandLine("glab mr view KEY=1")?.args).toEqual(["mr", "view", "KEY=1"]);
  });

  it.each([
    ["/usr/local/bin/glab mr view 42", "glab"],
    ["./bin/dp initiative show --json", "dp"],
    ["../tools/dp initiative show --json", "dp"],
  ])("reduces a program path to its name: %s", (command, program) => {
    expect(analyzeCommandLine(command)?.program).toBe(program);
  });

  it("reads single quotes, double quotes, escapes and adjacent quoted parts", () => {
    expect(
      analyzeCommandLine(`dp pair digest 'my pair' "a \\"b\\"" ab'cd'"ef" x\\ y ''`)?.args,
    ).toEqual(["pair", "digest", "my pair", 'a "b"', "abcdef", "x y", ""]);
  });

  it("keeps operator characters inside quotes as text", () => {
    expect(analyzeCommandLine(`glab mr view 'a|b;c>d&e' "f<g(h)"`)?.args).toEqual([
      "mr",
      "view",
      "a|b;c>d&e",
      "f<g(h)",
    ]);
  });

  it("keeps a newline inside quotes", () => {
    expect(analyzeCommandLine("glab mr view 'a\nb'")?.args).toEqual(["mr", "view", "a\nb"]);
  });

  it("ignores surrounding whitespace and a trailing newline", () => {
    expect(analyzeCommandLine("  glab mr view 42 -F json\n")?.args).toEqual([
      "mr",
      "view",
      "42",
      "-F",
      "json",
    ]);
  });

  it.each([
    ["pipe", "glab mr view 42 -F json | jq ."],
    ["pipe without spaces", "glab mr view 42 -F json|jq ."],
    ["semicolon", "glab mr view 42 -F json; echo done"],
    ["and-chain", "cd repo && glab mr view 42 -F json"],
    ["or-chain", "glab mr view 42 -F json || true"],
    ["background", "glab mr view 42 -F json &"],
    ["output redirection", "glab mr view 42 -F json > out.json"],
    ["append redirection", "glab mr view 42 -F json >> out.json"],
    ["stderr redirection", "glab mr view 42 -F json 2>&1"],
    ["input redirection", "glab mr view 42 -F json < input"],
    ["subshell", "(glab mr view 42 -F json)"],
    ["backticks", "glab mr view `cat id` -F json"],
    ["command substitution", "glab mr view $(cat id) -F json"],
    ["substitution in double quotes", 'glab mr view "$(cat id)" -F json'],
    ["backticks in double quotes", 'glab mr view "`cat id`" -F json'],
    ["heredoc", "glab mr view 42 -F json <<EOF\nbody\nEOF"],
    ["newline", "glab mr view 42 -F json\necho done"],
    ["carriage return", "glab mr view 42 -F json\r\necho done"],
  ])("rejects a %s", (_form, command) => {
    expect(analyzeCommandLine(command)).toBeNull();
  });

  it.each([
    ["an unterminated single quote", "glab mr view 'oops"],
    ["an unterminated double quote", 'glab mr view "oops'],
    ["an empty command", ""],
    ["only whitespace", "   "],
    ["only assignments", "FOO=1 BAR=2"],
  ])("rejects %s", (_case, command) => {
    expect(analyzeCommandLine(command)).toBeNull();
  });

  it.each([
    ["-F json"],
    ["-F=json"],
    ["--output json"],
    ["--output=json"],
    ["-output json"],
    ["--json"],
    ["-json"],
    ["--format json"],
    ["--format=json"],
    ["-format json"],
    ["-format=json"],
  ])("sees %s as asking for JSON", (flag) => {
    const invocation = analyzeCommandLine(`glab mr view 42 ${flag}`);
    expect(invocation?.asksForJson).toBe(true);
    expect(invocation?.shaped).toBe(false);
  });

  it.each([["-F text"], ["--output text"], ["--format jsonl"], [""], ["json"], ["--jsonish"]])(
    "does not see %j as asking for JSON",
    (flag) => {
      expect(analyzeCommandLine(`glab mr view 42 ${flag}`)?.asksForJson).toBe(false);
    },
  );

  it.each([
    ["--jq .title"],
    ["--jq=.title"],
    ["-jq .title"],
    ["--fields title"],
    ["--shape compact"],
    ["--all"],
    ["--items"],
    ["--each"],
    ["--format table"],
    ["--format=jsonl"],
  ])("sees %s as shaping the output", (flag) => {
    expect(analyzeCommandLine(`mcp-gateway call some_tool --json ${flag}`)?.shaped).toBe(true);
  });
});

describe("positionalArgs", () => {
  it("skips flags, the values of value flags, and inline values", () => {
    expect(
      positionalArgs(
        ["mr", "view", "-R", "example/project", "--output=json", "-c", "42", "--", "-literal"],
        new Set(["-R", "--repo", "-F", "--output"]),
      ),
    ).toEqual(["mr", "view", "42", "-literal"]);
  });
});

describe("optionValue", () => {
  it("reads a separate or inline value for any of the names", () => {
    expect(optionValue(["ci", "get", "-b", "example-branch"], ["-b", "--branch"])).toBe(
      "example-branch",
    );
    expect(optionValue(["ci", "get", "--branch=example-branch"], ["-b", "--branch"])).toBe(
      "example-branch",
    );
  });

  it("returns undefined for a missing option or one with no value after it", () => {
    expect(optionValue(["ci", "get"], ["-b", "--branch"])).toBeUndefined();
    expect(optionValue(["ci", "get", "-b"], ["-b", "--branch"])).toBeUndefined();
  });
});
