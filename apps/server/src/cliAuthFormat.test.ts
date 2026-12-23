import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { formatSessionList } from "./cliAuthFormat.ts";

const at = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const session = (id: string, label: string) => ({
  sessionId: AuthSessionId.make(id),
  subject: "mcp-client",
  scopes: [],
  method: "bearer-access-token" as const,
  client: { label, deviceType: "bot" as const },
  issuedAt: at,
  expiresAt: at,
  lastConnectedAt: null,
  connected: false,
  current: false,
});

it("does not call a linked environment's session unused because it never holds a connection", () => {
  const [link, agent] = formatSessionList([
    session("link", "T3 Code · Laptop"),
    session("agent", "Some agent"),
  ]).split("\n\n");
  expect(link).toContain("last connected: not tracked (linked environment");
  expect(link).not.toContain("never");
  expect(agent).toContain("last connected: never");
});
