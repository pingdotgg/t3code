import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { AcpRegistrySettings } from "../settings.ts";
import { prefersHttpMcpTransport } from "./mcpTransport.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

const local = (commandPath: string, commandArgs: string[] = []) =>
  decodeSettings({ source: "local", commandPath, commandArgs });

const registry = (agentId: string, commandPath = "") =>
  decodeSettings({ source: "registry", agentId, ...(commandPath ? { commandPath } : {}) });

describe("prefersHttpMcpTransport", () => {
  it("enables HTTP MCP for registry and local agents by default", () => {
    expect(prefersHttpMcpTransport(registry("kimi-code"))).toBe(true);
    expect(prefersHttpMcpTransport(registry("qwen-code"))).toBe(true);
    expect(prefersHttpMcpTransport(registry("github-copilot-cli"))).toBe(true);
    expect(
      prefersHttpMcpTransport(
        local("C:\\Users\\me\\.t3\\bin\\cmdcode\\node.exe", [
          "C:\\Users\\me\\.t3\\bin\\cmdcode\\node_modules\\command-code\\dist\\index.mjs",
          "acp",
        ]),
      ),
    ).toBe(true);
    expect(prefersHttpMcpTransport(local("C:\\tools\\kimi.exe", ["acp"]))).toBe(true);
    expect(prefersHttpMcpTransport(local("C:\\tools\\claude-agent-acp.exe"))).toBe(true);
  });

  it("keeps the stdio bridge for agents known to drop injected HTTP servers", () => {
    expect(prefersHttpMcpTransport(registry("codex-acp"))).toBe(false);
    expect(prefersHttpMcpTransport(registry("pi-acp"))).toBe(false);
    expect(prefersHttpMcpTransport(registry("custom", "/usr/local/bin/codex-acp"))).toBe(false);
    expect(prefersHttpMcpTransport(local("C:\\tools\\codex-acp.exe"))).toBe(false);
    expect(prefersHttpMcpTransport(local("/usr/local/bin/pi-acp"))).toBe(false);
    expect(
      prefersHttpMcpTransport(local("node", ["/path/to/node_modules/pi-acp/dist/index.js", "acp"])),
    ).toBe(false);
    expect(prefersHttpMcpTransport(local("npx", ["-y", "@zed-industries/codex-acp@1.2.0"]))).toBe(
      false,
    );
  });
});
