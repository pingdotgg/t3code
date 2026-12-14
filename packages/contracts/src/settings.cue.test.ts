import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ClientSettingsSchema } from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);

describe("ClientSettings compact composer", () => {
  it("compacts bot chats' composer by default and accepts opting out", () => {
    expect(decodeClientSettings({}).composerCompact).toBe(false);
    expect(decodeClientSettings({ composerCompact: true }).composerCompact).toBe(true);
  });
});
