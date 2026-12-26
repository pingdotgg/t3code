import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  asksAfterPrompts,
  isStarPromptDismissed,
  isWaitingForServerSettings,
  starPromptServersToStamp,
  type StarPromptServer,
} from "./githubStarPrompt.ts";

const studio = EnvironmentId.make("studio");
const laptop = EnvironmentId.make("laptop");
const server = (overrides: Partial<StarPromptServer>): StarPromptServer => ({
  environmentId: studio,
  generation: 1,
  dismissed: false,
  canWriteSettings: true,
  ...overrides,
});
const none = { session: false, localStorage: false, clientSettings: false, servers: [] };

describe("GitHub star prompt rules", () => {
  it("asks only after more than five prompts", () => {
    expect(asksAfterPrompts(5)).toBe(false);
    expect(asksAfterPrompts(6)).toBe(true);
  });

  it("counts a dismissal from any store, including one server among several", () => {
    expect(isStarPromptDismissed(none)).toBe(false);
    expect(isStarPromptDismissed({ ...none, clientSettings: true })).toBe(true);
    expect(
      isStarPromptDismissed({
        ...none,
        servers: [server({}), server({ environmentId: laptop, dismissed: true })],
      }),
    ).toBe(true);
  });

  it("waits for a connected server's settings, not a disconnected one's", () => {
    expect(isWaitingForServerSettings([server({ dismissed: null })])).toBe(true);
    expect(isWaitingForServerSettings([server({ generation: null, dismissed: null })])).toBe(false);
  });

  it("stamps each writable connected server once per connection", () => {
    const servers = [
      server({}),
      server({ environmentId: laptop, canWriteSettings: false }),
      server({ environmentId: EnvironmentId.make("off"), generation: null }),
    ];
    expect(starPromptServersToStamp(servers, new Map())).toEqual([
      { environmentId: studio, generation: 1 },
    ]);
    expect(starPromptServersToStamp(servers, new Map([[studio, 1]]))).toEqual([]);
    expect(starPromptServersToStamp([server({ generation: 2 })], new Map([[studio, 1]]))).toEqual([
      { environmentId: studio, generation: 2 },
    ]);
  });
});
