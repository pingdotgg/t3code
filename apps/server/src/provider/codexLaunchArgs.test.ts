import * as NodeAssert from "node:assert/strict";

import { CodexSettings } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, it } from "vite-plus/test";

import {
  codexAppServerArgs,
  codexExecLaunchArgs,
  codexLaunchArgSettingSqliteHome,
  codexMcpListLaunchArgs,
  resolveCodexLaunchArgs,
} from "./codexLaunchArgs.ts";

const decodeCodexSettings = Schema.decodeUnknownSync(CodexSettings);

describe("codexAppServerArgs", () => {
  it.each([
    {
      name: "preserves escaped TOML quotes in config values",
      launchArgs: String.raw`--config model=\"gpt-6.1-sol\" --strict-config`,
      version: "0.167.0",
      expected: ["--config", 'model="gpt-6.1-sol"', "--strict-config"],
    },
    {
      name: "lets launch args override the unload delay",
      launchArgs: "-c thread_unload_delay_secs=1800",
      expected: ["-c", "thread_unload_delay_secs=1800"],
    },
    {
      name: "preserves an escaped trailing space in saved launch arguments",
      launchArgs: "--cloud-skills-snapshot /tmp/skills.json\\ ",
      expected: ["--cloud-skills-snapshot", "/tmp/skills.json "],
    },
    {
      name: "drops unescaped Unicode padding around saved launch arguments",
      launchArgs: "\u00a0--strict-config\u00a0",
      version: "0.167.0",
      expected: ["--strict-config"],
    },
    {
      name: "preserves an escaped trailing space in the environment override",
      launchArgs: "--strict-config",
      environment: { T3CODE_CODEX_LAUNCH_ARGS: "--cloud-skills-snapshot skills.json\\ " },
      expected: ["--cloud-skills-snapshot", "skills.json "],
    },
    {
      name: "uses configured arguments when the environment override is blank",
      launchArgs: "--strict-config",
      environment: { T3CODE_CODEX_LAUNCH_ARGS: " \t " },
      version: "0.167.0",
      expected: ["--strict-config"],
    },
  ])("asks Codex to unload unsubscribed threads immediately and $name", (row) => {
    const settings = decodeCodexSettings({ launchArgs: row.launchArgs });
    const launchArgs = resolveCodexLaunchArgs(settings.launchArgs, row.environment ?? {});
    NodeAssert.deepStrictEqual(codexAppServerArgs(launchArgs, row.version, undefined), [
      "app-server",
      "-c",
      "thread_unload_delay_secs=0",
      ...row.expected,
    ]);
  });
});

describe("codexExecLaunchArgs", () => {
  it("keeps shared codex flags and omits app-server-only flags", () => {
    NodeAssert.deepStrictEqual(
      codexExecLaunchArgs(
        '--strict-config --enable foo --listen off --config model="gpt 5"',
        undefined,
      ),
      ["--strict-config", "--enable", "foo", "--config", "model=gpt 5"],
    );
  });
});

describe("codexLaunchArgSettingSqliteHome", () => {
  it.each([
    ['-c sqlite_home="/my shadow"', "sqlite_home=/my shadow"],
    ["--config sqlite_home=/shadow", "sqlite_home=/shadow"],
    ["--config=sqlite_home='/shadow'", "--config=sqlite_home=/shadow"],
    ["-csqlite_home=/shadow", "-csqlite_home=/shadow"],
    ["-c=sqlite_home=/shadow", "-c=sqlite_home=/shadow"],
    ["--strict-config -c ' sqlite_home = \"/shadow\"'", ' sqlite_home = "/shadow"'],
    // Codex 0.170.0 ignores a quoted key, but a later release may not.
    [`-c '"sqlite_home"="/shadow"'`, '"sqlite_home"="/shadow"'],
  ])("finds the override in %s", (launchArgs, expected) => {
    NodeAssert.equal(codexLaunchArgSettingSqliteHome(launchArgs), expected);
  });

  // regression: #24486 any argument holding `sqlite_home=` counted, so Windows refused an MCP
  // server's own variable and text that only mentioned the setting.
  it.each([
    `-c 'mcp_servers.example.env.sqlite_home="MCP-only"'`,
    `--config=mcp_servers.example.env.sqlite_home=MCP-only`,
    `-c 'developer_instructions="Leave sqlite_home=unset"'`,
    "-c sqlite_home.nested=1",
    "-c model=sqlite_home",
    "--strict-config --enable sqlite_home",
    "",
  ])("leaves %s alone", (launchArgs) => {
    NodeAssert.equal(codexLaunchArgSettingSqliteHome(launchArgs), undefined);
  });
});

describe("pinned SQLite home", () => {
  // regression: #24486 a sqlite_home in any Codex config layer outranked CODEX_SQLITE_HOME.
  it("puts the SQLite home T3 validated after the launch args of every Codex command", () => {
    const environment = { T3CODE_CODEX_SQLITE_HOME: String.raw`C:\Users\me\.codex` };
    const pin = ["-c", String.raw`sqlite_home='C:\Users\me\.codex'`];

    NodeAssert.deepStrictEqual(codexAppServerArgs("--strict-config", "0.170.0", environment), [
      "app-server",
      "-c",
      "thread_unload_delay_secs=0",
      "--strict-config",
      ...pin,
    ]);
    NodeAssert.deepStrictEqual(codexExecLaunchArgs("--strict-config", environment), [
      "--strict-config",
      ...pin,
    ]);
    NodeAssert.deepStrictEqual(codexMcpListLaunchArgs("--enable foo", environment), [
      "--enable",
      "foo",
      ...pin,
    ]);
    // A TOML literal string cannot hold an apostrophe.
    NodeAssert.deepStrictEqual(
      codexMcpListLaunchArgs("", { T3CODE_CODEX_SQLITE_HOME: String.raw`C:\O'Neil\.codex` }),
      ["-c", String.raw`sqlite_home="C:\\O'Neil\\.codex"`],
    );
  });
});
