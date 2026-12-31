import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import { chatGptSwitchBack, codexCliSwitch } from "./codexCliSwitch.ts";

const driver = ProviderDriverKind.make("codex");
const codex = ProviderInstanceId.make("codex");
const work = ProviderInstanceId.make("codex_work");

const provider = (runtimePaths?: ServerProvider["runtimePaths"]) =>
  ({ driver, ...(runtimePaths ? { runtimePaths } : {}) }) as ServerProvider;
const connection = (config: Record<string, unknown> = {}): ProviderInstanceConfig => ({
  driver,
  enabled: false,
  config: { ...config, setupMode: "managed" },
});
const HOME = "/home/me/.codex";
const WORK_HOME = "/state/providers/codex/codex_work/shadow";

describe("codexCliSwitch", () => {
  // Without its own folder an account signs in over the default Codex and the user's terminal.
  it.each([
    {
      name: "the default instance keeps its home, whatever CODEX_HOME says",
      instanceId: codex,
      config: {},
      paths: { homePath: HOME, shadowHomePath: null },
      expected: { homePath: HOME },
    },
    {
      name: "another account keeps its own folder",
      instanceId: work,
      config: {},
      paths: { homePath: HOME, shadowHomePath: WORK_HOME },
      expected: { homePath: HOME, shadowHomePath: WORK_HOME },
    },
    {
      name: "folders the user set win",
      instanceId: work,
      config: { homePath: "~/c", shadowHomePath: "~/w" },
      paths: { homePath: HOME, shadowHomePath: WORK_HOME },
      expected: { homePath: "~/c", shadowHomePath: "~/w" },
    },
  ])("$name", ({ instanceId, config, paths, expected }) => {
    const instance = connection(config);
    const offer = codexCliSwitch({
      instanceId,
      instance,
      provider: provider(paths),
      policy: undefined,
    });
    if (offer?.kind !== "ready") throw new Error("expected a switch");
    expect(offer.next).toEqual({
      driver,
      enabled: false,
      config: { setupMode: "existing", switchedFromChatGpt: true, ...expected },
    });
    const back = chatGptSwitchBack({
      instanceId,
      instance: offer.next,
      provider: undefined,
      policy: undefined,
    });
    expect(back).toEqual({ ...instance, config: { setupMode: "managed", ...expected } });
  });

  it("refuses an account whose folder an older server does not report", () => {
    expect(
      codexCliSwitch({
        instanceId: work,
        instance: connection(),
        provider: provider(),
        policy: undefined,
      }),
    ).toEqual({ kind: "updateServer" });
  });
});
