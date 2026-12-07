import { type ManagedMcpServer, ProviderInstanceId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { planManagedMcpImport } from "./ManagedMcpImport.ts";

const codex = ProviderInstanceId.make("codex");
const stdio = { type: "stdio", command: "node", args: [] } as const;

describe("planManagedMcpImport", () => {
  it("adds new servers under valid unique ids and skips the ones already managed", () => {
    const existing: ReadonlyArray<ManagedMcpServer> = [
      { id: "github", enabled: true, transport: stdio, environment: [] },
      {
        id: "docs",
        enabled: false,
        transport: stdio,
        environment: [],
        source: { providerInstanceId: codex, name: "docs" },
      },
    ];
    const { servers, result } = planManagedMcpImport(existing, codex, [
      { name: "github", transport: stdio, environment: [] },
      { name: "docs", transport: stdio, environment: [] },
      { name: "1password tools", transport: stdio, environment: [] },
      { name: "a".repeat(30), transport: stdio, environment: [] },
      { name: "remote", unsupported: "It signs in with OAuth." },
    ]);

    assert.deepStrictEqual(result, {
      imported: ["github-2", "mcp-1password-tools", "a".repeat(24)],
      skipped: [
        { name: "docs", reason: "T3 Code already manages this server." },
        { name: "remote", reason: "It signs in with OAuth." },
      ],
    });
    assert.deepStrictEqual(servers.slice(0, 2), existing);
    assert.deepStrictEqual(servers[2], {
      id: "github-2",
      enabled: true,
      transport: stdio,
      environment: [],
      source: { providerInstanceId: codex, name: "github" },
    });
  });
});
