import { EnvironmentId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import {
  PluginComposerDataContext,
  pluginData,
  pluginModules,
  type PluginComposerData,
} from "./data";

describe("pluginModules", () => {
  it("lists app and shared modules by id, without tests", () => {
    const ids = pluginModules.ids();
    expect(ids).toContain("state/environments");
    expect(ids).toContain("@t3tools/shared/usageLimits");
    expect(ids).toContain("@t3tools/client-runtime/state/threadFamilies");
    expect(ids.filter((id) => id.includes(".test"))).toEqual([]);
  });

  it("loads the real module for a listed id", async () => {
    const usageLimits = await pluginModules.load<Record<string, unknown>>(
      "@t3tools/shared/usageLimits",
    );
    expect(usageLimits.collectProviderUsageLimits).toBeTypeOf("function");
  });

  it("rejects an unknown id", async () => {
    await expect(pluginModules.load("state/nope")).rejects.toThrow(
      'Unknown app module "state/nope"',
    );
  });
});

describe("pluginData.useComposer", () => {
  function Probe() {
    return <>{JSON.stringify(pluginData.useComposer())}</>;
  }

  it("is null outside a composer and the published data inside one", () => {
    const composer: PluginComposerData = {
      environmentId: EnvironmentId.make("environment-1"),
      threadRef: null,
      provider: null,
      model: "gpt-5.4",
      providers: [],
      usageLimitSources: {} as PluginComposerData["usageLimitSources"],
    };
    expect(renderToStaticMarkup(<Probe />)).toBe("null");
    expect(
      renderToStaticMarkup(
        <PluginComposerDataContext value={composer}>
          <Probe />
        </PluginComposerDataContext>,
      ),
    ).toBe(JSON.stringify(composer).replaceAll('"', "&quot;"));
  });
});
