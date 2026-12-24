import { assert, describe, it } from "@effect/vitest";
import { McpServerConfig } from "@t3tools/contracts/agentTools";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Story from "effect/ui/testing/Story";

import { ToolsSettings } from "./ToolsSettings.ts";

const props = { serverSummary: null, projects: [], environmentId: null };
const decodeConfig = Schema.decodeUnknownSync(McpServerConfig);
const settingsWith = (names: ReadonlyArray<string>) => ({
  configs: Object.fromEntries(
    names.map((name) => [
      name,
      decodeConfig({ transport: { type: "stdio", command: "tracker-fake" } }),
    ]),
  ),
  managedBy: null,
  addLocked: false,
  locked: [],
});

describe("ToolsSettings", () => {
  it.effect("an editor whose server was removed won't overwrite a replacement with its name", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ToolsSettings, props);
      s.loaded("settings", settingsWith(["tracker"]))
        .keepPending("gateway")
        .keepPending("agents")
        .keepPending("grants")
        .send({ _tag: "PressedEdit", server: "tracker", projectId: null });
      assert.strictEqual(s.model.form?.mode.kind, "edit");
      s.loaded("settings", settingsWith([])).send({
        _tag: "NoticedEditedServerRemoved",
        name: "tracker",
      });
      s.loaded("settings", settingsWith(["tracker"]))
        .send({ _tag: "PressedSubmitForm" })
        .expectNone();
      assert.isFalse(s.model.form?.saving);
    }),
  );
});
