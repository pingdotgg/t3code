import { describe, expect, it } from "vite-plus/test";

import { sourceRebuildDiagnostics } from "./sourceRebuildDiagnostics.ts";

describe("source rebuild diagnostics", () => {
  it("redacts credentials before selecting and bounding build output for clients", () => {
    const diagnostics = sourceRebuildDiagnostics(
      [
        "building...",
        "\u001b[31merror: Failed to fetch https://alice:private-password@example.com/pkg?token=private-query#private-fragment\u001b[0m",
        'NPM_TOKEN="private-token" api_key: private-key password=private-pass',
        "Authorization: Bearer private-bearer Basic private-basic",
        '"client_secret": "private-secret with spaces"',
        "x".repeat(3_000),
        "[source-rebuild] vp failed (1)",
      ].join("\n"),
    );

    expect(diagnostics).toContain("error: Failed to fetch https://example.com/pkg");
    expect(diagnostics).toContain("[source-rebuild] vp failed (1)");
    expect(diagnostics).toContain("[redacted]");
    expect(diagnostics).not.toContain("private-");
    expect(diagnostics).not.toContain("alice");
    expect(diagnostics).not.toContain("\u001b");
    expect(diagnostics.length).toBeLessThanOrEqual(2_000);
  });
});
