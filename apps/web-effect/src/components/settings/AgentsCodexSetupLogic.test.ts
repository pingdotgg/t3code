import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import type { AgentsAuthState } from "../../domain/settings/AgentsModel.ts";
import type { AgentsInstallState } from "../../domain/settings/AgentsProvidersModel.ts";
import {
  pickerSelection,
  settleAuthorizationPage,
  settleProviderInstall,
} from "./AgentsCodexSetupLogic.ts";

const idleAuth: AgentsAuthState = {
  instanceId: ProviderInstanceId.make("codex_personal"),
  phase: "idle",
  flowId: null,
  url: null,
  userCode: null,
  consentInteractionId: null,
  message: null,
};

const install = (patch: Partial<AgentsInstallState>): AgentsInstallState => ({
  phase: "idle",
  operationId: null,
  downloadedBytes: 0,
  totalBytes: null,
  installedVersion: null,
  message: null,
  ...patch,
});

describe("Codex setup logic", () => {
  it("a running install settles only with its own operation", () => {
    const started = install({ phase: "downloading", operationId: "op-1" });
    expect(
      settleProviderInstall(started, install({ phase: "succeeded", operationId: "op-0" })),
    ).toBe(undefined);
    expect(
      settleProviderInstall(
        started,
        install({ phase: "succeeded", operationId: "op-1", installedVersion: "1.0.0" }),
      ),
    ).toBe(true);
  });

  it("the page opens once its own flow waits", () => {
    const waiting = { ...idleAuth, phase: "waiting", flowId: "f1", url: "https://x" };
    expect(settleAuthorizationPage(waiting, "f2")).toBe(undefined);
    expect(settleAuthorizationPage(waiting, "f1")).toBe("https://x");
    expect(settleAuthorizationPage({ ...waiting, phase: "cancelled" }, "f1")).toBe(null);
  });

  it("the picker defaults to the first saved profile", () => {
    expect(pickerSelection([{ id: "chatgpt" }, { id: "chatgpt-profile:a" }], null)).toBe(
      "chatgpt-profile:a",
    );
    expect(pickerSelection([{ id: "chatgpt" }], null)).toBe("chatgpt-change-account");
  });
});
