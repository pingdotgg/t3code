import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { assert, it } from "@effect/vitest";

import { dataKeybindings, dataModelOptions } from "./SettingsDataApi.ts";
import { serverConfig } from "../../testkit/fixtures/ServerConfig.ts";

it("script editors ignore conditional shortcuts they cannot edit, as apps/web (#51646)", () => {
  const command = "script.test.run";
  assert.deepStrictEqual(
    dataKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "mod+1", command },
        { key: "mod+2", command, when: "terminalFocus" },
      ]),
    ),
    [{ command, key: "mod+1" }],
  );
});

it("model options mark an agent that cannot investigate a checkout, as apps/web", () => {
  const provider = (instanceId: string, investigatesCheckout?: boolean) => ({
    instanceId,
    driver: instanceId,
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: "2026-12-14T00:00:00.000Z",
    models: [{ slug: "model", name: "Model", isCustom: false, capabilities: null }],
    ...(investigatesCheckout === undefined ? {} : { investigatesCheckout }),
  });
  const options = dataModelOptions(
    serverConfig({ providers: [provider("codex"), provider("helper", false)] }),
  );
  assert.deepStrictEqual(
    options.map((option) => [option.provider, option.investigatesCheckout !== false]),
    [
      ["codex", true],
      ["helper", false],
    ],
  );
});
