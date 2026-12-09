import { describe, expect, it } from "vite-plus/test";
import { verifyUpstreamBaseline } from "./verifyUpstreamBaseline.ts";

describe("verifyUpstreamBaseline", () => {
  it("reports both categories of invalid upstream changes in one result", () => {
    const patch = {
      id: "register-plugins",
      upstreamPath: "server.ts",
      summary: "Register plugin routes",
      reason: "Expose routes provided by plugins",
      exitCondition: "  ",
    };
    const baseline = {
      upstreamRepo: "pingdotgg/t3code",
      upstreamCommit: "baseline",
      syncedAt: "2026-12-08T00:00:00Z",
      patches: [
        patch,
        {
          ...patch,
          id: "plugin-command",
          upstreamPath: "cli.ts",
          exitCondition: "Upstream supports pluggable commands",
        },
      ],
    };

    expect(verifyUpstreamBaseline(baseline, ["server.ts", "cli.ts", "package.json"])).toEqual({
      ok: false,
      unregistered: ["package.json"],
      missingExitCondition: ["server.ts"],
    });
  });
});
