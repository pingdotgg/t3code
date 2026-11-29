import type { ServerProviderUsageWindow } from "@t3tools/contracts";

type AntigravityQuotaFamily = "argon" | "carbon" | "gemini" | "shared";

// Antigravity meters Gemini Argon, Gemini Carbon, other Gemini, and Claude/GPT models apart.
function antigravityWindowFamily(id: string): AntigravityQuotaFamily {
  if (!id.startsWith("gemini")) return "shared";
  return id.includes("argon") ? "argon" : id.includes("carbon") ? "carbon" : "gemini";
}

function antigravityModelFamily(model: string | null): AntigravityQuotaFamily | undefined {
  // Strip hub prefixes and trailing [1m] or (...) thinking suffixes, matching hubRoutes.
  const base = model
    ?.slice(model.lastIndexOf("/") + 1)
    .replace(/(?:\[1m\]|\([^)]*\))+$/i, "")
    .toLowerCase();
  if (base === undefined) return undefined;
  if (/^(?:gemini-.*)?argon(?:-|$)/.test(base)) return "argon";
  if (/^(?:gemini-.*)?carbon(?:-|$)/.test(base)) return "carbon";
  if (/^gemini(?:-|$)/.test(base)) return "gemini";
  if (/^(?:claude|gpt)(?:-|$)/.test(base)) return "shared";
  return undefined;
}

function antigravityWindowLimitsModel(
  window: Pick<ServerProviderUsageWindow, "id">,
  model: string | null,
): boolean {
  const family = antigravityModelFamily(model);
  // An unknown alias such as "fast" may route to any quota, so every window holds it back.
  if (family === undefined) return true;
  return antigravityWindowFamily(window.id) === family;
}

export function sortAntigravityDisplayWindows<
  W extends Pick<ServerProviderUsageWindow, "id" | "kind">,
>(windows: readonly W[], kindOrder: Record<ServerProviderUsageWindow["kind"], number>): W[] {
  return [...windows].sort(
    (left, right) =>
      Number(!left.id.startsWith("gemini-")) - Number(!right.id.startsWith("gemini-")) ||
      left.id
        .replace(/-(5h|weekly|quota)$/, "")
        .localeCompare(right.id.replace(/-(5h|weekly|quota)$/, "")) ||
      kindOrder[left.kind] - kindOrder[right.kind],
  );
}

export function filterAntigravityHubAccount<
  A extends {
    readonly driver: string;
    readonly usageLimits: { readonly windows: ReadonlyArray<ServerProviderUsageWindow> };
  },
>(account: A, model: string | null): A {
  if (account.driver !== "antigravity") return account;
  return {
    ...account,
    usageLimits: {
      ...account.usageLimits,
      windows: account.usageLimits.windows.filter((window) =>
        antigravityWindowLimitsModel(window, model),
      ),
    },
  };
}
