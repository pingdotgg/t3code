import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { providerModelKey, sortProviderModelItems } from "./modelOrdering";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");
const opencode = ProviderInstanceId.make("opencode");
const antigravity = ProviderInstanceId.make("antigravity");

// Favorites as the picker receives them: flattened in provider order.
const favorites = [
  { instanceId: codex, slug: "gpt-6-astra" },
  { instanceId: claude, slug: "claude-opus-5-5" },
  { instanceId: opencode, slug: "opencode/beam-free" },
  { instanceId: antigravity, slug: "gemini-4-hydrogen" },
];
const instanceOrder = [codex, claude, opencode, antigravity];
const label = (items: ReadonlyArray<{ instanceId: string; slug: string }>) =>
  items.map((item) => providerModelKey(item.instanceId as ProviderInstanceId, item.slug));

describe("sortProviderModelItems keyOrder", () => {
  it("lists favorites in saved order ahead of provider order", () => {
    const saved = [
      providerModelKey(claude, "claude-opus-5-5"),
      providerModelKey(antigravity, "gemini-4-hydrogen"),
      providerModelKey(codex, "gpt-6-astra"),
      providerModelKey(opencode, "opencode/beam-free"),
    ];

    expect(label(sortProviderModelItems(favorites, { instanceOrder, keyOrder: saved }))).toEqual(
      saved,
    );
  });

  it("falls back to provider order for items missing from keyOrder", () => {
    const saved = [providerModelKey(antigravity, "gemini-4-hydrogen")];

    expect(label(sortProviderModelItems(favorites, { instanceOrder, keyOrder: saved }))).toEqual([
      "antigravity:gemini-4-hydrogen",
      "codex:gpt-6-astra",
      "claudeAgent:claude-opus-5-5",
      "opencode:opencode/beam-free",
    ]);
  });

  it("keeps provider order without keyOrder", () => {
    expect(label(sortProviderModelItems(favorites, { instanceOrder }))).toEqual([
      "codex:gpt-6-astra",
      "claudeAgent:claude-opus-5-5",
      "opencode:opencode/beam-free",
      "antigravity:gemini-4-hydrogen",
    ]);
  });
});
