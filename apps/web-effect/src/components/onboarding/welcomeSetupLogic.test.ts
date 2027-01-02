import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerProvider } from "@t3tools/contracts/server";
import { type ProviderAuthState } from "@t3tools/contracts/providerSetup";
import * as Schema from "effect/Schema";

import { agentSetupSteps, welcomeSetupStep } from "./welcomeSetupLogic.ts";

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

it("a sign-in without a page yet shows the provider's progress message (#61596)", () => {
  const auth = (phase: ProviderAuthState["phase"], message: string | null): ProviderAuthState => ({
    instanceId: ProviderInstanceId.make("codex"),
    phase,
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message,
  });
  const signIn = (state: ProviderAuthState) =>
    agentSetupSteps({
      phase: "signIn",
      auth: state,
      marks: { opened: false, copied: false },
      canAuthenticate: true,
    }).steps[1];
  assert.deepStrictEqual(signIn(auth("starting", "Downloading the sign-in helper…")), {
    kind: "signIn",
    status: "starting",
    message: "Downloading the sign-in helper…",
  });
  assert.deepStrictEqual(signIn(auth("verifying", null)), {
    kind: "signIn",
    status: "verifying",
    message: null,
  });
});
