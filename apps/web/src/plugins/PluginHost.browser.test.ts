import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { createClientPluginRuntime, type ClientPluginSdk } from "./PluginHost";

const probe = vi.hoisted(() => ({ activate: (_sdk: ClientPluginSdk) => {} }));
vi.mock("./builtin", () => ({
  builtinClientPlugins: new Map([
    ["test.probe", { activate: (sdk: ClientPluginSdk) => probe.activate(sdk) }],
  ]),
}));

/** Activates a compiled probe plugin with these permissions and resolves its host. */
function activateProbe(permissions: readonly string[]) {
  const host = Promise.withResolvers<ClientPluginSdk>();
  probe.activate = host.resolve;
  const runtime = createClientPluginRuntime(
    EnvironmentId.make("environment-plugin-host"),
    window.location.origin,
  );
  runtime.reconcile({
    revision: 1,
    plugins: [
      {
        manifest: { id: "test.probe", apiVersion: 1, name: "Probe", version: "1.0.0", permissions },
        source: "builtin",
        enabled: true,
        status: "active",
        revision: 1,
      },
    ],
  });
  return { host: host.promise, [Symbol.dispose]: runtime.dispose };
}

it("app modules load only for a plugin with client:services", async () => {
  {
    using denied = activateProbe([]);
    const host = await denied.host;
    expect(host.modules.ids()).toContain("@t3tools/shared/usageLimits");
    await expect(host.modules.load("@t3tools/shared/usageLimits")).rejects.toThrow(
      "App modules require client:services permission.",
    );
  }
  using granted = activateProbe(["client:services"]);
  const host = await granted.host;
  const usageLimits = await host.modules.load<Record<string, unknown>>(
    "@t3tools/shared/usageLimits",
  );
  expect(usageLimits.collectProviderUsageLimits).toBeTypeOf("function");
});
