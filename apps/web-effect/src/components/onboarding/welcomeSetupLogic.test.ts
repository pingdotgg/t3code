import { assert, it } from "@effect/vitest";
import { ServerProvider } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { welcomeSetupStep } from "./welcomeSetupLogic.ts";

const decodeProvider = Schema.decodeSync(ServerProvider);

const provider = (driver: string) =>
  decodeProvider({
    instanceId: driver,
    driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "warning",
    auth: { status: "unknown" },
    checkedAt: "2026-12-01T12:00:00.000Z",
    models: [],
    setup: { canInstall: true, canAuthenticate: true },
  });

it("an unverified Claude Code or Codex keeps its message; Antigravity still gets a sign-in (#53015)", () => {
  assert.strictEqual(welcomeSetupStep(provider("codex"), undefined, false), "done");
  assert.strictEqual(welcomeSetupStep(provider("claudeAgent"), undefined, false), "done");
  assert.strictEqual(welcomeSetupStep(provider("antigravity"), undefined, false), "signIn");
});
