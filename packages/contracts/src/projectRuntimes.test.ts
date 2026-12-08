import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { AuthProvidersManageScope, AuthSettingsWriteScope } from "./auth.ts";
import { PROJECT_RUNTIME_PRESETS } from "./projectRuntimePresets.ts";
import {
  invalidProjectRuntimeIds,
  ProjectRuntimeConfig,
  type ProjectRuntimeId,
} from "./projectRuntimes.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForServerSettingsPatch,
  ServerSettings,
} from "./settings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeRuntimeConfig = Schema.decodeUnknownSync(ProjectRuntimeConfig);
const encodeRuntimeConfig = Schema.encodeSync(ProjectRuntimeConfig);
const encodeServerSettingsJson = Schema.encodeSync(Schema.toCodecJson(ServerSettings));

const runtimeId = (id: string) => id as ProjectRuntimeId;
const devPreset = PROJECT_RUNTIME_PRESETS.find((preset) => preset.id === "dev")!;

const withRuntimes = {
  enableAgentBrowserAccess: true,
  runtimes: {
    dev: devPreset.runtime,
    broken: { displayName: "x" },
    auto: devPreset.runtime,
  },
};

describe("ServerSettings runtimes", () => {
  it("keeps valid runtimes and drops broken or reserved entries without failing the decode", () => {
    const decoded = decodeServerSettings(withRuntimes);

    expect(Object.keys(decoded.runtimes ?? {})).toEqual(["dev"]);
    expect(decoded.enableAgentBrowserAccess).toBe(true);
  });

  it("encodes the defaults without a runtimes or runIn key", () => {
    const encoded = encodeServerSettingsJson(DEFAULT_SERVER_SETTINGS) as Record<string, unknown>;

    expect(encoded).not.toHaveProperty("runtimes");
    expect(encoded).not.toHaveProperty("runIn");
  });

  it("lists the runtime ids a decode would drop", () => {
    expect(invalidProjectRuntimeIds(withRuntimes)).toEqual(["broken", "auto"]);
    expect(invalidProjectRuntimeIds({ enableAgentBrowserAccess: true })).toEqual([]);
  });
});

describe("PROJECT_RUNTIME_PRESETS", () => {
  it.each(PROJECT_RUNTIME_PRESETS)("round-trips the $id preset", ({ runtime }) => {
    expect(encodeRuntimeConfig(decodeRuntimeConfig(runtime))).toEqual(runtime);
  });

  it("verifies and sets a failure exit code only for dev", () => {
    expect(
      PROJECT_RUNTIME_PRESETS.filter((preset) => preset.verified).map((preset) => preset.id),
    ).toEqual(["dev"]);
    expect(
      PROJECT_RUNTIME_PRESETS.filter(
        (preset) => preset.runtime.exec.failureExitCode !== undefined,
      ).map((preset) => [preset.id, preset.runtime.exec.failureExitCode]),
    ).toEqual([["dev", 125]]);
  });

  it("cancels dev usher rows through usherd on the host", () => {
    const cancel = devPreset.runtime.panels?.[0]?.actions?.cancel;

    expect(cancel?.args).toEqual(["usherd", "cancel", "{rowId}", "--note", "Cancelled from T3"]);
    expect(cancel?.runIn).toBe("host");
    expect(cancel?.destructive).toBe(true);
  });

  it("rejects a running pattern that is not a regular expression", () => {
    expect(() =>
      decodeRuntimeConfig({
        ...devPreset.runtime,
        status: { ...devPreset.runtime.status, runningPattern: "(" },
      }),
    ).toThrow();
  });
});

describe("requiredScopesForServerSettingsPatch", () => {
  it("asks for the providers scope when runtimes change", () => {
    expect(
      requiredScopesForServerSettingsPatch({ runtimes: { [runtimeId("dev")]: null } }),
    ).toContain(AuthProvidersManageScope);
  });

  it("asks only for the settings scope when runIn changes", () => {
    expect(requiredScopesForServerSettingsPatch({ runIn: "host" })).toEqual([
      AuthSettingsWriteScope,
    ]);
  });
});
