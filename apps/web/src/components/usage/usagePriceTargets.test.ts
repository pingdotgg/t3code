import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { writeUsagePrices, type UsagePriceTarget } from "./usagePriceTargets";

const price = { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 };
const target = (id: string, overrides: Partial<UsagePriceTarget> = {}): UsagePriceTarget => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  prices: { example: price },
  aliases: {},
  unavailable: null,
  ...overrides,
});

describe("model price writes", () => {
  it("pins only the edited map for selected machines and skips unchanged destinations", async () => {
    const write = vi.fn(async () => ({ _tag: "Success" as const }));
    const onResult = vi.fn();
    await writeUsagePrices({
      scope: "selected",
      targets: [target("edited", { supportsSync: true }), target("unchanged")],
      changes: new Map([
        [
          EnvironmentId.make("edited"),
          [
            { model: "new-model", price },
            { model: "example", price: null },
          ],
        ],
      ]),
      write,
      onResult,
    });
    expect(write).toHaveBeenCalledExactlyOnceWith({
      environmentId: "edited",
      input: {
        patch: {
          usagePriceOverrides: { "new-model": price, example: null },
          settingsSyncLocalOverrides: { usagePriceOverrides: true },
        },
      },
    });
    expect(onResult).toHaveBeenCalledWith("unchanged", { status: "saved" });
  });
  it("keeps All edits shared on a single retry and sends plain edits to older servers", async () => {
    const write = vi.fn(async () => ({ _tag: "Success" as const }));
    const a = target("retry", { supportsSync: true });
    const old = target("old");
    const edits = [{ model: "alias", alias: "target" }];
    for (const [scope, targets] of [
      ["all", [a]],
      ["selected", [a, old]],
    ] as const) {
      await writeUsagePrices({
        scope,
        targets,
        changes: new Map(targets.map((t) => [t.environmentId, edits])),
        write,
        onResult: vi.fn(),
      });
    }
    const patch = { usageModelAliases: { alias: "target" } };
    expect(write.mock.calls).toEqual([
      [{ environmentId: "retry", input: { patch } }],
      [
        {
          environmentId: "retry",
          input: { patch: { ...patch, settingsSyncLocalOverrides: { usageModelAliases: true } } },
        },
      ],
      [{ environmentId: "old", input: { patch } }],
    ]);
  });
});
