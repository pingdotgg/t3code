import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  claudeSignedOutMessage,
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
  describe("Claude home resolution", () => {
    it.effect("resolves configured Claude HOME and stamps continuation/cache keys with it", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = "~/.claude-work";
        const resolved = path.resolve(NodeOS.homedir(), ".claude-work");

        expect(yield* resolveClaudeHomePath({ homePath })).toBe(resolved);
        expect((yield* makeClaudeEnvironment({ homePath })).CLAUDE_CONFIG_DIR).toBe(resolved);
        expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(`claude:home:${resolved}`);
        expect(yield* makeClaudeCapabilitiesCacheKey({ binaryPath: "claude", homePath })).toBe(
          `claude\0${resolved}\0`,
        );
      }),
    );

    it.effect("uses inherited CLAUDE_CONFIG_DIR when homePath is empty", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const inherited = path.resolve("/tmp/claude-inherited");
        const environment = { CLAUDE_CONFIG_DIR: inherited };

        expect(yield* resolveClaudeHomePath({ homePath: "" }, environment)).toBe(inherited);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" }, environment)).toBe(
          `claude:home:${inherited}`,
        );

        const explicit = path.resolve(NodeOS.homedir(), ".claude-work");
        expect(yield* resolveClaudeHomePath({ homePath: "~/.claude-work" }, environment)).toBe(
          explicit,
        );
      }),
    );
  });

  it.effect(
    "drops the launching Claude session and Electron's run-as-Node flag, and labels processes t3-code unless overridden, without reading settings while turned off",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" });
        const host = {
          CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
          CLAUDECODE: "1",
          CLAUDE_CODE_SESSION_ID: "host-session",
          CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/host-claude.sock",
          CLAUDE_EFFORT: "high",
          ELECTRON_RUN_AS_NODE: "1",
          KEEP: "1",
        };
        const instance = [
          { name: "CLAUDE_CODE_ENTRYPOINT", value: "instance", sensitive: false },
          { name: "CLAUDE_EFFORT", value: "low", sensitive: false },
        ];

        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, undefined, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "t3-code",
          KEEP: "1",
        });
        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "instance",
          CLAUDE_EFFORT: "low",
          KEEP: "1",
        });

        yield* fileSystem.writeFileString(
          path.join(homePath, "settings.json"),
          JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: "custom" } }),
        );
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("custom");
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: false }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("instance");
      }),
  );

  describe("claudeSignedOutMessage", () => {
    it("renders copyable per-shell login commands on Windows without doubling backslashes", () => {
      const message = claudeSignedOutMessage({
        configDir: String.raw`C:\Users\me\.claude-second`,
        platform: "win32",
        cwd: String.raw`C:\Users\me\.t3\userdata`,
      });

      expect(message).toBe(
        [
          "Claude could not authenticate. Sign in to Claude Code in this provider's settings, or run one of these commands on this environment's machine, then start a new thread:",
          String.raw`PowerShell: $env:CLAUDE_CONFIG_DIR="C:\Users\me\.claude-second"; claude auth login`,
          String.raw`Command Prompt: set "CLAUDE_CONFIG_DIR=C:\Users\me\.claude-second" && claude auth login`,
          String.raw`Git Bash: CLAUDE_CONFIG_DIR='C:\Users\me\.claude-second' claude auth login`,
          "For API-key authentication, check this instance's configured credentials.",
        ].join("\n"),
      );

      const withPercent = claudeSignedOutMessage({
        configDir: String.raw`C:\Users\O'Leary\$work\100%TEMP% & co`,
        platform: "win32",
      });
      expect(withPercent).toContain(
        'PowerShell: $env:CLAUDE_CONFIG_DIR="C:\\Users\\O\'Leary\\`$work\\100%TEMP% & co"; claude auth login',
      );
      expect(withPercent).toContain(
        String.raw`Command Prompt: set CLAUDE_CONFIG_DIR=C:\Users\O'Leary\$work\100^%TEMP^% ^& co&& claude auth login`,
      );
      expect(withPercent).toContain(
        "Git Bash: CLAUDE_CONFIG_DIR='C:\\Users\\O'\\''Leary\\$work\\100%TEMP% & co' claude auth login",
      );
    });

    it("renders a single POSIX login command and names cwd only for relative paths", () => {
      expect(
        claudeSignedOutMessage({
          configDir: "/Users/O'Leary/.claude-second",
          platform: "darwin",
          cwd: "/Users/O'Leary/repo",
        }),
      ).toBe(
        [
          "Claude could not authenticate. Sign in to Claude Code in this provider's settings, or run this command on this environment's machine, then start a new thread:",
          "CLAUDE_CONFIG_DIR='/Users/O'\\''Leary/.claude-second' claude auth login",
          "For API-key authentication, check this instance's configured credentials.",
        ].join("\n"),
      );

      expect(
        claudeSignedOutMessage({
          configDir: ".claude-local",
          platform: "darwin",
          cwd: "/Users/me/repo",
        }),
      ).toBe(
        [
          "Claude could not authenticate. Sign in to Claude Code in this provider's settings, or run this command from /Users/me/repo on this environment's machine, then start a new thread:",
          "CLAUDE_CONFIG_DIR='.claude-local' claude auth login",
          "For API-key authentication, check this instance's configured credentials.",
        ].join("\n"),
      );
    });
  });
});
