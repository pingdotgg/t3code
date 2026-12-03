import { AuthTerminalOperateScope, AuthTerminalReadScope } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { accessMcpUrl, togglePairingScope } from "./accessLogic.ts";
import { confirmQuestion } from "./confirmQuestion.ts";
import { parsePairingUrlFields } from "./pairingFields.ts";

describe("Sharing & access parity with apps/web", () => {
  it("offers this machine's MCP URL only over loopback or https", () => {
    assert.deepStrictEqual(accessMcpUrl("http://localhost:6788", null), {
      url: "http://localhost:6788/mcp",
      tunnel: false,
    });
    assert.isNull(accessMcpUrl("http://192.168.1.20:3773", null));
  });

  it("keeps terminal:read with terminal:operate", () => {
    assert.deepStrictEqual(togglePairingScope([], AuthTerminalOperateScope, true), [
      AuthTerminalOperateScope,
      AuthTerminalReadScope,
    ]);
    assert.deepStrictEqual(
      togglePairingScope(
        [AuthTerminalOperateScope, AuthTerminalReadScope],
        AuthTerminalReadScope,
        false,
      ),
      [],
    );
  });
});

describe("Add environment parity with apps/web", () => {
  it("reads a pasted pairing link as its origin and code, and a bare URL as no code", () => {
    assert.deepStrictEqual(parsePairingUrlFields("https://box.example.com/pair#token=abc123"), {
      host: "https://box.example.com",
      pairingCode: "abc123",
    });
    // apps/web still asks for a code here; the old check let any `://` host through.
    assert.isNull(parsePairingUrlFields("https://box.example.com"));
  });

  it("splits a removal question into title and description", () => {
    assert.deepStrictEqual(
      confirmQuestion("Remove Box from this device?\nThis forgets it.", true),
      {
        title: "Remove Box from this device?",
        description: "This forgets it.",
        destructive: true,
      },
    );
  });
});
