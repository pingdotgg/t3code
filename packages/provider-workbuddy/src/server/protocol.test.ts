// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { WorkBuddySettings } from "../settings.ts";
import {
  buildWorkBuddyStreamLaunch,
  resolveWorkBuddyLaunchArgs,
  spawnWorkBuddyStreamConnection,
} from "./protocol.ts";

const baseSettings = (overrides: Partial<WorkBuddySettings> = {}): WorkBuddySettings => ({
  enabled: true,
  binaryPath: "codebuddy",
  cliEntryPath: "",
  homePath: "",
  launchArgs: "",
  customModels: [],
  ...overrides,
});

describe("WorkBuddy protocol", () => {
  it("validates custom launch args and blocks protocol-owned flags", () => {
    const valid = resolveWorkBuddyLaunchArgs("--verbose-custom --max-turns 10");
    expect(valid).toEqual({ ok: true, args: ["--verbose-custom", "--max-turns", "10"] });

    const blocked = resolveWorkBuddyLaunchArgs("--input-format text --model foo");
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.message).toContain("--input-format");
    }
  });

  it("builds direct binary and node entrypoint stream-json launches", () => {
    const direct = buildWorkBuddyStreamLaunch({
      settings: baseSettings({ launchArgs: "--debug" }),
      homeDir: "/home/dev",
      permissionMode: "default",
      model: "deepseek-v4.1",
      sessionId: "sess-123",
      appendSystemPrompt: "Remember memory",
      mcpConfigPath: "/tmp/mcp.json",
    });
    expect(direct).not.toBeInstanceOf(Error);
    if (!(direct instanceof Error)) {
      expect(direct.command).toBe("codebuddy");
      expect(direct.args).toContain("-p");
      expect(direct.args).toContain("--input-format");
      expect(direct.args).toContain("--output-format");
      expect(direct.args).toContain("stream-json");
      expect(direct.args).toContain("--include-partial-messages");
      expect(direct.args).toContain("--replay-user-messages");
      expect(direct.args).toContain("--session-id");
      expect(direct.args).toContain("sess-123");
      expect(direct.args).toContain("--model");
      expect(direct.args).toContain("deepseek-v4.1");
      expect(direct.args).toContain("--append-system-prompt");
      expect(direct.args).toContain("--mcp-config");
      expect(direct.args).toContain("--strict-mcp-config");
      expect(direct.args).toContain("--debug");
    }

    const withEntry = buildWorkBuddyStreamLaunch({
      settings: baseSettings({
        binaryPath: process.execPath,
        cliEntryPath: "~/workbuddy/cli.mjs",
      }),
      homeDir: "/home/dev",
      permissionMode: "bypassPermissions",
      resumeSessionId: "sess-existing",
    });
    expect(withEntry).not.toBeInstanceOf(Error);
    if (!(withEntry instanceof Error)) {
      expect(withEntry.command).toBe(process.execPath);
      expect(withEntry.args[0]).toBe(NodePath.join("/home/dev", "workbuddy/cli.mjs"));
      expect(withEntry.args).toContain("--resume");
      expect(withEntry.args).toContain("sess-existing");
      expect(withEntry.args).toContain("--permission-mode");
      expect(withEntry.args).toContain("bypassPermissions");
    }
  });

  it.live("exchanges stream-json frames and control requests over stdio", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = [
          'const readline = require("node:readline");',
          "const rl = readline.createInterface({ input: process.stdin });",
          'rl.on("line", (line) => {',
          "  if (!line.trim()) return;",
          "  const msg = JSON.parse(line);",
          '  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {',
          '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { models: [] } } }) + "\\n");',
          '    process.stdout.write(JSON.stringify({ type: "control_request", request_id: "tool-req-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pwd" } } }) + "\\n");',
          '  } else if (msg.type === "control_response") {',
          '    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "done" }) + "\\n");',
          "    rl.close();",
          "  }",
          "});",
        ].join("\n");

        const connection = yield* spawnWorkBuddyStreamConnection({
          command: process.execPath,
          args: ["-e", script],
          cwd: process.cwd(),
          env: process.env,
        });

        const init = yield* connection.sendControlRequest("initialize", {}, 5_000);
        expect(init).toEqual({ models: [] });

        const collected = yield* Stream.fromQueue(connection.events).pipe(
          Stream.tap((event) =>
            event.kind === "frame" && event.payload.type === "control_request"
              ? connection.sendControlResponse({
                  requestId: String(event.payload.request_id),
                  allow: true,
                  updatedInput: { command: "pwd" },
                })
              : Effect.void,
          ),
          Stream.takeUntil((event) => event.kind === "frame" && event.payload.type === "result"),
          Stream.runCollect,
        );

        const frames = Array.from(collected).flatMap((event) =>
          event.kind === "frame" ? [event.payload.type] : [],
        );
        expect(frames).toContain("control_request");
        expect(frames).toContain("result");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
