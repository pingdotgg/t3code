import { type Connector, ConnectorId } from "@t3tools/contracts/connectors";
import { normalizeConnectorUrl } from "@t3tools/shared/connectorServices";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  findMatchingPresetConnector,
  MCP_CONNECTOR_PRESETS,
  resolveConnectorBrand,
} from "./connectorCatalog";

const makeMcpConnector = (url: string): Connector => ({
  id: ConnectorId.make("linear-1a2b"),
  name: "Linear",
  source: { _tag: "mcp", url, auth: { _tag: "oauth" } },
  createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
  tools: [],
  health: { _tag: "ok" },
});

const makeGoogleConnector = (): Connector => ({
  id: ConnectorId.make("google-1a2b"),
  name: "Google (user@example.com)",
  source: { _tag: "google", email: "user@example.com" },
  createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
  tools: [],
  health: { _tag: "ok" },
});

describe("connectorCatalog", () => {
  it("lists unique HTTPS presets", () => {
    const ids = new Set(MCP_CONNECTOR_PRESETS.map((preset) => preset.id));
    const urls = new Set(MCP_CONNECTOR_PRESETS.map((preset) => normalizeConnectorUrl(preset.url)));
    expect(ids.size).toBe(MCP_CONNECTOR_PRESETS.length);
    expect(urls.size).toBe(MCP_CONNECTOR_PRESETS.length);
    for (const preset of MCP_CONNECTOR_PRESETS) {
      expect(preset.url).toMatch(/^https:\/\//);
    }
  });

  it("matches connected MCP presets regardless of trailing slash or casing", () => {
    const linearPreset = MCP_CONNECTOR_PRESETS.find((preset) => preset.id === "linear")!;
    const connected = makeMcpConnector("HTTPS://MCP.LINEAR.APP/mcp/");
    expect(findMatchingPresetConnector(linearPreset, [connected])).toBe(connected);
  });

  it("ignores Google connectors when matching MCP presets", () => {
    const linearPreset = MCP_CONNECTOR_PRESETS.find((preset) => preset.id === "linear")!;
    expect(findMatchingPresetConnector(linearPreset, [makeGoogleConnector()])).toBeUndefined();
  });

  it("resolves connector brands for Google, presets, known hosts, and custom URLs", () => {
    expect(resolveConnectorBrand(makeGoogleConnector())).toBe("google");
    expect(resolveConnectorBrand(makeMcpConnector("https://mcp.linear.app/mcp/"))).toBe("linear");
    expect(resolveConnectorBrand(makeMcpConnector("https://mcp.sentry.io/sse"))).toBe("sentry");
    expect(resolveConnectorBrand(makeMcpConnector("https://mcp.example.com/mcp"))).toBeNull();
  });
});
