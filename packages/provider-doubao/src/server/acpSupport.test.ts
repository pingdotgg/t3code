import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { DoubaoSettings } from "../settings.ts";
import {
  buildDoubaoAcpSpawnInput,
  doubaoApprovalOptions,
  doubaoModeValue,
  doubaoPermissionDisposition,
  resolveDoubaoNativeBinaryPath,
} from "./acpSupport.ts";

const decodeSettings = Schema.decodeUnknownSync(DoubaoSettings);

describe("DoubaoAcpSupport", () => {
  it("always launches `doubao acp serve`, never the bare TUI", () => {
    assert.deepEqual(buildDoubaoAcpSpawnInput(decodeSettings({}), "/work"), {
      command: "doubao",
      args: ["acp", "serve"],
      cwd: "/work",
    });
    const custom = buildDoubaoAcpSpawnInput(
      decodeSettings({ binaryPath: "C:\\tools\\doubao.exe" }),
      "/work",
      { DOUBAO_CLI_PPE_ENV: "test" },
    );
    assert.equal(custom.command, "C:\\tools\\doubao.exe");
    assert.deepEqual(custom.args, ["acp", "serve"]);
    assert.deepEqual(custom.env, { DOUBAO_CLI_PPE_ENV: "test" });
  });

  it("maps T3 runtime modes onto Doubao's three ACP modes", () => {
    assert.equal(doubaoModeValue({ runtimeMode: "approval-required" }), "default");
    // ACP has no "allow edits, ask the rest"; T3's client policy grants the edits.
    assert.equal(doubaoModeValue({ runtimeMode: "auto-accept-edits" }), "default");
    assert.equal(doubaoModeValue({ runtimeMode: "auto" }), "default");
    assert.equal(doubaoModeValue({ runtimeMode: "full-access" }), "bypass_permissions");
    // Plan wins over every runtime mode.
    assert.equal(doubaoModeValue({ runtimeMode: "full-access", interactionMode: "plan" }), "plan");
    assert.equal(
      doubaoModeValue({ runtimeMode: "approval-required", interactionMode: "plan" }),
      "plan",
    );
  });

  it("offers only approval choices Doubao actually advertises", () => {
    const request = (kinds: ReadonlyArray<"allow_once" | "allow_always" | "reject_once">) => ({
      sessionId: "s",
      toolCall: { toolCallId: "t", title: "run", kind: "execute", status: "pending" },
      options: kinds.map((kind) => ({ optionId: kind, kind, name: kind })),
    });
    assert.deepEqual(
      doubaoApprovalOptions(request(["allow_once", "reject_once"]) as never).map(
        (option) => option.decision,
      ),
      ["accept", "decline", "cancel"],
    );
    assert.deepEqual(
      doubaoApprovalOptions(request(["allow_always", "reject_once"]) as never).map(
        (option) => option.decision,
      ),
      ["acceptForSession", "decline", "cancel"],
    );
    assert.deepEqual(doubaoApprovalOptions(request([]) as never), [
      { decision: "cancel", label: "Cancel" },
    ]);
  });

  it("never answers a policy approval with Doubao's persistent allow_always", () => {
    const request = (kinds: ReadonlyArray<"allow_once" | "allow_always">) => ({
      sessionId: "s",
      toolCall: { toolCallId: "t", title: "edit", kind: "edit", status: "pending" },
      options: kinds.map((kind) => ({ optionId: kind, kind, name: kind })),
    });
    const policy = {
      runtimeMode: "full-access" as const,
      cwd: "/work",
    };
    assert.equal(doubaoPermissionDisposition(policy, request(["allow_once"]) as never), "allow");
    // No one-time option: fall back to asking instead of persisting a grant.
    assert.equal(doubaoPermissionDisposition(policy, request(["allow_always"]) as never), "ask");
  });

  it("resolves the native Doubao runtime binary across win32, darwin, and linux", () => {
    const winExpected = "C:\\Users\\demo\\AppData\\Local\\doubao_cli\\app\\current\\doubao.exe";
    assert.deepEqual(
      resolveDoubaoNativeBinaryPath({
        platform: "win32",
        env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
        homeDir: "C:\\Users\\demo",
        isFileSync: (p) => p === winExpected,
      }),
      { command: winExpected, directNative: true },
    );
    assert.deepEqual(
      resolveDoubaoNativeBinaryPath({
        configuredBinaryPath: "C:\\nodejs\\doubao.cmd",
        platform: "win32",
        env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
        homeDir: "C:\\Users\\demo",
        isFileSync: (p) => p === winExpected,
      }),
      { command: winExpected, directNative: true },
    );

    const macExpected = "/Users/demo/Library/Application Support/doubao_cli/app/current/doubao";
    assert.deepEqual(
      resolveDoubaoNativeBinaryPath({
        platform: "darwin",
        env: {},
        homeDir: "/Users/demo",
        isFileSync: (p) => p === macExpected,
      }),
      { command: macExpected, directNative: true },
    );

    const linuxExpected = "/custom/xdg/doubao_cli/app/current/doubao";
    assert.deepEqual(
      resolveDoubaoNativeBinaryPath({
        platform: "linux",
        env: { XDG_DATA_HOME: "/custom/xdg" },
        homeDir: "/home/demo",
        isFileSync: (p) => p === linuxExpected,
      }),
      { command: linuxExpected, directNative: true },
    );

    assert.deepEqual(
      resolveDoubaoNativeBinaryPath({
        configuredBinaryPath: "/opt/custom/doubao",
        platform: "darwin",
        env: {},
        homeDir: "/Users/demo",
        isFileSync: () => true,
      }),
      { command: "/opt/custom/doubao", directNative: false },
    );
    assert.deepEqual(
      resolveDoubaoNativeBinaryPath({
        platform: "win32",
        env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
        homeDir: "C:\\Users\\demo",
        isFileSync: () => false,
      }),
      { command: "doubao", directNative: false },
    );
  });
});
