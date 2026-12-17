import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

describe("provider client startup catalog", () => {
  it("uses initialized metadata and retains it after a rejected duplicate update", async () => {
    vi.resetModules();
    const clients = await import("./providerClients.ts");
    const original = clients.providerClients;
    const grok = original.get(ProviderDriverKind.make("cursor"))!;
    const remote = { ...grok, label: "Federated Grok", modelFamilies: ["Claude "] };
    const definitions = original.definitions.map((definition) =>
      definition === grok ? remote : definition,
    );

    clients.initializeProviderClients(definitions);

    expect(clients.getProviderClient("cursor")?.label).toBe("Federated Grok");
    expect(
      clients.resolveModelShortName({ name: "Claude 1 Pro" }, ProviderDriverKind.make("cursor")),
    ).toBe("1 Pro");

    expect(() =>
      clients.initializeProviderClients([...definitions, { ...remote, label: "Duplicate Grok" }]),
    ).toThrow(Error);
    expect(clients.getProviderClient("cursor")?.label).toBe("Federated Grok");
    expect(clients.getProviderClient("codex")?.label).toBe("Codex");
  });
});
