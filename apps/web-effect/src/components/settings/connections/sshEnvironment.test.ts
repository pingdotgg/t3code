import { assert, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import { parseManualSshTarget } from "./sshEnvironment.ts";

// No story adds an SSH environment: the desktop's SSH bridge has no fake yet.
it("reads a port written in Persian or Arabic-Indic digits, as apps/web", () => {
  for (const [host, port] of [
    ["example.com", "۲۲"],
    ["example.com", "٢٢"],
    ["example.com:۲۲", ""],
  ] as const) {
    const parsed = parseManualSshTarget({ host, username: "", port }, mSource);
    assert.strictEqual("target" in parsed ? parsed.target.port : parsed.error, 22);
  }
});
