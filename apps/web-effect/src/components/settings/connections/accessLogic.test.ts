import { AuthTerminalOperateScope, AuthTerminalReadScope } from "@t3tools/contracts/auth";
import { assert, describe, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import { accessMcpUrl, togglePairingScope } from "./accessLogic.ts";
import { confirmQuestion } from "./confirmQuestion.ts";
import { parsePairingUrlFields } from "./pairingFields.ts";
import { pairingShare } from "./pairingShare.ts";

describe("Sharing & access parity with apps/web", () => {
  it("offers this machine's MCP URL only over loopback or https", () => {
    assert.deepStrictEqual(accessMcpUrl("http://localhost:6788", null), {
      url: "http://localhost:6788/mcp",
      tunnel: false,
    });
    assert.isNull(accessMcpUrl("http://192.168.1.20:3773", null));
  });

  it("shares a pairing link only from an address another device can open", () => {
    const share = (href: string, servedByEnvironment: boolean) =>
      pairingShare({
        credential: "fake-token-123",
        endpoints: [],
        endpointUrl: null,
        servedByEnvironment,
        href,
        m: mSource,
      }).url;
    // A loopback page would make the other device dial itself; the code is shared instead.
    assert.isNull(share("http://localhost:6788/settings/access", true));
    // Loopback and wildcard IPs in any spelling name this machine too.
    for (const href of [
      "http://127.0.0.2:3773/settings",
      "http://[::ffff:127.0.0.1]:3773/settings",
      "http://0.0.0.0:3773/settings",
      "http://[::]:3773/settings",
      "http://[::ffff:0.0.0.0]:3773/settings",
    ]) {
      assert.isNull(share(href, true), href);
    }
    assert.isNull(share("http://192.168.1.20:3773/settings/access", false));
    assert.strictEqual(
      share("http://192.168.1.20:3773/settings/access", true),
      "http://192.168.1.20:3773/pair#token=fake-token-123",
    );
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
