import type { BotSignInCard } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { botServiceDraft } from "./bot-service-draft.logic";
import { botSignInPhase, pastedCallbackUrl } from "./bot-sign-in.logic";

const NOW = Date.parse("2026-11-28T12:00:00.000Z");

const card = (state: BotSignInCard["state"], expiresAt: string) =>
  ({ state, expiresAt }) as BotSignInCard;

describe("bot sign-in", () => {
  it("moves a card through idle, waiting, retry and connected", () => {
    expect(botSignInPhase(null, NOW)).toBe("idle");
    expect(botSignInPhase(card("waiting", "2026-11-28T12:05:00.000Z"), NOW)).toBe("waiting");
    // A waiting card past its window can only be restarted.
    expect(botSignInPhase(card("waiting", "2026-11-28T11:59:59.000Z"), NOW)).toBe("retry");
    expect(botSignInPhase(card("expired", "2026-11-28T12:05:00.000Z"), NOW)).toBe("retry");
    expect(botSignInPhase(card("cancelled", "2026-11-28T12:05:00.000Z"), NOW)).toBe("retry");
    expect(botSignInPhase(card("failed", "2026-11-28T12:05:00.000Z"), NOW)).toBe("retry");
    expect(botSignInPhase(card("connected", "2026-11-28T11:00:00.000Z"), NOW)).toBe("connected");
  });

  it("takes a pasted callback address without the whitespace copied around it", () => {
    expect(pastedCallbackUrl("  http://127.0.0.1:4000/callback?code=a\n")).toBe(
      "http://127.0.0.1:4000/callback?code=a",
    );
    expect(pastedCallbackUrl(" \n ")).toBeNull();
  });

  it("adds HTTPS services and Tailnet/loopback HTTP services, keyed by their name", () => {
    expect(botServiceDraft("GitHub Issues", " https://mcp.example.com/mcp ")).toEqual({
      kind: "ready",
      input: {
        serviceKey: "github-issues",
        name: "GitHub Issues",
        serverUrl: "https://mcp.example.com/mcp",
      },
    });
    expect(botServiceDraft("Tailnet MCP", "http://100.64.1.2:8080/mcp").kind).toBe("ready");
    expect(botServiceDraft("Tailnet Box", "http://box.tail1234.ts.net:8080/mcp").kind).toBe(
      "ready",
    );
    expect(botServiceDraft("Local MCP", "http://127.0.0.1:3000/mcp").kind).toBe("ready");
    expect(botServiceDraft("Notes", "http://mcp.example.com/mcp").kind).toBe("insecure");
    expect(botServiceDraft("Notes", "not a url").kind).toBe("incomplete");
    expect(botServiceDraft("!!!", "https://mcp.example.com").kind).toBe("incomplete");
  });
});
