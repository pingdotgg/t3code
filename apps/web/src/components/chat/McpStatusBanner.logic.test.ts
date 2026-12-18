import { mSource, msg, type GT, type GTOptions, type Placeholder } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { mcpStatusNotices } from "./McpStatusBanner.logic";

const gtFallback = ((
  first: TemplateStringsArray | GTOptions,
  ...values: ReadonlyArray<Placeholder>
) =>
  Array.isArray(first)
    ? mSource(msg(first as TemplateStringsArray, ...values))
    : (strings: TemplateStringsArray, ...rest: ReadonlyArray<Placeholder>) =>
        mSource(msg(first as GTOptions)(strings, ...rest))) as GT;

describe("mcpStatusNotices", () => {
  it("says nothing while the t3-code server is attached and no user server failed", () => {
    expect(
      mcpStatusNotices(
        { t3: { outcome: "attached" }, userServerCount: 2, failedUserServers: [] },
        "Cue",
        gtFallback,
      ),
    ).toEqual({ t3: null, userServers: null });
    expect(mcpStatusNotices(null, "Cue", gtFallback)).toEqual({
      t3: null,
      userServers: null,
    });
  });

  it("explains a dropped connection and names failed user servers", () => {
    const notices = mcpStatusNotices(
      {
        t3: { outcome: "disconnected", reason: "connection_lost" },
        userServerCount: 3,
        failedUserServers: ["notes", "crm"],
      },
      "Cue",
      gtFallback,
    );
    expect(notices.t3?.title).toBe("This agent can't use Cue tools right now (tasks, delegation)");
    expect(notices.t3?.description).toContain("The connection dropped during this session.");
    expect(notices.userServers?.title).toBe('MCP servers "notes", "crm" are not available');
  });
});
